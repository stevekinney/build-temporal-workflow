# build-temporal-workflow

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

A drop-in replacement for `@temporalio/worker`'s `bundleWorkflowCode` that swaps Webpack for esbuild (or Bun.build). Same API, same output, 6–8x faster builds with esbuild (17–30x with Bun.build), 84–93% less memory. Includes multi-queue orchestration, bundle size analysis, determinism checking with source-mapped violations, workflow export validation, Ed25519 bundle signing, CI/CD integration, and a plugin system.

## Documentation

- [Multi-Queue Builds](./documentation/multi-queue-builds.md)—Bundle multiple task queues, activity bundling, coordinated watch
- [Bundle Analysis](./documentation/bundle-analysis.md)—Size budgets, import cost analysis, build comparison
- [Determinism Checking](./documentation/determinism-checking.md)—Violation source mapping, alternatives, history analysis
- [Workflow Validation](./documentation/workflow-validation.md)—Export validation, activity types, package boundaries
- [CI/CD Integration](./documentation/ci-cd-integration.md)—CI output, source map upload, determinism verification
- [Plugin System](./documentation/plugin-system.md)—Plugin composition, priority, export preservation
- [TypeScript Integration](./documentation/typescript-integration.md)—Type checking, declaration generation, path alias resolution
- [Bundle Signing](./documentation/bundle-signing.md)—Ed25519 signing, key generation, verification
- [Tree Shaking](./documentation/tree-shaking.md)—Dead code elimination within modules
- [Ignoring Modules](./documentation/ignore-modules.md)—Excluding modules from the bundle
- [Testing](./documentation/testing.md)—Test bundle mode, mocks, relaxed determinism
- [SDK Compatibility](./documentation/sdk-compatibility.md)—Version matrix, instrumentation

## Why This Library Exists

The `bundleWorkflowCode` function in `@temporalio/worker` does two things:

1. it resolves your workflow code's dependency graph, and
2. it concatenates everything into a single CJS file that can run inside Temporal's V8 isolate.

That's it. There's no code splitting, no asset pipeline, no HMR, no loader ecosystem to support. It's a straightforward bundling job.

[Webpack](https://webpack.js.org/) is an super-capable tool, but its generality is a liability here. It parses its own configuration schema, initializes a plugin system, builds a module graph through its own resolution algorithm, and runs multiple optimization passes—all for a bundle that _must not be minified_ to preserve workflow determinism.

[esbuild](https://esbuild.github.io/) does the same job _way faster_ because it was designed from the ground up for speed: single-pass architecture, Go's compile-time optimizations, and zero configuration overhead. This library wraps esbuild with the same plugin hooks that Temporal needs—forbidden module detection, determinism policy enforcement, module stub injection—and produces output that is structurally identical to what Webpack generates.

The practical impact shows up in three places:

1. **Test suites**: If your tests create Workers (and they should—integration tests catch real bugs), each test pays the bundling cost. A suite with 20 Worker-creating tests goes from ~9s of bundling overhead to under 2s with esbuild, or about 0.5s with Bun.build. Add the in-memory cache and the second through twentieth tests pay ~0ms.
2. **Development iteration**: Watch mode with esbuild's incremental rebuild is nearly instant. Webpack's watch mode works but carries the same per-build overhead.
3. **CI pipelines**: Faster bundling means faster deployments. The memory savings also matter in constrained CI environments where you're running multiple jobs on shared runners.

This library is a drop-in replacement: same function signature, same output shape, same `WorkflowBundle` type, and the same per-workflow module isolation (see [Module isolation](#module-isolation)). Swap the import and your Workers keep working.

## Installation

```bash
npm install build-temporal-workflow
# or
bun add build-temporal-workflow
```

## Quick Start

Replace Temporal's `bundleWorkflowCode` with this package's version:

```typescript
// Before
import { bundleWorkflowCode } from '@temporalio/worker';

// After
import { bundleWorkflowCode } from 'build-temporal-workflow';
```

The API is compatible, so you can swap the import and keep the rest of your Worker setup:

```typescript
import { Worker } from '@temporalio/worker';
import { bundleWorkflowCode } from 'build-temporal-workflow';

const bundle = await bundleWorkflowCode({
  workflowsPath: require.resolve('./workflows'),
});

const worker = await Worker.create({
  workflowBundle: bundle,
  taskQueue: 'my-task-queue',
  // ...
});
```

## Module isolation

By default, a Temporal Worker runs every workflow execution in one reused V8 context (`reuseV8Context`). It still gives each execution fresh module state: the Worker installs a proxy at `globalThis.__webpack_module_cache__`, and modules first loaded while a workflow is activating are cached for that workflow alone. Top-level variables in workflow modules therefore start fresh for every workflow execution, while modules loaded when the bundle first runs, such as the SDK's own internals, are shared.

Webpack gets this for free, because every module in its bundle is a factory required through that cache. esbuild and Bun.build normally hoist ES modules into one shared scope instead, so this library does three things to match Webpack:

- converts each JavaScript and TypeScript module to CommonJS as it loads, compiling it with its nearest `tsconfig.json`, so the bundler emits it as a lazily required factory
- serves those modules outside the `file` namespace during the build, because a `"type": "module"` package.json would otherwise make esbuild treat them as ES modules regardless of their syntax
- replaces the bundler's module helper with one that caches each module in `globalThis.__webpack_module_cache__`, and maps source maps back to the original sources

A workflow module containing `let counter = 0` whose workflow increments and returns it gives `1`, `1`, `1` across three executions, exactly as the Webpack bundle does, including when executions interleave. Modules that a plugin you add serves without JavaScript or TypeScript contents, such as JSON or text, aren't converted. They're data, so sharing them is harmless.

Only files that need it are converted: TypeScript and JSX always, and JavaScript when it contains `import` or `export`. Plain CommonJS, including most of the Temporal SDK, loads natively. Build errors in a converted file point at its original line and column.

Conversion turns a module's `import` statements into `require()` calls. With the esbuild backend they still resolve as imports, with the `import` export condition, as they do with Webpack: a package whose `exports` map only has an `import` condition resolves, and a package with both resolves to its ES module build. `require()` calls keep the `require` condition. Bun.build's plugin API can't resolve with a different import kind yet ([`build.resolve` isn't implemented](https://github.com/oven-sh/bun/issues/2771)), so with Bun.build these imports resolve with the `require` condition, and a package with only an `import` condition fails to resolve. Use the esbuild backend for such packages.

With the esbuild backend, one import pattern can't be isolated: a relative path from an ordinary package into a package with `"type": "module"`, such as `../../other-package/src/state.ts` in a monorepo. esbuild would treat the converted file as an ES module, so the build fails with an error naming the file instead of silently sharing its state. Import it by its package name instead.

## Features

### Better Error Messages

When a forbidden module is imported (like `fs` or `http`), this bundler shows the complete dependency chain:

```
Error: Forbidden module 'fs' found in workflow bundle

Dependency chain:
  workflows.ts
    → utils/file-helper.ts
      → node_modules/some-lib/index.js
        → fs (forbidden)

Hint: Move file operations to Activities, which run outside the workflow sandbox.
```

### Watch Mode

Automatically rebuild when source files change:

```bash
bundle-temporal-workflow build ./src/workflows.ts -o ./dist/bundle.js --watch
```

Or programmatically:

```typescript
import { watchWorkflowCode } from 'build-temporal-workflow';

const handle = await watchWorkflowCode(
  { workflowsPath: './src/workflows' },
  (bundle, error) => {
    if (error) {
      console.error('Build failed:', error);
    } else {
      console.log('Rebuilt!', bundle.code.length, 'bytes');
      // Hot-reload worker...
    }
  },
);

// Later, stop watching
await handle.stop();
```

### Bundle Caching

Cache bundles in memory for dramatically faster test suites:

```typescript
import { getCachedBundle } from 'build-temporal-workflow';

// First call builds the bundle (~50ms)
const bundle = await getCachedBundle({
  workflowsPath: require.resolve('./workflows'),
});

// Subsequent calls return cached bundle (~0ms)
const sameBundleAgain = await getCachedBundle({
  workflowsPath: require.resolve('./workflows'),
});
```

Cache is automatically invalidated when workflow files change.

### Pre-built Bundle Loading

Build bundles in CI and load them at runtime without rebuilding:

```typescript
import { loadBundle } from 'build-temporal-workflow';

const { bundle, warnings } = loadBundle({
  path: './dist/workflow-bundle.js',
  expectedSdkVersion: '1.14.0',
});

if (warnings?.length) {
  console.warn('Bundle warnings:', warnings);
}

const worker = await Worker.create({
  workflowBundle: bundle,
  taskQueue: 'my-queue',
});
```

### Replay Safety Analysis

Detect non-deterministic patterns that will break workflow replay:

```typescript
import { analyzeReplaySafety } from 'build-temporal-workflow';

const result = await analyzeReplaySafety({
  workflowsPath: './src/workflows',
});

for (const violation of result.violations) {
  console.warn(`${violation.file}:${violation.line} - ${violation.pattern}`);
  console.warn(`  ${violation.reason}`);
  console.warn(`  Fix: ${violation.suggestion}`);
}
```

Detects patterns like:

- `Date.now()`—Use `workflow.currentTime()` instead
- `Math.random()`—Use `workflow.random()` instead
- `setTimeout`/`setInterval`—Use `workflow.sleep()` instead
- `fetch`/`axios`—Move to Activities
- `crypto.randomBytes()`—Use `workflow.uuid4()` or move to Activities

### Cross-Runtime Support

Bundle workflows written for Deno or Bun:

```typescript
const bundle = await bundleWorkflowCode({
  workflowsPath: './src/workflows.ts',
  inputFlavor: 'deno', // or 'bun' or 'auto'
  denoConfigPath: './deno.json', // For import maps
});
```

Supports:

- Deno's `npm:` specifiers
- URL imports (with caching)
- Import maps
- Bun's `bun:` builtins

### TypeScript Path Aliases

Use TypeScript path aliases like `@/utils` in your workflow code:

```typescript
// tsconfig.json
{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@/*": ["./src/*"],
      "@utils/*": ["./src/utils/*"]
    }
  }
}
```

```typescript
// In your workflow code
import { helper } from '@/utils/helper';
import { format } from '@utils/format';
```

Enable path alias resolution by setting `tsconfigPath`:

```typescript
const bundle = await bundleWorkflowCode({
  workflowsPath: './src/workflows.ts',
  tsconfigPath: true, // Auto-detect tsconfig.json
});

// Or specify a path explicitly
const bundle = await bundleWorkflowCode({
  workflowsPath: './src/workflows.ts',
  tsconfigPath: './tsconfig.json',
});
```

This works with both the esbuild and Bun.build backends.

### Static File Imports

Import Markdown, TOML, YAML, and text files directly in your workflow code using opt-in plugins. Files are read and embedded at build time:

```typescript
import { bundleWorkflowCode } from 'build-temporal-workflow';
import { textLoader, tomlLoader, yamlLoader } from 'build-temporal-workflow/plugins';

const bundle = await bundleWorkflowCode({
  workflowsPath: './src/workflows.ts',
  buildOptions: {
    plugins: [textLoader(), tomlLoader(), yamlLoader()],
  },
});
```

Then in your workflow code:

```typescript
import readme from './README.md'; // string
import config from './config.toml'; // parsed object
import data from './data.yaml'; // parsed object
import notes from './notes.txt'; // string
```

| Plugin           | Default Extensions | Import Result                   |
| ---------------- | ------------------ | ------------------------------- |
| `textLoader`     | `.txt`, `.md`      | String (file contents)          |
| `markdownLoader` | `.md`              | String (file contents)          |
| `tomlLoader`     | `.toml`            | Parsed object (via `smol-toml`) |
| `yamlLoader`     | `.yaml`, `.yml`    | Parsed object (via `yaml`)      |

Each plugin can be imported individually or all at once:

```typescript
// Individual imports
import { textLoader } from 'build-temporal-workflow/plugins/text';
import { markdownLoader } from 'build-temporal-workflow/plugins/markdown';
import { tomlLoader } from 'build-temporal-workflow/plugins/toml';
import { yamlLoader } from 'build-temporal-workflow/plugins/yaml';

// Or import all from the plugins module
import { textLoader, tomlLoader, yamlLoader } from 'build-temporal-workflow/plugins';
```

Custom extensions are supported:

```typescript
// Handle additional extensions
textLoader({ extensions: ['.txt', '.md', '.text', '.ascii'] });
yamlLoader({ extensions: ['.yaml', '.yml', '.eyaml'] });
```

For TypeScript support, add the type declarations to your `tsconfig.json`:

```json
{
  "compilerOptions": {
    "types": ["build-temporal-workflow/types"]
  }
}
```

Or use a triple-slash directive:

```typescript
/// <reference types="build-temporal-workflow/types" />
```

### Workflow Manifests

Generate manifests for debugging and validation:

```typescript
import { generateManifest, compareManifests } from 'build-temporal-workflow';

const manifest = generateManifest({
  workflowsPath: './src/workflows',
  bundleCode: bundle.code,
});

console.log(manifest.workflows);
// [{ name: 'orderWorkflow', sourceHash: 'abc123', line: 42 }, ...]

// Compare manifests to detect changes
const diff = compareManifests(oldManifest, newManifest);
console.log(diff.added); // New workflows
console.log(diff.removed); // Deleted workflows
console.log(diff.changed); // Modified workflows
```

## Performance

Measured with version 0.5.0 on a Fly.io Sprite (8-core AMD EPYC, 16 GB, Linux x64), Node v24.22.1, Bun 1.4.4, and `@temporalio/*` 1.27.0. The `@temporalio/worker` column is the baseline (Webpack). All times are means with 95% confidence intervals. 10 runs, 3 warmup, outliers filtered.

### Build Time

| Fixture              | @temporalio/worker |        esbuild (Node) |      Bun.build (Bun) |
| -------------------- | -----------------: | --------------------: | -------------------: |
| Small (~5 modules)   |       455ms ± 33ms | 58ms ± 3ms (**7.9x**) | 15ms ± 1ms (**30x**) |
| Medium (~20 modules) |        451ms ± 5ms | 70ms ± 4ms (**6.5x**) | 23ms ± 1ms (**20x**) |
| Large (~50+ modules) |       525ms ± 10ms | 90ms ± 7ms (**5.9x**) | 31ms ± 2ms (**17x**) |
| Heavy dependencies   |       411ms ± 11ms | 56ms ± 3ms (**7.3x**) | 14ms ± 1ms (**28x**) |

Version 0.5.0 made bundles isolate module state per workflow execution (see [Module isolation](#module-isolation)). That costs time per module in your project: on the same machine, 0.4.1 built these fixtures in 36–38ms with esbuild and 11–13ms with Bun.build.

### Memory Usage (Peak Heap)

| Fixture              | @temporalio/worker | esbuild (Node) |      Savings |
| -------------------- | -----------------: | -------------: | -----------: |
| Small (~5 modules)   |           71.87 MB |        5.49 MB | **92% less** |
| Medium (~20 modules) |           56.46 MB |        6.06 MB | **89% less** |
| Large (~50+ modules) |           50.13 MB |        7.91 MB | **84% less** |
| Heavy dependencies   |           70.68 MB |        5.16 MB | **93% less** |

To use the Bun bundler backend:

```typescript
const bundle = await bundleWorkflowCode({
  workflowsPath: './src/workflows.ts',
  bundler: 'bun', // explicitly use Bun.build
});
```

Run benchmarks yourself:

```bash
# Quick benchmark (small fixture only)
bun run benchmark:quick

# Full benchmark suite (10 runs, 3 warmup)
bun run benchmark:full

# Custom options
bun run benchmark -r 15 -w 5 -o markdown --file BENCHMARK.md

# Disable outlier filtering
bun run benchmark --no-filter-outliers

# Compare esbuild vs Bun.build (requires Bun runtime)
bun run benchmark:bun
```

The benchmark suite includes statistical analysis with 95% confidence intervals, outlier detection ([IQR method](https://en.wikipedia.org/wiki/Interquartile_range)), and significance testing ([Welch's t-test](https://en.wikipedia.org/wiki/Welch%27s_t-test)).

## Build Tool Integration

### Vite Plugin

Import workflow bundles directly in your Vite application using a query parameter:

```typescript
// vite.config.ts
import { temporalWorkflow } from 'build-temporal-workflow/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [temporalWorkflow()],
});
```

Then import workflows with the `?workflow` query parameter:

```typescript
// src/worker.ts
import { Worker } from '@temporalio/worker';
import bundle from './workflows?workflow';

const worker = await Worker.create({
  workflowBundle: bundle,
  taskQueue: 'my-queue',
});
```

The plugin also supports import attributes:

```typescript
import bundle from './workflows' with { type: 'workflow' };
```

#### Vite Plugin Options

```typescript
temporalWorkflow({
  // Custom query parameter (default: 'workflow')
  identifier: 'temporal',

  // Pass options to bundleWorkflowCode
  bundleOptions: {
    sourceMap: 'external',
    ignoreModules: ['some-lib'],
  },
});
```

In development mode, the plugin caches bundles and automatically rebuilds when workflow files change.

### Bun Plugin

Import workflow bundles directly when using Bun:

```typescript
// Register as a runtime plugin (e.g., in a preload script)
import { temporalWorkflow } from 'build-temporal-workflow/bun';

Bun.plugin(temporalWorkflow());
```

Then import workflows with the `?workflow` query parameter:

```typescript
// src/worker.ts
import { Worker } from '@temporalio/worker';
import bundle from './workflows?workflow';

const worker = await Worker.create({
  workflowBundle: bundle,
  taskQueue: 'my-queue',
});
```

The plugin also works with `Bun.build`:

```typescript
import { temporalWorkflow } from 'build-temporal-workflow/bun';

await Bun.build({
  entrypoints: ['./src/worker.ts'],
  outdir: './dist',
  plugins: [temporalWorkflow()],
});
```

#### Bun Plugin Options

```typescript
temporalWorkflow({
  // Custom query parameter (default: 'workflow')
  identifier: 'temporal',

  // Pass options to bundleWorkflowCode
  bundleOptions: {
    sourceMap: 'external',
    ignoreModules: ['some-lib'],
    buildOptions: {
      plugins: [yamlLoader()], // Add file loader plugins
    },
  },
});
```

The plugin caches bundles by path to avoid redundant builds.

## API Reference

### Primary APIs

| Function                               | Description                                        |
| -------------------------------------- | -------------------------------------------------- |
| `bundleWorkflowCode(options)`          | Bundle workflow code for use with Temporal Worker  |
| `watchWorkflowCode(options, callback)` | Watch for changes and rebuild automatically        |
| `getCachedBundle(options)`             | Get a bundle, using in-memory cache when possible  |
| `loadBundle(options)`                  | Load a pre-built bundle from disk                  |
| `analyzeReplaySafety(options)`         | Detect non-deterministic patterns in workflow code |
| `validateBundle(bundle, options)`      | Validate a bundle's structure and version          |
| `generateManifest(options)`            | Generate a manifest of workflow exports            |
| `WorkflowCodeBundler`                  | Class-based API with build contexts and watch mode |
| `createConsoleLogger()`                | Create a console-based logger for development      |

### Multi-Queue & Activity Bundling

| Function                           | Description                               | Docs                                                        |
| ---------------------------------- | ----------------------------------------- | ----------------------------------------------------------- |
| `bundleMultipleWorkflows(options)` | Bundle workflows for multiple task queues | [Multi-Queue Builds](./documentation/multi-queue-builds.md) |
| `bundleActivityCode(options)`      | Bundle activity implementations           | [Multi-Queue Builds](./documentation/multi-queue-builds.md) |
| `watchTemporalCode(options)`       | Coordinated watch across queues           | [Multi-Queue Builds](./documentation/multi-queue-builds.md) |

### Analysis & Validation

| Function                                       | Description                          | Docs                                                            |
| ---------------------------------------------- | ------------------------------------ | --------------------------------------------------------------- |
| `analyzeSize(bundle, budget?)`                 | Bundle size analysis with budgets    | [Bundle Analysis](./documentation/bundle-analysis.md)           |
| `compareBundle(prev, current)`                 | Compare two bundles for changes      | [Bundle Analysis](./documentation/bundle-analysis.md)           |
| `mapViolationsToSource(violations, sourceMap)` | Map violations to original source    | [Determinism Checking](./documentation/determinism-checking.md) |
| `analyzeHistorySize(code)`                     | Detect unbounded history growth      | [Determinism Checking](./documentation/determinism-checking.md) |
| `validateWorkflowExports(path)`                | Validate workflow function exports   | [Workflow Validation](./documentation/workflow-validation.md)   |
| `validateActivityTypes(path)`                  | Validate activity type serialization | [Workflow Validation](./documentation/workflow-validation.md)   |
| `checkWorkflowBoundaries(path)`                | Enforce package boundaries           | [Workflow Validation](./documentation/workflow-validation.md)   |

### CI/CD & Signing

| Function                            | Description                | Docs                                                      |
| ----------------------------------- | -------------------------- | --------------------------------------------------------- |
| `generateCIReport(bundle)`          | CI-friendly build report   | [CI/CD Integration](./documentation/ci-cd-integration.md) |
| `formatGitHubAnnotations(report)`   | GitHub Actions annotations | [CI/CD Integration](./documentation/ci-cd-integration.md) |
| `verifyDeterministicBuild(options)` | Verify reproducible builds | [CI/CD Integration](./documentation/ci-cd-integration.md) |
| `signBundle(bundle, privateKey)`    | Sign a bundle with Ed25519 | [Bundle Signing](./documentation/bundle-signing.md)       |
| `verifyBundle(signedBundle)`        | Verify a signed bundle     | [Bundle Signing](./documentation/bundle-signing.md)       |
| `generateSigningKeyPair()`          | Generate Ed25519 key pair  | [Bundle Signing](./documentation/bundle-signing.md)       |

### Plugins & TypeScript

| Function                                   | Description                   | Docs                                                                |
| ------------------------------------------ | ----------------------------- | ------------------------------------------------------------------- |
| `createPlugin(name, configure, priority?)` | Create a bundler plugin       | [Plugin System](./documentation/plugin-system.md)                   |
| `mergePlugins(...arrays)`                  | Merge and deduplicate plugins | [Plugin System](./documentation/plugin-system.md)                   |
| `typeCheckWorkflows(path, options?)`       | TypeScript type checking      | [TypeScript Integration](./documentation/typescript-integration.md) |
| `generateWorkflowDeclarations(path, out)`  | Generate `.d.ts` files        | [TypeScript Integration](./documentation/typescript-integration.md) |
| `bundleForTesting(options)`                | Test bundle with mocks        | [Testing](./documentation/testing.md)                               |
| `checkSdkCompatibility(version?)`          | Check SDK version compat      | [SDK Compatibility](./documentation/sdk-compatibility.md)           |

## CLI

```
bundle-temporal-workflow <command> [options]
```

### Commands

| Command          | Description                                       |
| ---------------- | ------------------------------------------------- |
| `build <path>`   | Bundle workflow code for use with Temporal Worker |
| `analyze <path>` | Analyze bundle composition and dependencies       |
| `check <path>`   | Build and validate against size budgets           |
| `verify <path>`  | Verify build determinism (reproducible builds)    |
| `sign <path>`    | Sign a bundle with Ed25519                        |
| `keygen`         | Generate a new Ed25519 signing key pair           |
| `doctor`         | Validate environment and SDK compatibility        |

### Build Options

| Flag                      | Description                                   |
| ------------------------- | --------------------------------------------- |
| `-o, --output <file>`     | Output file path (default: stdout)            |
| `-s, --source-map <mode>` | Source map mode: `inline`, `external`, `none` |
| `-m, --mode <mode>`       | Build mode: `development`, `production`       |
| `-i, --ignore <module>`   | Ignore a module (can be repeated)             |
| `-w, --watch`             | Watch for changes and rebuild                 |
| `--interceptor <path>`    | Add interceptor module (can be repeated)      |
| `--payload-converter <p>` | Path to custom payload converter              |
| `--failure-converter <p>` | Path to custom failure converter              |
| `--json`                  | Output result as JSON                         |
| `--budget <size>`         | Size budget (e.g., `500KB`, `1MB`)            |
| `--ci`                    | CI-friendly output mode                       |
| `--strict`                | Strict validation (fail on warnings)          |
| `--private-key <path>`    | Ed25519 private key for signing               |
| `--public-key <path>`     | Ed25519 public key for verification           |
| `-v, --verbose`           | Enable verbose logging                        |

### Examples

```bash
# Bundle workflows
bundle-temporal-workflow build ./src/workflows.ts -o ./dist/bundle.js

# Production build with external source map
bundle-temporal-workflow build ./src/workflows.ts -o ./dist/bundle.js --mode production --source-map external

# Analyze bundle composition
bundle-temporal-workflow analyze ./src/workflows.ts

# Check against a size budget
bundle-temporal-workflow check ./src/workflows.ts --budget 500KB --strict

# Verify reproducible builds
bundle-temporal-workflow verify ./src/workflows.ts

# Generate signing keys
bundle-temporal-workflow keygen

# Sign a bundle
bundle-temporal-workflow sign ./dist/bundle.js --private-key ./keys/private.key

# Check environment
bundle-temporal-workflow doctor
```

## Configuration

### BundleOptions

| Option                       | Type                                  | Default         | Description                               |
| ---------------------------- | ------------------------------------- | --------------- | ----------------------------------------- |
| `workflowsPath`              | `string`                              | _required_      | Path to workflows file or directory       |
| `mode`                       | `'development' \| 'production'`       | `'development'` | Build mode                                |
| `sourceMap`                  | `'inline' \| 'external' \| 'none'`    | `'inline'`      | Source map mode                           |
| `ignoreModules`              | `string[]`                            | `[]`            | Modules to exclude from bundle            |
| `workflowInterceptorModules` | `string[]`                            | `[]`            | Interceptor module paths                  |
| `payloadConverterPath`       | `string`                              | -               | Custom payload converter                  |
| `failureConverterPath`       | `string`                              | -               | Custom failure converter                  |
| `logger`                     | `Logger`                              | -               | Logger for build output                   |
| `report`                     | `boolean`                             | `true`          | Include metadata in bundle                |
| `inputFlavor`                | `'node' \| 'deno' \| 'bun' \| 'auto'` | `'auto'`        | Input flavor                              |
| `denoConfigPath`             | `string`                              | -               | Path to deno.json                         |
| `importMapPath`              | `string`                              | -               | Path to import map                        |
| `tsconfigPath`               | `string \| boolean`                   | -               | Path to tsconfig.json for aliases         |
| `treeShaking`                | `boolean`                             | `true`          | Eliminate unreachable code within modules |
| `bundler`                    | `'esbuild' \| 'bun' \| 'auto'`        | `'auto'`        | Bundler backend to use                    |
| `buildOptions`               | `esbuild.BuildOptions`                | -               | Additional esbuild options                |
| `plugins`                    | `BundlerPlugin[]`                     | `[]`            | Bundler plugins                           |

### Enforced esbuild Options

These options are enforced and cannot be overridden to preserve workflow type inference and determinism:

| Option      | Value   | Reason                               |
| ----------- | ------- | ------------------------------------ |
| `bundle`    | `true`  | Required for workflow isolation      |
| `format`    | `'cjs'` | Temporal's sandbox requires CommonJS |
| `minify`    | `false` | Preserves workflow function names    |
| `splitting` | `false` | Not supported in workflow sandbox    |
| `keepNames` | `true`  | Required for workflow type inference |

## Troubleshooting

### "Forbidden module 'X' found in workflow bundle"

Workflow code runs in a sandbox without access to Node.js APIs. If you're importing a module that uses Node APIs:

1. **Move to Activities**—Network calls, file I/O, and other side effects should be in Activities, not Workflows
2. **Use `ignoreModules`**—If a module is only used for types or is tree-shaken away, add it to `ignoreModules`
3. **Check the dependency chain**—The error message shows how the forbidden module was imported

### "Dynamic import found"

Dynamic `import()` is not allowed in workflows because the module resolved at runtime may differ between original execution and replay. Replace with static imports or move the logic to Activities.

### Bundle validation fails

If `validateBundleStructure` fails, check that:

1. The bundle was built with this package
2. The bundle wasn't corrupted during write
3. The bundle contains the required `__TEMPORAL__` global

## Contributing

```bash
# Install dependencies
bun install

# Run tests
bun test

# Run linter
bun run lint

# Run type checker
bun run typecheck

# Run benchmarks
bun run benchmark
```

## License

[MIT](./LICENSE)
