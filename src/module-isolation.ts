/**
 * Per-workflow module isolation for esbuild and Bun.build bundles.
 *
 * A Temporal Worker that reuses its V8 context (`reuseV8Context`, the default)
 * gives each workflow execution fresh module state through a proxy it installs
 * at `globalThis.__webpack_module_cache__`. Modules loaded while the bundle
 * first runs land in a shared cache. Modules loaded while a workflow is being
 * activated land in that workflow's own cache, so their top-level code runs
 * again for every workflow execution.
 *
 * Webpack's runtime supports this naturally: every module is a factory, and
 * `__webpack_require__` caches through that global. esbuild and Bun.build
 * instead hoist ES modules into one shared scope. To get the same behavior:
 *
 * 1. Source files resolve into the `temporal-module` namespace. esbuild decides
 *    whether a `file` module is CommonJS partly from the nearest package.json
 *    (`"type": "module"` forces ES module semantics), and a custom namespace
 *    opts out of that, so the syntax alone decides.
 * 2. Every JavaScript and TypeScript module is converted to CommonJS as it is
 *    loaded, so the bundler wraps each one in a lazily invoked `__commonJS`
 *    factory instead of hoisting it.
 * 3. The bundler's `__commonJS` helper is replaced with one that caches module
 *    records in `globalThis.__webpack_module_cache__`, read on every require.
 * 4. Paths in the output, source map, and metafile drop the namespace again.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

import { init as initModuleLexer, parse as parseModule } from 'es-module-lexer';
import type * as esbuild from 'esbuild';

/** The namespace converted source modules live in during a build. */
export const MODULE_NAMESPACE = 'temporal-module';

const CONVERTIBLE_LOADERS = new Set<esbuild.Loader>(['js', 'jsx', 'ts', 'tsx']);

const LOADER_BY_EXTENSION: Record<string, esbuild.Loader> = {
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
};

const NODE_MODULES_PATH = /[\\/]node_modules[\\/]/;

const SOURCE_FILE_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const lexerReady = initModuleLexer;

/**
 * Whether JavaScript source uses ES module syntax (`import`, `export`, or
 * `import.meta`). Source the lexer can't parse counts as a module: converting
 * a CommonJS file costs a little time, but leaving an ES module unconverted
 * would silently share its state across workflow executions.
 */
function usesModuleSyntax(source: string): boolean {
  try {
    return parseModule(source)[3];
  } catch {
    return true;
  }
}

/**
 * Whether a module must be converted to CommonJS. TypeScript and JSX always
 * are, since they need compiling anyway. JavaScript is converted only when it
 * contains module syntax; plain CommonJS loads natively and stays fast.
 * Call after `lexerReady` has resolved.
 */
function needsConversion(loader: esbuild.Loader, path: string, source: string): boolean {
  if (loader !== 'js') return true;
  if (path.endsWith('.cjs')) return false;
  if (path.endsWith('.mjs')) return true;
  return usesModuleSyntax(source);
}

interface ResolvePluginData {
  temporalModuleIsolationResolving?: true;
}

/**
 * Options for module isolation.
 */
export interface ModuleIsolationOptions {
  /**
   * The esbuild module used for conversion. Passed in so the conversion uses
   * the same esbuild instance as the bundle.
   */
  esbuild: typeof esbuild;

  /** An explicit tsconfig path, when the bundle was given one. */
  tsconfig?: string | undefined;
}

function loaderForPath(path: string): esbuild.Loader | undefined {
  return LOADER_BY_EXTENSION[extname(path)];
}

function contentsToString(contents: string | Uint8Array): string {
  return typeof contents === 'string' ? contents : new TextDecoder().decode(contents);
}

function isSourceModule(namespace: string): boolean {
  return namespace === 'file' || namespace === MODULE_NAMESPACE;
}

/**
 * Convert one module's source to CommonJS.
 *
 * The project's own files go through a single-file esbuild build so the
 * nearest tsconfig applies exactly as it would during bundling. Dependencies
 * in `node_modules` (which esbuild never compiles with the project's tsconfig)
 * and virtual modules (stubs, URL imports) use the much cheaper transform.
 */
async function convertToCommonJs(
  source: string,
  loader: esbuild.Loader,
  args: esbuild.OnLoadArgs,
  options: ModuleIsolationOptions,
): Promise<string> {
  if (isSourceModule(args.namespace) && !NODE_MODULES_PATH.test(args.path)) {
    const result = await options.esbuild.build({
      entryPoints: [args.path],
      bundle: false,
      write: false,
      format: 'cjs',
      platform: 'neutral',
      sourcemap: 'inline',
      logLevel: 'silent',
      ...(options.tsconfig ? { tsconfig: options.tsconfig } : {}),
      plugins: [
        {
          name: 'temporal-module-isolation-source',
          setup(build) {
            // Plugin-served modules, such as a virtual entrypoint, have no file
            // on disk, so resolve them without a filesystem lookup. Real files
            // resolve normally, because esbuild only discovers tsconfig for
            // paths it resolved itself.
            if (!existsSync(args.path)) {
              build.onResolve({ filter: /.*/ }, (resolveArgs) =>
                resolveArgs.kind === 'entry-point' ? { path: args.path } : undefined,
              );
            }
            build.onLoad({ filter: /.*/ }, () => ({ contents: source, loader }));
          },
        },
      ],
    });
    return result.outputFiles?.[0]?.text ?? '';
  }

  const result = await options.esbuild.transform(source, {
    loader,
    format: 'cjs',
    platform: 'neutral',
    sourcemap: 'inline',
    sourcefile: args.path,
    logLevel: 'silent',
  });
  return result.code;
}

async function toCommonJsLoadResult(
  result: esbuild.OnLoadResult,
  args: esbuild.OnLoadArgs,
  options: ModuleIsolationOptions,
): Promise<esbuild.OnLoadResult> {
  // Modules in our namespace have no implicit resolve directory.
  const withResolveDir =
    args.namespace === MODULE_NAMESPACE && result.resolveDir === undefined
      ? { ...result, resolveDir: dirname(args.path) }
      : result;

  if (withResolveDir.contents === undefined) {
    return withResolveDir;
  }

  const loader =
    withResolveDir.loader ??
    (isSourceModule(args.namespace) ? loaderForPath(args.path) : undefined) ??
    'js';
  if (!CONVERTIBLE_LOADERS.has(loader)) {
    return withResolveDir;
  }

  const source = contentsToString(withResolveDir.contents);
  await lexerReady;
  if (!needsConversion(loader, args.path, source)) {
    return withResolveDir;
  }

  const contents = await convertToCommonJs(source, loader, args, options);
  return { ...withResolveDir, contents, loader: 'js' };
}

/**
 * Whether a directory is inside a package with `"type": "module"`, by its
 * nearest package.json. Cached per directory.
 */
function createModuleScopeLookup(): (startPath: string) => boolean {
  const byDirectory = new Map<string, boolean>();

  const lookup = (directory: string): boolean => {
    const cached = byDirectory.get(directory);
    if (cached !== undefined) return cached;

    let isModuleScope: boolean;
    const packageJsonPath = join(directory, 'package.json');
    if (existsSync(packageJsonPath)) {
      try {
        const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
          type?: unknown;
        };
        isModuleScope = packageJson.type === 'module';
      } catch {
        isModuleScope = false;
      }
    } else {
      const parent = dirname(directory);
      isModuleScope = parent === directory ? false : lookup(parent);
    }
    byDirectory.set(directory, isModuleScope);
    return isModuleScope;
  };

  return (startPath) =>
    lookup(
      existsSync(startPath) && statSync(startPath).isDirectory()
        ? startPath
        : dirname(startPath),
    );
}

/**
 * Whether esbuild treats a `file`-namespace module at this path as an ES module
 * regardless of its syntax: `.mjs` and `.mts` files, and `.js` or `.ts` files in
 * a package with `"type": "module"`.
 */
function isForcedEsModule(
  path: string,
  isModuleScope: (path: string) => boolean,
): boolean {
  if (/\.m[jt]s$/.test(path)) return true;
  if (/\.c[jt]s$/.test(path)) return false;
  return isModuleScope(path);
}

/**
 * The first plugin in the list: moves source modules that esbuild would force
 * into ES module semantics into the `temporal-module` namespace, where their
 * converted CommonJS is treated as CommonJS.
 *
 * Everything else stays in the `file` namespace and resolves natively. For a
 * relative import, the target's directory is known before resolution, so most
 * imports skip `build.resolve` entirely; bare specifiers resolve once per
 * importer directory and are cached.
 */
export function createModuleNamespacePlugin(): esbuild.Plugin {
  return {
    name: 'temporal-module-namespace',
    setup(build) {
      const isModuleScope = createModuleScopeLookup();
      const resolutions = new Map<string, Promise<esbuild.OnResolveResult>>();

      const resolveIntoNamespace = async (
        args: esbuild.OnResolveArgs,
      ): Promise<esbuild.OnResolveResult> => {
        const resolved = await build.resolve(args.path, {
          kind: args.kind,
          importer: args.importer,
          namespace: args.namespace === MODULE_NAMESPACE ? 'file' : args.namespace,
          resolveDir: args.resolveDir,
          pluginData: {
            temporalModuleIsolationResolving: true,
          } satisfies ResolvePluginData,
        });

        if (resolved.errors.length > 0) {
          return { errors: resolved.errors, warnings: resolved.warnings };
        }

        const moveToNamespace =
          !resolved.external &&
          resolved.namespace === 'file' &&
          SOURCE_FILE_PATTERN.test(resolved.path) &&
          isForcedEsModule(resolved.path, isModuleScope);

        return {
          path: resolved.path,
          namespace: moveToNamespace ? MODULE_NAMESPACE : resolved.namespace,
          external: resolved.external,
          sideEffects: resolved.sideEffects,
          pluginData: resolved.pluginData as unknown,
          suffix: resolved.suffix,
          warnings: resolved.warnings,
        };
      };

      build.onResolve({ filter: /.*/ }, (args) => {
        const pluginData = args.pluginData as ResolvePluginData | undefined;
        if (pluginData?.temporalModuleIsolationResolving) {
          return undefined;
        }
        if (args.kind !== 'import-statement' && args.kind !== 'require-call') {
          return undefined;
        }

        const isRelative = args.path.startsWith('.') || isAbsolute(args.path);
        if (
          isRelative &&
          !isForcedEsModule(resolve(args.resolveDir, args.path), isModuleScope)
        ) {
          // Resolves natively into the `file` namespace; the fallback plugin
          // converts it there if it contains module syntax.
          return undefined;
        }

        const key = `${args.kind}\0${args.namespace}\0${args.resolveDir}\0${args.path}`;
        let resolution = resolutions.get(key);
        if (!resolution) {
          resolution = resolveIntoNamespace(args);
          resolutions.set(key, resolution);
        }
        return resolution;
      });
    },
  };
}

/**
 * Wrap plugins so every `onLoad` result they produce is converted to CommonJS.
 */
export function wrapPluginsForModuleIsolation(
  plugins: esbuild.Plugin[],
  options: ModuleIsolationOptions,
): esbuild.Plugin[] {
  return plugins.map((plugin) => ({
    name: plugin.name,
    setup(build) {
      const wrapped = new Proxy(build, {
        get(target, property, receiver) {
          if (property === 'onLoad') {
            return (
              filterOptions: esbuild.OnLoadOptions,
              callback: (
                args: esbuild.OnLoadArgs,
              ) =>
                | esbuild.OnLoadResult
                | null
                | undefined
                | Promise<esbuild.OnLoadResult | null | undefined>,
            ) =>
              target.onLoad(filterOptions, async (args) => {
                const result = await callback(args);
                return result ? toCommonJsLoadResult(result, args, options) : result;
              });
          }
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === 'function'
            ? (value as (...parameters: unknown[]) => unknown).bind(target)
            : value;
        },
      });
      return plugin.setup(wrapped);
    },
  }));
}

/**
 * The last plugin in the list: loads and converts source modules no other
 * plugin loaded, such as ES module dependencies in `node_modules`.
 *
 * With esbuild, source modules live in the `temporal-module` namespace. Bun.build
 * has no `build.resolve` to move them there, so for Bun this loads source
 * files from the `file` namespace instead (`namespace: 'file'`).
 */
export function createCommonJsFallbackPlugin(
  options: ModuleIsolationOptions & { namespace?: typeof MODULE_NAMESPACE | 'file' },
): esbuild.Plugin {
  const namespace = options.namespace ?? MODULE_NAMESPACE;
  const filter = namespace === 'file' ? SOURCE_FILE_PATTERN : /.*/;
  return {
    name: 'temporal-module-isolation',
    setup(build) {
      build.onLoad({ filter, namespace }, async (args) => {
        const loader = loaderForPath(args.path) ?? 'js';
        const contents = await readFile(args.path, 'utf8');
        if (namespace === 'file') {
          await lexerReady;
          if (!needsConversion(loader, args.path, contents)) {
            // Plain CommonJS: let the bundler load it natively.
            return undefined;
          }
        }
        return toCommonJsLoadResult(
          { contents, loader, resolveDir: dirname(args.path) },
          args,
          options,
        );
      });
    },
  };
}

const NAMESPACED_PATH = new RegExp(`${MODULE_NAMESPACE}:(/[^\\s"'*\\\\]+)`, 'g');

/**
 * Replace `temporal-module:/absolute/path` with the path esbuild would have
 * written for an ordinary file: relative to `baseDirectory`.
 */
export function restoreModulePaths(text: string, baseDirectory: string): string {
  if (!text.includes(`${MODULE_NAMESPACE}:`)) {
    return text;
  }
  return text.replace(NAMESPACED_PATH, (_, absolutePath: string) =>
    relative(baseDirectory, absolutePath),
  );
}

const INLINE_SOURCE_MAP =
  /(\/\/# sourceMappingURL=data:application\/json[^,]*;base64,)([A-Za-z0-9+/=]+)(\s*)$/;

/**
 * Restore module paths in bundle code: module comments in the code and the
 * `sources` of a trailing inline source map.
 */
export function restoreBundlePaths(code: string, baseDirectory: string): string {
  const restored = restoreModulePaths(code, baseDirectory);
  const match = restored.match(INLINE_SOURCE_MAP);
  if (!match?.[1] || !match[2] || match.index === undefined) {
    return restored;
  }
  const json = Buffer.from(match[2], 'base64').toString('utf8');
  const restoredJson = restoreModulePaths(json, baseDirectory);
  if (restoredJson === json) {
    return restored;
  }
  const encoded = Buffer.from(restoredJson, 'utf8').toString('base64');
  return `${restored.slice(0, match.index)}${match[1]}${encoded}${match[3] ?? ''}`;
}

/**
 * Restore module paths in a metafile: input keys and import paths.
 */
export function restoreMetafilePaths(
  metafile: esbuild.Metafile,
  baseDirectory: string,
): esbuild.Metafile {
  return JSON.parse(
    restoreModulePaths(JSON.stringify(metafile), baseDirectory),
  ) as esbuild.Metafile;
}

/**
 * The `__commonJS` helper that routes module records through the Worker's
 * module cache. It accepts both helper call shapes: esbuild passes
 * `{ "path": factory }` and Bun.build passes the factory itself.
 *
 * Module ids are assigned in definition order, which is identical every time
 * the bundle runs, so they are stable within and across V8 contexts.
 */
const MODULE_CACHE_COMMONJS_HELPER = `var __temporalModuleCount = 0;
var __commonJS = (cb) => {
  var factory = typeof cb === "function" ? cb : cb[Object.getOwnPropertyNames(cb)[0]];
  var id = "__temporal_module_" + __temporalModuleCount++;
  return function __require() {
    var cache = globalThis.__webpack_module_cache__;
    var mod = cache[id];
    if (mod === undefined) {
      mod = { exports: {} };
      cache[id] = mod;
      factory(mod.exports, mod);
    }
    return mod.exports;
  };
};`;

/** esbuild: a three-line arrow returning `function __require() { … }`. */
const ESBUILD_COMMONJS_HELPER =
  /var __commonJS = \(cb, mod\) => function __require\(\) \{\n[^\n]*\n\};/g;

/** Bun.build: a single-line arrow. */
const BUN_COMMONJS_HELPER = /var __commonJS = \(cb, mod\) => \(\) => \([^\n]*\);/g;

/**
 * Replace the bundler's `__commonJS` helper with the module-cache version.
 *
 * @throws Error when modules use `__commonJS` but the helper has an unknown
 * shape, because the bundle would silently share module state.
 */
export function routeCommonJsThroughModuleCache(code: string): string {
  const matches = [
    ...code.matchAll(ESBUILD_COMMONJS_HELPER),
    ...code.matchAll(BUN_COMMONJS_HELPER),
  ];

  if (matches.length === 0) {
    if (code.includes('__commonJS(')) {
      throw new Error(
        "Could not find the bundler's __commonJS helper to route modules through the Worker module cache. " +
          'The esbuild or Bun output format may have changed.',
      );
    }
    return code;
  }

  if (matches.length > 1) {
    throw new Error(
      `Expected one __commonJS helper in the bundle, found ${matches.length}. ` +
        'The esbuild or Bun output format may have changed.',
    );
  }

  const [match] = matches;
  if (!match || match.index === undefined) {
    return code;
  }
  // Keep the replacement on the same number of lines so source maps stay aligned.
  const lineCount = match[0].split('\n').length;
  const replacement = MODULE_CACHE_COMMONJS_HELPER.split('\n').join(' ');
  const padded = replacement + '\n'.repeat(lineCount - 1);
  return code.slice(0, match.index) + padded + code.slice(match.index + match[0].length);
}
