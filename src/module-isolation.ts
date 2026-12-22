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
 *    opts out of that, so the syntax alone decides. A `.mjs` or `.mts`
 *    extension forces ES module semantics in every namespace, so those paths
 *    get a suffix there.
 * 2. Every JavaScript and TypeScript module is converted to CommonJS as it is
 *    loaded, so the bundler wraps each one in a lazily invoked `__commonJS`
 *    factory instead of hoisting it.
 * 3. The bundler's `__commonJS` helper is replaced with one that caches module
 *    records in `globalThis.__webpack_module_cache__`, read on every require.
 * 4. Paths in the output, source map, and metafile drop the namespace again.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import {
  ImportType,
  init as initModuleLexer,
  parse as parseModule,
} from 'es-module-lexer';
import type * as esbuild from 'esbuild';
import { write } from 'prose-writer';

/** The namespace converted source modules live in during a build. */
export const MODULE_NAMESPACE = 'temporal-module';

/**
 * esbuild treats a module whose path ends in `.mjs` or `.mts` as an ES module
 * in every namespace, which would leave a converted module's `module` and
 * `exports` pointing at globals. In the `temporal-module` namespace those paths
 * get this suffix, so the converted syntax decides. It ends in `.js` so that
 * plugin filters for source files, such as the one that finds dynamic imports,
 * still match.
 */
const COMMONJS_PATH_SUFFIX = '?temporal-commonjs.js';

/** The path a source file has in the `temporal-module` namespace. */
function toNamespacePath(path: string): string {
  return /\.m[jt]s$/.test(path) ? `${path}${COMMONJS_PATH_SUFFIX}` : path;
}

/** The source file a `temporal-module` namespace path stands for. */
function fromNamespacePath(path: string): string {
  return path.endsWith(COMMONJS_PATH_SUFFIX)
    ? path.slice(0, -COMMONJS_PATH_SUFFIX.length)
    : path;
}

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

/** Import kinds that load a module into the bundle. */
const ISOLATED_IMPORT_KINDS = new Set<esbuild.ImportKind>([
  'import-statement',
  'require-call',
  'dynamic-import',
]);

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

  /**
   * Fail when a `file`-namespace module that needs conversion sits in an ES
   * module scope (`"type": "module"`, `.mjs`, or `.mts`). esbuild would treat
   * its converted CommonJS as an ES module, so its state would silently be
   * shared across workflow executions. It's only reachable through a relative
   * import from an ordinary package into a `"type": "module"` one. Bun.build
   * decides CommonJS from syntax alone, so it doesn't need this.
   */
  rejectForcedEsModules?: boolean;
}

/** Per-build package scope lookups, keyed by the build's options object. */
const moduleScopeLookups = new WeakMap<
  ModuleIsolationOptions,
  (path: string) => boolean
>();

function moduleScopeLookupFor(
  options: ModuleIsolationOptions,
): (path: string) => boolean {
  let lookup = moduleScopeLookups.get(options);
  if (!lookup) {
    lookup = createModuleScopeLookup();
    moduleScopeLookups.set(options, lookup);
  }
  return lookup;
}

function forcedEsModuleError(path: string): esbuild.PartialMessage {
  return {
    text: write(
      `${path} is in an ES module scope ("type": "module" or an .mjs/.mts extension),`,
      'but a relative import from outside that scope reached it,',
      'so its module state could not be isolated per workflow execution.',
      'Import it by its package name instead of a relative path.',
    )
      .toString()
      .trimEnd(),
  };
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

/**
 * The interop esbuild writes for an import in a module that Node treats as an
 * ES module (in a `"type": "module"` package, or an `.mjs` or `.mts` file):
 * `__toESM(require("specifier"), 1)`. The `1` is Node's rule for importing
 * CommonJS: `default` is the whole `module.exports`, even when the module sets
 * `__esModule`.
 */
const NODE_INTEROP_IMPORT = /__toESM\(require\(("(?:[^"\\]|\\.)*")\), 1\)/g;

/**
 * Whether `specifier`, imported from the module at `args.path`, resolves to an
 * ES module that isolation converts to CommonJS. False for real CommonJS,
 * external modules, and anything that isn't a JavaScript or TypeScript file.
 */
async function resolvesToConvertedEsModule(
  specifier: string,
  args: esbuild.OnLoadArgs,
  resolveDir: string,
  build: Pick<esbuild.PluginBuild, 'resolve'>,
): Promise<boolean> {
  let resolved: esbuild.ResolveResult;
  try {
    resolved = await build.resolve(specifier, {
      kind: 'import-statement',
      importer: args.path,
      namespace: 'file',
      resolveDir,
    });
  } catch {
    // Bun.build's plugin API doesn't implement `build.resolve` yet.
    return false;
  }
  if (resolved.errors.length > 0 || resolved.external) return false;
  // The namespace only holds modules that esbuild would force into ES module
  // semantics, and all of them are converted.
  if (resolved.namespace === MODULE_NAMESPACE) return true;
  if (resolved.namespace !== 'file' || !SOURCE_FILE_PATTERN.test(resolved.path)) {
    return false;
  }
  return fileNeedsConversion(resolved.path, loaderForPath(resolved.path) ?? 'js');
}

/**
 * Give imports of converted ES modules the default export again.
 *
 * Converting a module rewrites its imports as `require()` calls before they are
 * resolved. In a module Node treats as an ES module, esbuild converts each one
 * with Node's interop (see `NODE_INTEROP_IMPORT`), so a default import of
 * another converted ES module got its whole `module.exports` instead of its
 * default export. Those imports now use esbuild's usual interop, which honors
 * `__esModule`; imports of real CommonJS keep Node's rule. The flag goes from
 * `1` to `0` rather than being removed, so columns in the inline source map
 * still line up.
 */
async function useDefaultExportsOfConvertedImports(
  contents: string,
  args: esbuild.OnLoadArgs,
  resolveDir: string,
  build: Pick<esbuild.PluginBuild, 'resolve'> | undefined,
): Promise<string> {
  if (!build) return contents;
  const literals = new Set(
    Array.from(contents.matchAll(NODE_INTEROP_IMPORT), (match) => match[1] ?? ''),
  );
  if (literals.size === 0) return contents;

  const converted = new Set<string>();
  await Promise.all(
    Array.from(literals, async (literal) => {
      const specifier = JSON.parse(literal) as string;
      if (await resolvesToConvertedEsModule(specifier, args, resolveDir, build)) {
        converted.add(literal);
      }
    }),
  );
  if (converted.size === 0) return contents;

  return contents.replace(NODE_INTEROP_IMPORT, (match, literal: string) =>
    converted.has(literal) ? `__toESM(require(${literal}), 0)` : match,
  );
}

async function toCommonJsLoadResult(
  result: esbuild.OnLoadResult,
  args: esbuild.OnLoadArgs,
  options: ModuleIsolationOptions,
  build?: Pick<esbuild.PluginBuild, 'resolve'>,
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

  if (
    options.rejectForcedEsModules &&
    args.namespace === 'file' &&
    // esbuild only forces ES module semantics on JavaScript and TypeScript
    // extensions; data files served as JavaScript (TOML, YAML, text) stay
    // CommonJS after conversion.
    SOURCE_FILE_PATTERN.test(args.path) &&
    isForcedEsModule(args.path, moduleScopeLookupFor(options))
  ) {
    return { errors: [forcedEsModuleError(args.path)] };
  }

  const contents = await useDefaultExportsOfConvertedImports(
    await convertToCommonJs(source, loader, args, options),
    args,
    withResolveDir.resolveDir ?? dirname(args.path),
    build,
  );
  recordConversion(options, args.path, contents, source, loader);
  return { ...withResolveDir, contents, loader: 'js' };
}

/**
 * The specifiers in a module's static `import` and `export … from` statements.
 */
function staticImportsOf(source: string): ReadonlySet<string> {
  const specifiers = new Set<string>();
  for (const { n: specifier, t: type } of parseModule(source)[0]) {
    if (type === ImportType.Static && specifier !== undefined) {
      specifiers.add(specifier);
    }
  }
  return specifiers;
}

/**
 * The specifiers a converted module loaded with static `import` and
 * `export … from` statements before conversion turned them into `require()`
 * calls. Dynamic `import()` survives conversion, so it isn't included.
 *
 * es-module-lexer reads JavaScript and nearly all TypeScript as written, but
 * some TypeScript, such as `import x = require('y')`, makes it throw. Those
 * modules are lexed again with their types stripped.
 */
async function staticImportsBeforeConversion(
  record: ConversionRecord,
  options: ModuleIsolationOptions,
): Promise<ReadonlySet<string>> {
  await lexerReady;
  try {
    return staticImportsOf(record.source);
  } catch {
    try {
      const { code } = await options.esbuild.transform(record.source, {
        loader: record.loader,
        logLevel: 'silent',
        // Keep imports whose bindings are unused, as the conversion may have.
        tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      });
      return staticImportsOf(code);
    } catch {
      return new Set();
    }
  }
}

/**
 * The kind an import had before its module was converted to CommonJS.
 *
 * Conversion turns `import` and `export … from` statements into `require()`
 * calls, and esbuild resolves a `require()` call with the `require` export
 * condition. A package whose `exports` map lists only `import` would then fail
 * to resolve, and a package with both would resolve to its CommonJS build. So
 * a `require()` call that was an import in the original source is resolved as
 * an import, while `require()` calls that were already in the source keep the
 * `require` condition.
 */
async function importKindBeforeConversion(
  args: esbuild.OnResolveArgs,
  options: ModuleIsolationOptions,
): Promise<esbuild.ImportKind> {
  if (args.kind !== 'require-call') {
    return args.kind;
  }
  const record = conversionsByBuild.get(options)?.get(fromNamespacePath(args.importer));
  if (!record) {
    return args.kind;
  }
  record.staticImports ??= staticImportsBeforeConversion(record, options);
  const staticImports = await record.staticImports;
  return staticImports.has(args.path) ? 'import-statement' : args.kind;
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
 * importer directory and import kind, and are cached.
 *
 * Bare specifiers that a converted module originally imported resolve as
 * imports, with the `import` export condition, as they would have without
 * conversion (see `importKindBeforeConversion`). That needs `build.resolve`,
 * which Bun.build's plugin API doesn't implement, so this plugin is esbuild
 * only.
 */
export function createModuleNamespacePlugin(
  options: ModuleIsolationOptions,
): esbuild.Plugin {
  return {
    name: 'temporal-module-namespace',
    setup(build) {
      const isModuleScope = createModuleScopeLookup();
      const resolutions = new Map<string, Promise<esbuild.OnResolveResult>>();

      const resolveIntoNamespace = async (
        args: esbuild.OnResolveArgs,
        kind: esbuild.ImportKind,
      ): Promise<esbuild.OnResolveResult> => {
        const resolved = await build.resolve(args.path, {
          kind,
          importer: fromNamespacePath(args.importer),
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
          path: moveToNamespace ? toNamespacePath(resolved.path) : resolved.path,
          namespace: moveToNamespace ? MODULE_NAMESPACE : resolved.namespace,
          external: resolved.external,
          sideEffects: resolved.sideEffects,
          pluginData: resolved.pluginData as unknown,
          suffix: resolved.suffix,
          warnings: resolved.warnings,
        };
      };

      const resolveCached = async (
        args: esbuild.OnResolveArgs,
      ): Promise<esbuild.OnResolveResult> => {
        const kind = await importKindBeforeConversion(args, options);
        const key = `${kind}\0${args.namespace}\0${args.resolveDir}\0${args.path}`;
        let resolution = resolutions.get(key);
        if (!resolution) {
          resolution = resolveIntoNamespace(args, kind);
          resolutions.set(key, resolution);
        }
        return resolution;
      };

      const handle = (
        args: esbuild.OnResolveArgs,
      ): Promise<esbuild.OnResolveResult> | undefined => {
        const pluginData = args.pluginData as ResolvePluginData | undefined;
        if (pluginData?.temporalModuleIsolationResolving) {
          return undefined;
        }
        // Dynamic `import()` is forbidden in workflow code, but dependencies use
        // it, and esbuild bundles their targets like any other module.
        if (!ISOLATED_IMPORT_KINDS.has(args.kind)) {
          return undefined;
        }

        const isPath = args.path.startsWith('.') || isAbsolute(args.path);
        if (
          isPath &&
          !isForcedEsModule(resolve(args.resolveDir, args.path), isModuleScope)
        ) {
          // Resolves natively into the `file` namespace; the fallback plugin
          // converts it there if it contains module syntax. Paths don't go
          // through `exports` maps, so they skip `importKindBeforeConversion`.
          return undefined;
        }

        return resolveCached(args);
      };

      // esbuild evaluates these filters in Go, so an import that matches
      // neither never crosses into JavaScript. Bare and absolute specifiers
      // can land anywhere and always come here. Relative imports only come
      // here from modules already in the namespace, which live in an ES module
      // scope; relative imports between ordinary files stay native.
      build.onResolve({ filter: /^[^.]/ }, handle);
      build.onResolve({ filter: /^\./, namespace: MODULE_NAMESPACE }, handle);
    },
  };
}

/** Load arguments that name the source file, even for a namespaced module. */
function withSourcePath(args: esbuild.OnLoadArgs): esbuild.OnLoadArgs {
  return args.namespace === MODULE_NAMESPACE
    ? { ...args, path: fromNamespacePath(args.path) }
    : args;
}

/** Resolve arguments that name the importer's source file. */
function withSourceImporter(args: esbuild.OnResolveArgs): esbuild.OnResolveArgs {
  return args.namespace === MODULE_NAMESPACE
    ? { ...args, importer: fromNamespacePath(args.importer) }
    : args;
}

/**
 * Wrap plugins so every `onLoad` result they produce is converted to CommonJS.
 * Their callbacks see source file paths, not namespaced ones.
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
              target.onLoad(filterOptions, async (namespacedArgs) => {
                const args = withSourcePath(namespacedArgs);
                const result = await callback(args);
                return result
                  ? toCommonJsLoadResult(result, args, options, target)
                  : result;
              });
          }
          if (property === 'onResolve') {
            return (
              filterOptions: esbuild.OnResolveOptions,
              callback: (
                args: esbuild.OnResolveArgs,
              ) =>
                | esbuild.OnResolveResult
                | null
                | undefined
                | Promise<esbuild.OnResolveResult | null | undefined>,
            ) =>
              target.onResolve(filterOptions, (args) =>
                callback(withSourceImporter(args)),
              );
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
 * Whether a file on disk needs conversion, cached across builds by path,
 * modification time, and size. Watch mode and test suites rebuild the same
 * dependencies over and over; unchanged files then cost a `stat`, not a read
 * and a lex.
 */
const conversionDecisions = new Map<
  string,
  { mtimeMs: number; size: number; needed: boolean }
>();

async function fileNeedsConversion(
  path: string,
  loader: esbuild.Loader,
): Promise<boolean> {
  if (loader !== 'js') return true;
  const { mtimeMs, size } = await stat(path);
  const cached = conversionDecisions.get(path);
  if (cached?.mtimeMs === mtimeMs && cached.size === size) {
    return cached.needed;
  }
  await lexerReady;
  const needed = needsConversion(loader, path, await readFile(path, 'utf8'));
  conversionDecisions.set(path, { mtimeMs, size, needed });
  return needed;
}

/**
 * The last plugin in the list: loads and converts source modules no other
 * plugin loaded, such as ES module dependencies in `node_modules`.
 *
 * esbuild uses two of these: one for the `temporal-module` namespace and one
 * for the `file` namespace, which holds modules outside an ES module scope.
 * Bun.build decides CommonJS from syntax alone, so it uses only the `file`
 * one.
 *
 * Every plugin of a build gets the same `options` object, which keys the
 * build's conversion records.
 */
export function createCommonJsFallbackPlugin(
  options: ModuleIsolationOptions,
  namespace: typeof MODULE_NAMESPACE | 'file' = MODULE_NAMESPACE,
): esbuild.Plugin {
  const filter = namespace === 'file' ? SOURCE_FILE_PATTERN : /.*/;
  return {
    name: 'temporal-module-isolation',
    setup(build) {
      build.onLoad({ filter, namespace }, async (namespacedArgs) => {
        const args = withSourcePath(namespacedArgs);
        const loader = loaderForPath(args.path) ?? 'js';
        if (namespace === 'file' && !(await fileNeedsConversion(args.path, loader))) {
          // Plain CommonJS: let the bundler load it natively.
          return undefined;
        }
        const contents = await readFile(args.path, 'utf8');
        return toCommonJsLoadResult(
          { contents, loader, resolveDir: dirname(args.path) },
          args,
          options,
          build,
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
  return text.replace(NAMESPACED_PATH, (_, namespacedPath: string) =>
    relative(baseDirectory, fromNamespacePath(namespacedPath)),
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
 *
 * A module whose factory throws stays in the cache, so requiring it again
 * returns its partial exports. That is what the official Webpack bundle does
 * (Webpack's `output.strictModuleExceptionHandling` defaults to `false`), and
 * what esbuild did before 0.28.1. esbuild 0.28.1 and later run the factory again
 * instead; this helper replaces theirs, so bundles behave the same whichever
 * esbuild version built them.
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

/**
 * esbuild: an arrow returning `function __require() { … }`, with an indented
 * body and the closing `};` on a line of its own. Before 0.28.1 the body is one
 * `return` line; since then it's wrapped in a `try`/`catch` that resets the
 * record when the module throws.
 */
const ESBUILD_COMMONJS_HELPER =
  /var __commonJS = \(cb, mod\) => function __require\(\) \{\n(?:[ \t][^\n]*\n)+\};/g;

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
        write(
          "Could not find the bundler's __commonJS helper to route modules through the Worker module cache.",
          'The esbuild or Bun output format may have changed.',
        )
          .toString()
          .trimEnd(),
      );
    }
    return code;
  }

  if (matches.length > 1) {
    throw new Error(
      write(
        `Expected one __commonJS helper in the bundle, found ${matches.length}.`,
        'The esbuild or Bun output format may have changed.',
      )
        .toString()
        .trimEnd(),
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

/**
 * A converted module's original source. Build errors use its source map to
 * point at the original file instead of the converted CommonJS, and the
 * namespace plugin uses its static imports to resolve them as imports.
 */
interface ConversionRecord {
  source: string;
  loader: esbuild.Loader;
  /** The source map from the converted module back to `source`. */
  map: string | undefined;
  trace?: TraceMap;
  staticImports?: Promise<ReadonlySet<string>>;
}

const conversionsByBuild = new WeakMap<
  ModuleIsolationOptions,
  Map<string, ConversionRecord>
>();

function recordConversion(
  options: ModuleIsolationOptions,
  path: string,
  convertedCode: string,
  source: string,
  loader: esbuild.Loader,
): void {
  const encodedMap = convertedCode.match(INLINE_SOURCE_MAP)?.[2];
  let conversions = conversionsByBuild.get(options);
  if (!conversions) {
    conversions = new Map();
    conversionsByBuild.set(options, conversions);
  }
  conversions.set(path, {
    source,
    loader,
    map: encodedMap ? Buffer.from(encodedMap, 'base64').toString('utf8') : undefined,
  });
}

/** A location in a build message: esbuild's lines are 1-based, columns 0-based. */
export interface MessageLocation {
  file: string;
  line: number;
  column: number;
  lineText?: string | undefined;
}

/**
 * Map a build message location from converted code back to the original
 * source, and rewrite its file without the internal namespace, relative to
 * `baseDirectory`. Locations outside converted modules only get the path fix.
 */
export function remapLocation(
  options: ModuleIsolationOptions,
  location: MessageLocation,
  baseDirectory: string,
): MessageLocation {
  const withoutNamespace = location.file.startsWith(`${MODULE_NAMESPACE}:`)
    ? fromNamespacePath(location.file.slice(MODULE_NAMESPACE.length + 1))
    : location.file;
  const absolutePath = isAbsolute(withoutNamespace)
    ? withoutNamespace
    : resolve(baseDirectory, withoutNamespace);
  const file = relative(baseDirectory, absolutePath);

  const record = conversionsByBuild.get(options)?.get(absolutePath);
  if (!record?.map) {
    return { ...location, file };
  }

  record.trace ??= new TraceMap(record.map as never);
  const original = originalPositionFor(record.trace, {
    line: location.line,
    column: location.column,
  });
  if (original.line === null) {
    return { ...location, file };
  }
  return {
    file,
    line: original.line,
    column: original.column,
    lineText: record.source.split('\n')[original.line - 1],
  };
}

/** The plugin that relays resolution errors; its name would only mislead. */
const RELAYING_PLUGIN = 'temporal-module-namespace';

/**
 * Remap esbuild build messages in place, so errors thrown from a build or a
 * rebuild point at original sources.
 */
export function remapBuildMessages(
  messages: esbuild.Message[],
  options: ModuleIsolationOptions,
  baseDirectory: string,
): void {
  for (const message of messages) {
    if (message.pluginName === RELAYING_PLUGIN) {
      message.pluginName = '';
    }
    if (!message.location) continue;
    const remapped = remapLocation(options, message.location, baseDirectory);
    message.location.file = remapped.file;
    message.location.namespace = 'file';
    message.location.line = remapped.line;
    message.location.column = remapped.column;
    message.location.lineText = remapped.lineText ?? message.location.lineText;
  }
}

/**
 * Describe esbuild errors the way esbuild's own message does
 * (`file:line:column: ERROR: text`), one per list item.
 */
export function describeBuildMessages(messages: esbuild.Message[]): string {
  const lines = messages.map((message) => {
    const plugin = message.pluginName ? `[plugin: ${message.pluginName}] ` : '';
    const where = message.location
      ? `${message.location.file}:${message.location.line}:${message.location.column}: `
      : '';
    return `${where}ERROR: ${plugin}${message.text}`;
  });
  return write(
    `Build failed with ${messages.length} error${messages.length === 1 ? '' : 's'}:`,
  )
    .list(...lines)
    .toString()
    .trimEnd();
}
