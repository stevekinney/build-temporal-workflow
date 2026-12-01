/**
 * esbuild output shim for Temporal workflow bundles.
 *
 * esbuild produces CJS output with its own module cache. We apply a minimal
 * transformation to:
 * 1. Annotate the bundle with the Temporal SDK version it was built against
 * 2. Redirect the module cache to globalThis.__webpack_module_cache__
 * 3. Expose the bundle exports as globalThis.__TEMPORAL__
 *
 * Every line the shim adds above the esbuild output shifts the generated code
 * down, so source maps are offset by the same number of lines.
 */

/**
 * Options for the shim.
 */
export interface ShimOptions {
  /**
   * The `@temporalio/worker` version the bundle is built for.
   *
   * Recent Workers refuse a bundle whose first line is not
   * `/* @temporalio/workflow-bundle {"sdkVersion":"…"} *\/` with their own
   * version. When omitted, no annotation is written.
   */
  sdkVersion?: string | undefined;
}

const WORKFLOW_BUNDLE_ANNOTATION_PREFIX = '/* @temporalio/workflow-bundle ';
const WORKFLOW_BUNDLE_ANNOTATION_SUFFIX = ' */';

/**
 * Build the SDK version annotation the Temporal Worker expects on line one.
 * Matches `makeWorkflowBundleVersionAnnotation` in `@temporalio/worker`.
 */
export function makeWorkflowBundleVersionAnnotation(sdkVersion: string): string {
  return `${WORKFLOW_BUNDLE_ANNOTATION_PREFIX}${JSON.stringify({ sdkVersion })}${WORKFLOW_BUNDLE_ANNOTATION_SUFFIX}`;
}

function buildShimPrefix(options: ShimOptions): string {
  const annotation = options.sdkVersion
    ? `${makeWorkflowBundleVersionAnnotation(options.sdkVersion)}\n`
    : '';

  return `${annotation}(function() {
  // Initialize shared module cache for v8 isolate reuse
  globalThis.__webpack_module_cache__ = globalThis.__webpack_module_cache__ || {};

  // Create a fake module object to capture exports
  var module = { exports: {} };
  var exports = module.exports;

  // Original esbuild output
`;
}

const SHIM_SUFFIX = `
  // Expose as __TEMPORAL__ for Worker consumption
  globalThis.__TEMPORAL__ = module.exports;
})();
`;

/**
 * Number of lines the shim inserts above the esbuild output.
 */
export function getShimLineOffset(options: ShimOptions = {}): number {
  return buildShimPrefix(options).split('\n').length - 1;
}

/**
 * Apply the shim to esbuild output.
 *
 * The shim:
 * - Writes the SDK version annotation on line one (when `sdkVersion` is set)
 * - Wraps the bundle in an IIFE
 * - Initializes the shared global module cache
 * - Exposes exports as globalThis.__TEMPORAL__
 * - Shifts an inline source map so it still points at the original code
 *
 * @param code - The raw esbuild output
 * @param options - Shim options
 * @returns The shimmed bundle code
 */
export function shimEsbuildOutput(code: string, options: ShimOptions = {}): string {
  const { bundleCode, sourceMapDirective } = extractTrailingSourceMapDirective(code);
  const prefix = buildShimPrefix(options);
  const shimmedCode = `${prefix}${bundleCode}\n${SHIM_SUFFIX}`;

  // Temporal parses inline source maps from `base64,` to EOF, so keep the
  // source map directive as the final non-whitespace content.
  if (sourceMapDirective) {
    const lineOffset = prefix.split('\n').length - 1;
    return `${shimmedCode}${offsetInlineSourceMapDirective(sourceMapDirective, lineOffset)}\n`;
  }

  return shimmedCode;
}

/**
 * Shift an external source map to match the shimmed bundle.
 *
 * @param sourceMapText - The source map JSON esbuild produced
 * @param options - The same options passed to `shimEsbuildOutput`
 * @returns The adjusted source map JSON
 */
export function shimSourceMap(sourceMapText: string, options: ShimOptions = {}): string {
  return offsetSourceMapLines(sourceMapText, getShimLineOffset(options));
}

/**
 * Prepend `lineOffset` empty generated lines to a source map's mappings.
 * In the VLQ mappings string, each `;` starts a new generated line.
 */
export function offsetSourceMapLines(sourceMapText: string, lineOffset: number): string {
  if (lineOffset <= 0) {
    return sourceMapText;
  }
  const map = JSON.parse(sourceMapText) as { mappings?: unknown };
  if (typeof map.mappings !== 'string') {
    return sourceMapText;
  }
  map.mappings = `${';'.repeat(lineOffset)}${map.mappings}`;
  return JSON.stringify(map);
}

const INLINE_SOURCE_MAP_DATA =
  /^(\/\/# sourceMappingURL=data:application\/json[^,]*;base64,)([A-Za-z0-9+/=]+)$/;

function offsetInlineSourceMapDirective(directive: string, lineOffset: number): string {
  const match = directive.match(INLINE_SOURCE_MAP_DATA);
  if (!match?.[1] || !match[2]) {
    // External reference (`sourceMappingURL=file.map`) or an unrecognized form;
    // external maps are adjusted separately with `shimSourceMap`.
    return directive;
  }
  const json = Buffer.from(match[2], 'base64').toString('utf8');
  const shifted = offsetSourceMapLines(json, lineOffset);
  if (shifted === json) {
    return directive;
  }
  return `${match[1]}${Buffer.from(shifted, 'utf8').toString('base64')}`;
}

const TRAILING_SOURCE_MAP_DIRECTIVE =
  /(?:\r?\n|^)(\/\/# sourceMappingURL=[^\r\n]+|\/\*# sourceMappingURL=[\s\S]*?\*\/)\s*$/;

function extractTrailingSourceMapDirective(code: string): {
  bundleCode: string;
  sourceMapDirective: string | undefined;
} {
  const match = code.match(TRAILING_SOURCE_MAP_DIRECTIVE);
  if (!match?.[1]) {
    return {
      bundleCode: code,
      sourceMapDirective: undefined,
    };
  }

  return {
    bundleCode: code.slice(0, match.index),
    sourceMapDirective: match[1],
  };
}

/**
 * Validate that the shimmed output has the expected structure.
 */
export function validateShimmedOutput(code: string): { valid: boolean; error?: string } {
  // Check for __webpack_module_cache__ reference
  if (!code.includes('__webpack_module_cache__')) {
    return {
      valid: false,
      error: 'Missing __webpack_module_cache__ reference',
    };
  }

  // Check for __TEMPORAL__ assignment
  if (!code.includes('__TEMPORAL__')) {
    return {
      valid: false,
      error: 'Missing __TEMPORAL__ global assignment',
    };
  }

  return { valid: true };
}
