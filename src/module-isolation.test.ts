/**
 * Tests for per-workflow module isolation.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createContext, Script } from 'node:vm';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { describeBundlerModes } from '../test/bundler-modes';
import { bundleWorkflowCode } from './bundler';
import {
  restoreBundlePaths,
  restoreModulePaths,
  routeCommonJsThroughModuleCache,
} from './module-isolation';

const fixture = resolve(import.meta.dir, '../test/fixtures/module-state/workflows.ts');

interface Activator {
  moduleCache: Map<PropertyKey, unknown>;
}

/**
 * A V8 context with the module cache proxy a Temporal Worker installs when it
 * reuses its context (see `reusable-vm.js` in `@temporalio/worker`). Modules
 * stored while no activator exists are shared; the rest go to the current
 * activator's cache.
 */
function createReusableContext() {
  const context = createContext({}) as Record<string, unknown> & {
    __TEMPORAL_ACTIVATOR__?: Activator | undefined;
    __TEMPORAL__?: {
      importWorkflows(): Record<string, () => Promise<string>>;
      api: unknown;
    };
  };
  const sharedModules = new Map<PropertyKey, unknown>();
  const moduleCache = new Proxy(
    {},
    {
      get: (_, key) =>
        sharedModules.get(key) ?? context.__TEMPORAL_ACTIVATOR__?.moduleCache.get(key),
      set: (_, key, value) => {
        const activatorCache = context.__TEMPORAL_ACTIVATOR__?.moduleCache;
        if (activatorCache) {
          activatorCache.set(key, value);
        } else {
          sharedModules.set(key, value);
        }
        return true;
      },
    },
  );
  Object.defineProperty(context, '__webpack_module_cache__', {
    value: moduleCache,
    writable: false,
  });
  return context;
}

describeBundlerModes('module isolation', (bundler) => {
  it('gives each workflow activation fresh module state in a reused context', async () => {
    const bundle = await bundleWorkflowCode({ workflowsPath: fixture, bundler });
    const context = createReusableContext();
    new Script(bundle.code).runInContext(context);
    const api = context.__TEMPORAL__?.api;

    const results: string[] = [];
    for (let activation = 0; activation < 3; activation++) {
      context.__TEMPORAL_ACTIVATOR__ = { moduleCache: new Map() };
      const workflows = context.__TEMPORAL__!.importWorkflows();
      results.push(await workflows['countingWorkflow']!());
      context.__TEMPORAL_ACTIVATOR__ = undefined;
    }

    // Both the workflow module and the module it imports start fresh.
    expect(results).toEqual(['1:1', '1:1', '1:1']);
    // Modules loaded before any activation stay shared.
    expect(context.__TEMPORAL__?.api).toBe(api);
  });

  it('keeps module state within one activation', async () => {
    const bundle = await bundleWorkflowCode({ workflowsPath: fixture, bundler });
    const context = createReusableContext();
    new Script(bundle.code).runInContext(context);

    context.__TEMPORAL_ACTIVATOR__ = { moduleCache: new Map() };
    const workflows = context.__TEMPORAL__!.importWorkflows();
    const first = await workflows['countingWorkflow']!();
    const second = await context.__TEMPORAL__!.importWorkflows()['countingWorkflow']!();

    expect([first, second]).toEqual(['1:1', '2:2']);
  });

  it('writes module paths without the internal namespace', async () => {
    const bundle = await bundleWorkflowCode({ workflowsPath: fixture, bundler });

    expect(bundle.code).not.toContain('temporal-module:');
  });

  it('maps converted modules back to their original source', async () => {
    const bundle = await bundleWorkflowCode({ workflowsPath: fixture, bundler });
    const encoded = bundle.code.slice(
      bundle.code.lastIndexOf('base64,') + 'base64,'.length,
    );
    const map = JSON.parse(Buffer.from(encoded, 'base64').toString()) as {
      sources: string[];
      sourcesContent: string[];
    };

    const index = map.sources.indexOf('test/fixtures/module-state/state.ts');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(map.sourcesContent[index]).toStartWith('/**\n * Module-level state.');
  });
});

describe('routeCommonJsThroughModuleCache', () => {
  const esbuildHelper = [
    'var __commonJS = (cb, mod) => function __require() {',
    '  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;',
    '};',
  ].join('\n');
  const bunHelper =
    'var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);';

  // esbuild 0.28.1 and later reset the module record when its factory throws.
  const esbuildTryCatchHelper = [
    'var __commonJS = (cb, mod) => function __require() {',
    '  try {',
    '    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;',
    '  } catch (e) {',
    '    throw mod = 0, e;',
    '  }',
    '};',
  ].join('\n');

  it.each([
    ['esbuild', esbuildHelper],
    ['esbuild 0.28', esbuildTryCatchHelper],
    ['Bun.build', bunHelper],
  ])('replaces the %s helper without changing the line count', (_, helper) => {
    const code = `var a = 1;\n${helper}\nvar require_x = __commonJS({ "x.js"(exports) {} });`;

    const routed = routeCommonJsThroughModuleCache(code);

    expect(routed).toContain('globalThis.__webpack_module_cache__');
    expect(routed.split('\n')).toHaveLength(code.split('\n').length);
    expect(routed.split('\n').at(-1)).toBe(
      'var require_x = __commonJS({ "x.js"(exports) {} });',
    );
  });

  it('leaves code without CommonJS modules alone', () => {
    expect(routeCommonJsThroughModuleCache('var a = 1;')).toBe('var a = 1;');
  });

  it('fails loudly when modules use an unrecognized helper', () => {
    const code = 'var __commonJS = (cb) => cb;\nvar require_x = __commonJS({});';

    expect(() => routeCommonJsThroughModuleCache(code)).toThrow(/__commonJS helper/);
  });
});

describe('restoreModulePaths', () => {
  it('rewrites namespaced paths relative to the base directory', () => {
    expect(restoreModulePaths('// temporal-module:/repo/src/a.ts', '/repo')).toBe(
      '// src/a.ts',
    );
  });

  it('rewrites paths inside an inline source map', () => {
    const map = { version: 3, sources: ['temporal-module:/repo/src/a.ts'], mappings: '' };
    const code = `x;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;

    const restored = restoreBundlePaths(code, '/repo');
    const encoded = restored.split('base64,')[1] ?? '';

    expect(JSON.parse(Buffer.from(encoded, 'base64').toString()).sources).toEqual([
      'src/a.ts',
    ]);
  });
});

describeBundlerModes('module conversion', (bundler) => {
  it('compiles each module with its nearest tsconfig', async () => {
    const bundle = await bundleWorkflowCode({
      workflowsPath: resolve(
        import.meta.dir,
        '../test/fixtures/tsconfig-jsx/workflows.tsx',
      ),
      bundler,
    });

    expect(bundle.code).toContain('h("div"');
  });
});

describe('relative imports into an ES module scope', () => {
  const crossScope = resolve(
    import.meta.dir,
    '../test/fixtures/cross-scope/workflows.ts',
  );

  it('fail loudly with esbuild instead of sharing state', async () => {
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun's expect().rejects returns a Promise
    await expect(
      bundleWorkflowCode({ workflowsPath: crossScope, bundler: 'esbuild' }),
    ).rejects.toThrow();
    const error = await bundleWorkflowCode({
      workflowsPath: crossScope,
      bundler: 'esbuild',
    }).catch((caught: unknown) => caught as { context?: { details?: string } });
    expect(
      String((error as { context?: { details?: string } }).context?.details),
    ).toContain('Import it by its package name');
  });

  it('stay isolated with Bun.build, which decides CommonJS from syntax', async () => {
    const bundle = await bundleWorkflowCode({
      workflowsPath: crossScope,
      bundler: 'bun',
    });
    const context = createReusableContext();
    new Script(bundle.code).runInContext(context);

    const results: unknown[] = [];
    for (let activation = 0; activation < 2; activation++) {
      context.__TEMPORAL_ACTIVATOR__ = { moduleCache: new Map() };
      results.push(
        await context.__TEMPORAL__!.importWorkflows()['crossScopeWorkflow']!(),
      );
      context.__TEMPORAL_ACTIVATOR__ = undefined;
    }
    expect(results).toEqual([1, 1]);
  });
});

describeBundlerModes('build errors in converted modules', (bundler) => {
  it('point at the original source, not the converted module', async () => {
    const workflowsPath = resolve(
      import.meta.dir,
      '../test/fixtures/missing-import/workflows.ts',
    );
    const error = await bundleWorkflowCode({ workflowsPath, bundler }).then(
      () => undefined,
      (caught: unknown) => caught as { context?: { details?: string } },
    );

    const details = String(error?.context?.details);
    // `'./does-not-exist'` starts at line 4, column 24 of the original file.
    expect(details).toContain('test/fixtures/missing-import/workflows.ts:4:24');
    expect(details).not.toContain('temporal-module');
  });
});

describeBundlerModes('dynamic imports in dependencies', (bundler) => {
  // A dependency that loads an ES-module-only package with `import()`. The
  // fixture is generated under the ignored `.tmp` directory because it needs a
  // `node_modules` folder; the SDK still resolves from the repository's own.
  let root: string;

  beforeAll(() => {
    const tmp = resolve(import.meta.dir, '../.tmp');
    mkdirSync(tmp, { recursive: true });
    root = mkdtempSync(join(tmp, 'dynamic-import-'));
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'dynamic-import-fixture', private: true }),
      'node_modules/esm-only/package.json': JSON.stringify({
        name: 'esm-only',
        type: 'module',
        main: 'index.js',
      }),
      'node_modules/esm-only/index.js':
        'let count = 0;\nexport function next() {\n  count += 1;\n  return count;\n}\n',
      'node_modules/cjs-loader/package.json': JSON.stringify({
        name: 'cjs-loader',
        main: 'index.js',
      }),
      'node_modules/cjs-loader/index.js': 'exports.load = () => import("esm-only");\n',
      'workflows.ts':
        "import { load } from 'cjs-loader';\n\nexport async function dynamicImportWorkflow(): Promise<number> {\n  const { next } = await load();\n  return next();\n}\n",
    };
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('isolates modules a dependency loads with import()', async () => {
    const bundle = await bundleWorkflowCode({
      workflowsPath: join(root, 'workflows.ts'),
      bundler,
    });
    const context = createReusableContext();
    new Script(bundle.code).runInContext(context);

    const results: unknown[] = [];
    for (let activation = 0; activation < 2; activation++) {
      context.__TEMPORAL_ACTIVATOR__ = { moduleCache: new Map() };
      results.push(
        await context.__TEMPORAL__!.importWorkflows()['dynamicImportWorkflow']!(),
      );
      context.__TEMPORAL_ACTIVATOR__ = undefined;
    }
    expect(results).toEqual([1, 1]);
  });
});

describeBundlerModes('.mjs and .mts modules', (bundler) => {
  // esbuild treats a path ending in `.mjs` or `.mts` as an ES module whatever
  // its namespace. The fixture is generated under the ignored `.tmp` directory
  // because it needs a `node_modules` folder.
  let root: string;

  beforeAll(() => {
    const tmp = resolve(import.meta.dir, '../.tmp');
    mkdirSync(tmp, { recursive: true });
    root = mkdtempSync(join(tmp, 'module-extensions-'));
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'module-extensions-fixture',
        private: true,
      }),
      'node_modules/mjs-package/package.json': JSON.stringify({
        name: 'mjs-package',
        exports: './index.mjs',
      }),
      'node_modules/mjs-package/index.mjs':
        'let count = 0;\nexport function next() {\n  count += 1;\n  return count;\n}\n',
      'counter.mts':
        'let count = 0;\n\nexport function next(): number {\n  count += 1;\n  return count;\n}\n',
      'workflows.mts':
        "import { next as nextFromPackage } from 'mjs-package';\nimport { next } from './counter.mts';\n\nexport async function extensionsWorkflow(): Promise<number[]> {\n  return [nextFromPackage(), next()];\n}\n",
      'forbidden.mts':
        "import { readFileSync } from 'node:fs';\n\nexport async function forbiddenWorkflow(): Promise<string> {\n  return readFileSync('state.txt', 'utf8');\n}\n",
    };
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('are converted to CommonJS and isolated', async () => {
    const bundle = await bundleWorkflowCode({
      workflowsPath: join(root, 'workflows.mts'),
      bundler,
    });
    const context = createReusableContext();
    new Script(bundle.code).runInContext(context);

    const results: unknown[] = [];
    for (let activation = 0; activation < 2; activation++) {
      context.__TEMPORAL_ACTIVATOR__ = { moduleCache: new Map() };
      results.push(
        await context.__TEMPORAL__!.importWorkflows()['extensionsWorkflow']!(),
      );
      context.__TEMPORAL_ACTIVATOR__ = undefined;
    }
    expect(results).toEqual([
      [1, 1],
      [1, 1],
    ]);
    // Module comments name the original file.
    expect(bundle.code).toMatch(/^\/\/ \S+\/node_modules\/mjs-package\/index\.mjs$/m);
  });

  it('are named by their source file in build errors', async () => {
    const error = await bundleWorkflowCode({
      workflowsPath: join(root, 'forbidden.mts'),
      bundler,
    }).then(
      () => undefined,
      (caught: unknown) => caught as { context?: { details?: string } },
    );

    expect(String(error?.context?.details)).toMatch(
      /imported from \S+\/forbidden\.mts\)/,
    );
  });
});

describe('export conditions of converted imports', () => {
  // Converting a module turns its `import` statements into `require()` calls.
  // These packages tell apart which of the two the bundle resolved them as. The
  // fixture is generated under the ignored `.tmp` directory because it needs a
  // `node_modules` folder.
  let root: string;

  beforeAll(() => {
    const tmp = resolve(import.meta.dir, '../.tmp');
    mkdirSync(tmp, { recursive: true });
    root = mkdtempSync(join(tmp, 'import-conditions-'));
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'import-conditions-fixture',
        private: true,
      }),
      // Only an `import` condition, like `@temporal-contract/contract`.
      'node_modules/import-only/package.json': JSON.stringify({
        name: 'import-only',
        type: 'module',
        exports: { '.': { import: './index.js' } },
      }),
      'node_modules/import-only/index.js':
        'let count = 0;\nexport function next() {\n  count += 1;\n  return count;\n}\n',
      // ES module dependencies that re-export it, like
      // `@temporal-contract/worker/workflow`: one in a `"type": "module"`
      // package and one that uses module syntax without it.
      'node_modules/reexport-module-scope/package.json': JSON.stringify({
        name: 'reexport-module-scope',
        type: 'module',
        exports: { './workflow': { import: './workflow.js' } },
      }),
      'node_modules/reexport-module-scope/workflow.js':
        "export { next } from 'import-only';\n",
      'node_modules/reexport-commonjs-scope/package.json': JSON.stringify({
        name: 'reexport-commonjs-scope',
        exports: { '.': { import: './index.js' } },
      }),
      'node_modules/reexport-commonjs-scope/index.js':
        "export { next } from 'import-only';\n",
      'node_modules/dual/package.json': JSON.stringify({
        name: 'dual',
        exports: { '.': { import: './index.mjs', require: './index.cjs' } },
      }),
      'node_modules/dual/index.mjs': "export const condition = 'import';\n",
      'node_modules/dual/index.cjs': "exports.condition = 'require';\n",
      'node_modules/cjs-dependency/package.json': JSON.stringify({
        name: 'cjs-dependency',
        main: 'index.js',
      }),
      'node_modules/cjs-dependency/index.js':
        "exports.condition = require('dual').condition;\n",
      'import-only.ts':
        "import { next } from 'reexport-module-scope/workflow';\nimport { next as nextAgain } from 'reexport-commonjs-scope';\n\nexport async function importOnlyWorkflow(): Promise<number[]> {\n  return [next(), nextAgain()];\n}\n",
      'conditions.ts':
        "import { condition as imported } from 'dual';\nimport { condition as required } from 'cjs-dependency';\n\nexport async function conditionsWorkflow(): Promise<string[]> {\n  return [imported, required];\n}\n",
      // es-module-lexer can't parse TypeScript's `import … = require()`.
      'import-equals.ts':
        "import { next } from 'import-only';\nimport cjs = require('cjs-dependency');\n\nexport async function importEqualsWorkflow(): Promise<string> {\n  return `${next()}:${cjs.condition}`;\n}\n",
    };
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function runWorkflow(file: string, workflow: string): Promise<unknown[]> {
    const bundle = await bundleWorkflowCode({
      workflowsPath: join(root, file),
      bundler: 'esbuild',
    });
    const context = createReusableContext();
    new Script(bundle.code).runInContext(context);

    const results: unknown[] = [];
    for (let activation = 0; activation < 2; activation++) {
      context.__TEMPORAL_ACTIVATOR__ = { moduleCache: new Map() };
      results.push(await context.__TEMPORAL__!.importWorkflows()[workflow]!());
      context.__TEMPORAL_ACTIVATOR__ = undefined;
    }
    return results;
  }

  it('resolve packages whose exports only have an import condition', async () => {
    // One shared instance of `import-only`, fresh in every activation.
    expect(await runWorkflow('import-only.ts', 'importOnlyWorkflow')).toEqual([
      [1, 2],
      [1, 2],
    ]);
  });

  it('stay apart from require() calls, which keep the require condition', async () => {
    expect(await runWorkflow('conditions.ts', 'conditionsWorkflow')).toEqual([
      ['import', 'require'],
      ['import', 'require'],
    ]);
  });

  it('are found in TypeScript that es-module-lexer cannot parse', async () => {
    expect(await runWorkflow('import-equals.ts', 'importEqualsWorkflow')).toEqual([
      '1:require',
      '1:require',
    ]);
  });
});

describe('default imports in an ES module scope', () => {
  // In a `"type": "module"` package, or an `.mjs`/`.mts` file, esbuild
  // converts a default import with Node's interop, which makes `default` the
  // whole `module.exports`. That is right for real CommonJS, but a converted ES
  // module's `default` is its default export. The fixture is generated under
  // the ignored `.tmp` directory because it needs a `node_modules` folder.
  let root: string;

  beforeAll(() => {
    const tmp = resolve(import.meta.dir, '../.tmp');
    mkdirSync(tmp, { recursive: true });
    root = mkdtempSync(join(tmp, 'default-imports-'));
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'default-imports-fixture', private: true }),
      // CommonJS compiled from ES modules, like Babel or tsc output. Node's
      // interop gives an ES module importer the whole `module.exports`.
      'node_modules/compiled-cjs/package.json': JSON.stringify({
        name: 'compiled-cjs',
        main: 'index.js',
      }),
      'node_modules/compiled-cjs/index.js':
        'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = function compiledDefault() {\n  return "compiled default";\n};\n',
      'esm/package.json': JSON.stringify({ type: 'module' }),
      'esm/greet.ts':
        "export default function greet(): string {\n  return 'default';\n}\n\nexport function named(): string {\n  return 'named';\n}\n",
      'esm/reexport.ts': "export { default } from './greet';\n",
      'esm/workflows.ts':
        "import greet, { named } from './greet';\nimport * as greetings from './greet';\nimport reexported from './reexport';\nimport compiled from 'compiled-cjs';\n\nexport async function defaultImportWorkflow(): Promise<string[]> {\n  return [\n    greet(),\n    named(),\n    greetings.default(),\n    reexported(),\n    typeof compiled === 'object' ? 'module.exports' : typeof compiled,\n  ];\n}\n",
      'esm/workflows.mts':
        "import greet from './greet';\n\nexport async function mtsDefaultImportWorkflow(): Promise<string> {\n  return greet();\n}\n",
    };
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function runWorkflow(file: string, workflow: string): Promise<unknown[]> {
    const bundle = await bundleWorkflowCode({
      workflowsPath: join(root, file),
      bundler: 'esbuild',
    });
    const context = createReusableContext();
    new Script(bundle.code).runInContext(context);

    const results: unknown[] = [];
    for (let activation = 0; activation < 2; activation++) {
      context.__TEMPORAL_ACTIVATOR__ = { moduleCache: new Map() };
      results.push(await context.__TEMPORAL__!.importWorkflows()[workflow]!());
      context.__TEMPORAL_ACTIVATOR__ = undefined;
    }
    return results;
  }

  it('get the default export of converted ES modules, and Node interop for CommonJS', async () => {
    const expected = ['default', 'named', 'default', 'default', 'module.exports'];
    expect(await runWorkflow('esm/workflows.ts', 'defaultImportWorkflow')).toEqual([
      expected,
      expected,
    ]);
  });

  it('get the default export from .mts files', async () => {
    expect(await runWorkflow('esm/workflows.mts', 'mtsDefaultImportWorkflow')).toEqual([
      'default',
      'default',
    ]);
  });
});
