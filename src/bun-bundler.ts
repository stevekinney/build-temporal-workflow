/**
 * Bun.build backend for Temporal workflow bundling.
 *
 * Uses Bun's native bundler instead of esbuild for faster builds
 * when running under the Bun runtime.
 */

import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import * as esbuild from 'esbuild';

import { createCrossRuntimePlugin, resolveCrossRuntimeConfig } from './cross-runtime';
import { generateEntrypoint, hashEntrypoint } from './entrypoint';
import { WorkflowBundleError } from './errors';
import { createTemporalPlugin } from './esbuild-plugin';
import {
  createCommonJsFallbackPlugin,
  describeBuildMessages,
  MODULE_NAMESPACE,
  type ModuleIsolationOptions,
  remapBuildMessages,
  restoreBundlePaths,
  restoreModulePaths,
  wrapPluginsForModuleIsolation,
} from './module-isolation';
import { loadDeterminismPolicy } from './policy';
import { shimEsbuildOutput, shimSourceMap, validateShimmedOutput } from './shim';
import {
  composeConvertedSourceMaps,
  type ComposeSourceMapOptions,
} from './source-map-composition';
import { createTsconfigPathsPlugin } from './tsconfig-paths';
import type { BundleMetadata, InputFlavor, Logger, WorkflowBundle } from './types';
import {
  getBundlerVersion,
  getTemporalSdkVersion,
  getTemporalWorkerVersion,
} from './validate';

/**
 * Check if the Bun.build API is available.
 */
export function isBunBuildAvailable(): boolean {
  return typeof globalThis.Bun?.build === 'function';
}

/**
 * Resolve which bundler backend to use.
 */
export function resolveBundlerBackend(
  preference?: 'esbuild' | 'bun' | 'auto',
  logger?: Logger,
): 'esbuild' | 'bun' {
  const pref = preference ?? 'auto';
  if (pref === 'bun') {
    if (!isBunBuildAvailable()) {
      logger?.warn(
        'bundler: "bun" was requested but Bun.build is not available in this runtime. Falling back to esbuild.',
      );
      return 'esbuild';
    }
    return 'bun';
  }
  if (pref === 'esbuild') {
    return 'esbuild';
  }
  // auto: default to esbuild for maximum plugin compatibility
  return 'esbuild';
}

/**
 * Bundle workflow code using Bun.build.
 */
export async function bunBuildBundle(options: {
  workflowsPath: string;
  workflowInterceptorModules: string[];
  payloadConverterPath: string | undefined;
  failureConverterPath: string | undefined;
  ignoreModules: string[];
  mode: 'development' | 'production';
  sourceMap: 'inline' | 'external' | 'none';
  report: boolean;
  inputFlavor: InputFlavor | undefined;
  denoConfigPath: string | undefined;
  importMapPath: string | undefined;
  tsconfigPath: string | undefined;
  logger: Logger;
  buildOptions?: Partial<esbuild.BuildOptions>;
}): Promise<WorkflowBundle> {
  const startTime = Date.now();

  // Validate workflowsPath exists
  if (!existsSync(options.workflowsPath)) {
    throw new WorkflowBundleError('ENTRYPOINT_NOT_FOUND', {
      details: `Path does not exist: ${options.workflowsPath}`,
    });
  }

  // Generate synthetic entrypoint
  const entrypointOptions = {
    workflowsPath: options.workflowsPath,
    workflowInterceptorModules: options.workflowInterceptorModules,
    payloadConverterPath: options.payloadConverterPath,
    failureConverterPath: options.failureConverterPath,
  };
  const entrypointCode = generateEntrypoint(entrypointOptions);
  const entryHash = hashEntrypoint(entrypointOptions);

  options.logger.debug('Starting Bun.build bundle', { mode: options.mode });

  // Load determinism policy
  const policy = loadDeterminismPolicy();

  // Create the Temporal plugin
  const { plugin: temporalPlugin, state: pluginState } = createTemporalPlugin({
    ignoreModules: options.ignoreModules,
    payloadConverterPath: options.payloadConverterPath,
    failureConverterPath: options.failureConverterPath,
    policy,
  });

  // Create the cross-runtime plugin
  const crossRuntimeConfig = resolveCrossRuntimeConfig(
    options.workflowsPath,
    options.inputFlavor,
    options.denoConfigPath,
    options.importMapPath,
  );
  const crossRuntimePlugin = createCrossRuntimePlugin(
    crossRuntimeConfig,
    options.workflowsPath,
  );

  // Bun.build has no stdin, so the entrypoint is a virtual module served by a
  // plugin. Its path sits next to workflowsPath so relative imports resolve.
  // Nothing is written to disk, so parallel builds can't delete each other's
  // entrypoint, and the name stays deterministic.
  const resolveDir = statSync(options.workflowsPath).isDirectory()
    ? options.workflowsPath
    : dirname(options.workflowsPath);
  const entrypointPath = join(resolveDir, `__temporal_entrypoint_${entryHash}__.js`);
  const tempOutdir = createBuildOutputDirectory();
  // Shared by the plugins and the error report, which maps error locations
  // in converted modules back to their original sources.
  const isolationOptions: ModuleIsolationOptions = {
    esbuild,
    tsconfig: options.tsconfigPath,
  };

  try {
    // Map source map option
    const sourcemap =
      options.sourceMap === 'none'
        ? ('none' as const)
        : options.sourceMap === 'external'
          ? ('external' as const)
          : ('inline' as const);

    // Run Bun.build
    const result = await Bun.build({
      entrypoints: [entrypointPath],
      outdir: tempOutdir,
      format: 'cjs',
      target: 'browser',
      minify: false,
      splitting: false,
      sourcemap,
      naming: 'workflow-bundle.[ext]',
      // Bun.build supports esbuild-compatible plugin hooks (onResolve/onLoad)
      // Cast is needed because Bun's PluginBuilder type is a subset of esbuild's PluginBuild
      plugins: createBunPlugins(
        [
          createVirtualEntrypointPlugin(entrypointPath, entrypointCode, resolveDir),
          crossRuntimePlugin,
          ...(options.tsconfigPath
            ? [createTsconfigPathsPlugin({ tsconfigPath: options.tsconfigPath })]
            : []),
          temporalPlugin,
          ...(options.buildOptions?.plugins ?? []),
        ],
        isolationOptions,
      ),
    });

    // Check for build errors
    if (!result.success) {
      const errors = result.logs
        .filter((log: { level: string }) => log.level === 'error')
        .map((log: { message: string }) => log.message)
        .join('\n');
      throw new WorkflowBundleError('BUILD_FAILED', {
        details: errors || 'Bun.build failed with unknown error',
      });
    }

    // Post-build validation: check for dynamic imports
    if (pluginState.dynamicImports.length > 0) {
      const details = pluginState.dynamicImports
        .map((di) => `  - ${di.file}:${di.line}:${di.column}`)
        .join('\n');

      throw new WorkflowBundleError('DYNAMIC_IMPORT', {
        details: `Found ${pluginState.dynamicImports.length} dynamic import(s):\n${details}`,
        hint:
          'Dynamic imports (import()) are not allowed in workflow code because ' +
          'the module resolved at runtime may differ between original execution and replay. ' +
          'Replace with static imports or move dynamic logic to Activities.',
      });
    }

    // Post-build validation: check for forbidden modules
    if (pluginState.foundProblematicModules.size > 0) {
      const modules = Array.from(pluginState.foundProblematicModules.keys());
      const details = Array.from(pluginState.foundProblematicModules.entries())
        .map(([mod, importer]) => `  - '${mod}' (imported from ${importer})`)
        .join('\n');

      throw new WorkflowBundleError('FORBIDDEN_MODULES', {
        modules,
        details,
        // No dependency chain analysis for Bun backend (no metafile equivalent)
      });
    }

    // Read the output
    const bundleOutputPath = join(tempOutdir, 'workflow-bundle.js');
    const mapOutputPath = join(tempOutdir, 'workflow-bundle.js.map');

    if (!existsSync(bundleOutputPath)) {
      // Try reading from result.outputs
      if (result.outputs.length === 0) {
        throw new WorkflowBundleError('BUILD_FAILED', {
          details: 'Bun.build produced no output files',
        });
      }
      // Use the first output
      const output = result.outputs[0]!;
      const code = await output.text();
      return processOutput(code, undefined, entryHash, options, startTime);
    }

    // Bun.build ignores the inline source maps of converted modules, so compose
    // them into the bundle map here. Sources come out relative to the working
    // directory, as they do with esbuild.
    const compositionOptions = {
      bundleSourcesDirectory: tempOutdir,
      innerSourcesDirectory: process.cwd(),
      outputDirectory: process.cwd(),
    };
    const bundleCode = composeInlineSourceMap(
      await Bun.file(bundleOutputPath).text(),
      compositionOptions,
    );
    let sourceMapText: string | undefined;
    if (options.sourceMap === 'external' && existsSync(mapOutputPath)) {
      sourceMapText = composeConvertedSourceMaps(
        await Bun.file(mapOutputPath).text(),
        compositionOptions,
      );
    }

    // Collect warnings
    const warnings: string[] = [];
    for (const log of result.logs) {
      if (log.level === 'warning') {
        warnings.push(log.message);
        options.logger.warn('Build warning', { text: log.message });
      }
    }

    return processOutput(
      bundleCode,
      sourceMapText,
      entryHash,
      options,
      startTime,
      warnings,
    );
  } catch (error) {
    if (error instanceof WorkflowBundleError) {
      throw error;
    }
    throw new WorkflowBundleError('BUILD_FAILED', {
      details: describeBuildError(error, isolationOptions),
    });
  } finally {
    // Clean up temp files
    try {
      const fs = await import('node:fs/promises');
      await fs.rm(tempOutdir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Process build output into a WorkflowBundle.
 */
function processOutput(
  code: string,
  sourceMapText: string | undefined,
  entryHash: string,
  options: {
    mode: 'development' | 'production';
    report: boolean;
    ignoreModules: string[];
    logger: Logger;
  },
  startTime: number,
  warnings: string[] = [],
): WorkflowBundle {
  // Apply shim
  const shimOptions = { sdkVersion: getTemporalWorkerVersion() };
  const shimmedCode = shimEsbuildOutput(
    restoreBundlePaths(code, process.cwd()),
    shimOptions,
  );

  // Validate shimmed output
  const shimValidation = validateShimmedOutput(shimmedCode);
  if (!shimValidation.valid) {
    throw new WorkflowBundleError('BUILD_FAILED', {
      details: `Shim validation failed: ${shimValidation.error}`,
    });
  }

  const buildTime = Date.now() - startTime;
  const sizeKB = (shimmedCode.length / 1024).toFixed(1);
  options.logger.info('Workflow bundle created (Bun.build)', {
    size: `${sizeKB}KB`,
    time: `${buildTime}ms`,
  });

  // Build metadata
  const metadata: BundleMetadata | undefined = options.report
    ? {
        createdAt: new Date().toISOString(),
        mode: options.mode,
        entryHash,
        bundlerVersion: getBundlerVersion(),
        temporalSdkVersion: getTemporalSdkVersion() ?? 'unknown',
        externals: options.ignoreModules.length > 0 ? options.ignoreModules : undefined,
        warnings: warnings.length > 0 ? warnings : undefined,
      }
    : undefined;

  return {
    code: shimmedCode,
    sourceMap: sourceMapText
      ? shimSourceMap(restoreModulePaths(sourceMapText, process.cwd()), shimOptions)
      : undefined,
    metadata,
  };
}

/**
 * Create a fresh temporary output directory for one Bun.build run.
 *
 * Each build needs its own directory. Builds used to share
 * `temporal-bun-out-<Date.now()>`, so parallel builds started in the same
 * millisecond wrote to one directory and the first to finish deleted the
 * other's output.
 */
export function createBuildOutputDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'temporal-bun-out-'));
}

/**
 * Wrap the bundle's plugins for per-workflow module isolation under Bun.build.
 *
 * Every plugin's `onLoad` output is converted to CommonJS, and a final plugin
 * converts source files nobody else loaded. Bun.build accepts esbuild-style
 * plugins; the cast is needed because Bun's PluginBuilder type is a subset of
 * esbuild's PluginBuild.
 */
function createBunPlugins(
  plugins: esbuild.Plugin[],
  isolationOptions: ModuleIsolationOptions,
): import('bun').BunPlugin[] {
  return [
    ...wrapPluginsForModuleIsolation(plugins, isolationOptions),
    createCommonJsFallbackPlugin({ ...isolationOptions, namespace: 'file' }),
  ].map((plugin) => plugin as unknown as import('bun').BunPlugin);
}

const TRAILING_INLINE_SOURCE_MAP =
  /(\/\/# sourceMappingURL=data:application\/json[^,]*;base64,)([A-Za-z0-9+/=]+)(\s*)$/;

/**
 * Compose the trailing inline source map of a Bun.build bundle with the maps of
 * its converted modules.
 */
function composeInlineSourceMap(code: string, options: ComposeSourceMapOptions): string {
  const match = code.match(TRAILING_INLINE_SOURCE_MAP);
  if (!match?.[1] || !match[2] || match.index === undefined) {
    return code;
  }
  const json = Buffer.from(match[2], 'base64').toString('utf8');
  const composed = composeConvertedSourceMaps(json, options);
  return `${code.slice(0, match.index)}${match[1]}${Buffer.from(composed, 'utf8').toString('base64')}${match[3] ?? ''}`;
}

/**
 * Describe a Bun.build failure. Bun throws an AggregateError whose message is
 * only "Bundle failed"; the useful messages are in its `errors`. Their
 * locations point into converted modules, so they're mapped back to the
 * original sources and reported the way the esbuild backend reports them.
 */
function describeBuildError(
  error: unknown,
  isolationOptions: ModuleIsolationOptions,
): string {
  if (!(error instanceof AggregateError) || error.errors.length === 0) {
    return error instanceof Error ? error.message : String(error);
  }

  const messages = (error.errors as unknown[]).map((inner): esbuild.Message => {
    const position = (
      inner as {
        position?: {
          file?: string;
          line?: number;
          column?: number;
          lineText?: string;
        } | null;
      }
    ).position;
    return {
      id: '',
      pluginName: '',
      text: inner instanceof Error ? inner.message : String(inner),
      location: position?.file
        ? {
            file: position.file,
            namespace: 'file',
            line: position.line ?? 0,
            column: position.column ?? 0,
            length: 0,
            lineText: position.lineText ?? '',
            suggestion: '',
          }
        : null,
      notes: [],
      detail: undefined,
    };
  });
  remapBuildMessages(messages, isolationOptions, process.cwd());
  return describeBuildMessages(messages);
}

/**
 * Serve the synthetic entrypoint as a virtual module, so no file is written
 * next to the user's workflows.
 */
function createVirtualEntrypointPlugin(
  entrypointPath: string,
  entrypointCode: string,
  resolveDir: string,
): esbuild.Plugin {
  return {
    name: 'temporal-virtual-entrypoint',
    setup(build) {
      build.onResolve({ filter: /__temporal_entrypoint_[0-9a-f]+__\.js$/ }, (args) =>
        args.path === entrypointPath
          ? { path: entrypointPath, namespace: MODULE_NAMESPACE }
          : undefined,
      );
      build.onLoad({ filter: /.*/, namespace: MODULE_NAMESPACE }, (args) =>
        args.path === entrypointPath
          ? { contents: entrypointCode, loader: 'js', resolveDir }
          : undefined,
      );
    },
  };
}
