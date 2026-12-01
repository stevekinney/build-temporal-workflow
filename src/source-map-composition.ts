/**
 * Source map composition for Bun.build bundles.
 *
 * Module isolation converts each ES module to CommonJS before the bundler sees
 * it, and each converted module carries an inline source map back to its
 * original source. esbuild follows those input source maps; Bun.build doesn't,
 * so its bundle map points at the converted code. This composes the two maps
 * so the bundle maps straight to the original sources.
 */

import { relative, resolve } from 'node:path';

import { decode, encode, type SourceMapSegment } from '@jridgewell/sourcemap-codec';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';

const INLINE_SOURCE_MAP =
  /\/\/# sourceMappingURL=data:application\/json[^,]*;base64,([A-Za-z0-9+/=]+)\s*$/;

/** A virtual module source: `namespace:name`, where the namespace is not a drive letter. */
const VIRTUAL_SOURCE = /^[a-z][\w-]+:/i;

interface RawSourceMap {
  version: number;
  file?: string | null;
  sources: (string | null)[];
  sourcesContent?: (string | null)[];
  names: string[];
  mappings: string;
}

export interface ComposeSourceMapOptions {
  /** The directory the bundle's `sources` are relative to (Bun.build's outdir). */
  bundleSourcesDirectory: string;
  /** The directory inner (conversion) map `sources` are relative to. */
  innerSourcesDirectory: string;
  /** The directory the composed `sources` should be relative to. */
  outputDirectory: string;
}

function readInlineSourceMap(
  content: string | null | undefined,
): RawSourceMap | undefined {
  // Cheap check first: most sources carry no inline map.
  if (!content?.includes('sourceMappingURL=data:')) {
    return undefined;
  }
  const match = content.match(INLINE_SOURCE_MAP);
  if (!match?.[1]) {
    return undefined;
  }
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as RawSourceMap;
}

/**
 * Compose a bundle source map with the inline maps embedded in its
 * `sourcesContent` by module conversion.
 *
 * Each conversion covers one file, so every inner map has exactly one source.
 * That lets composition work on the decoded segments directly: segments from
 * a converted module are mapped through its inner map, its `sources` entry and
 * contents are replaced by the original file's, and everything else passes
 * through untouched.
 *
 * @param bundleMapJson - The bundle's source map JSON
 * @returns The composed source map JSON
 */
export function composeConvertedSourceMaps(
  bundleMapJson: string,
  options: ComposeSourceMapOptions,
): string {
  const bundleMap = JSON.parse(bundleMapJson) as RawSourceMap;

  // Virtual modules (`namespace:name`, such as converter stubs) aren't paths
  // and pass through unchanged. A bundle-relative path to one looks like
  // `../../tmp/out/namespace:name`, so the namespace is found after the last `/`.
  const rebase = (source: string, fromDirectory: string): string => {
    if (VIRTUAL_SOURCE.test(source)) {
      return source;
    }
    const lastSegment = source.slice(source.lastIndexOf('/') + 1);
    if (VIRTUAL_SOURCE.test(lastSegment)) {
      return lastSegment;
    }
    return relative(options.outputDirectory, resolve(fromDirectory, source));
  };

  const sources = [...bundleMap.sources];
  const sourcesContent = [...(bundleMap.sourcesContent ?? [])];
  const names = [...bundleMap.names];
  const nameIndex = new Map(names.map((name, index) => [name, index]));
  const innerTraces = new Map<number, TraceMap>();

  sources.forEach((source, index) => {
    if (source === null) {
      return;
    }
    const inner = readInlineSourceMap(sourcesContent[index]);
    if (inner?.sources.length === 1 && inner.sources[0] != null) {
      innerTraces.set(index, new TraceMap(inner as never));
      sources[index] = rebase(inner.sources[0], options.innerSourcesDirectory);
      sourcesContent[index] = inner.sourcesContent?.[0] ?? null;
    } else {
      sources[index] = rebase(source, options.bundleSourcesDirectory);
    }
  });

  if (innerTraces.size === 0) {
    return JSON.stringify({ ...bundleMap, sources });
  }

  const decoded = decode(bundleMap.mappings);
  const composed = decoded.map((line) => {
    const kept: SourceMapSegment[] = [];
    for (const segment of line) {
      if (segment.length === 1) {
        kept.push(segment);
        continue;
      }
      const trace = innerTraces.get(segment[1]);
      if (!trace) {
        kept.push(segment);
        continue;
      }
      const original = originalPositionFor(trace, {
        line: segment[2] + 1,
        column: segment[3],
      });
      if (original.line === null) {
        // Code the conversion added (helpers) has no original position.
        continue;
      }
      if (original.name) {
        let index = nameIndex.get(original.name);
        if (index === undefined) {
          index = names.push(original.name) - 1;
          nameIndex.set(original.name, index);
        }
        kept.push([segment[0], segment[1], original.line - 1, original.column, index]);
      } else {
        kept.push([segment[0], segment[1], original.line - 1, original.column]);
      }
    }
    return kept;
  });

  return JSON.stringify({
    ...bundleMap,
    sources,
    sourcesContent,
    names,
    mappings: encode(composed),
  });
}
