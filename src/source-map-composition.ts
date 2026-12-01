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

import {
  type EncodedSourceMap,
  GenMapping,
  maybeAddMapping,
  setSourceContent,
  toEncodedMap,
} from '@jridgewell/gen-mapping';
import { eachMapping, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';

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
  const match = content?.match(INLINE_SOURCE_MAP);
  if (!match?.[1]) {
    return undefined;
  }
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as RawSourceMap;
}

/**
 * Compose a bundle source map with the inline maps embedded in its
 * `sourcesContent` by module conversion.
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

  const innerMaps = new Map<number, { trace: TraceMap; raw: RawSourceMap }>();
  bundleMap.sources.forEach((_, index) => {
    const raw = readInlineSourceMap(bundleMap.sourcesContent?.[index]);
    if (raw) {
      innerMaps.set(index, { trace: new TraceMap(raw as never), raw });
    }
  });

  if (innerMaps.size === 0) {
    const sources = bundleMap.sources.map((source) =>
      source === null ? null : rebase(source, options.bundleSourcesDirectory),
    );
    return JSON.stringify({ ...bundleMap, sources });
  }

  const generator = new GenMapping({ file: bundleMap.file ?? null });
  const outer = new TraceMap(bundleMap as never);
  // trace-mapping reports each mapping's source in resolved form.
  const sourceIndexByResolvedName = new Map<string, number>(
    outer.resolvedSources.map((source, index) => [source, index]),
  );

  const add = (
    generated: { line: number; column: number },
    source: string,
    original: { line: number; column: number },
    name: string | null,
  ): void => {
    if (name) {
      maybeAddMapping(generator, { generated, source, original, name });
    } else {
      maybeAddMapping(generator, { generated, source, original });
    }
  };

  eachMapping(outer, (mapping) => {
    if (mapping.source === null || mapping.originalLine === null) {
      return;
    }
    const index = sourceIndexByResolvedName.get(mapping.source) ?? -1;
    const rawSource = bundleMap.sources[index] ?? mapping.source;
    const inner = innerMaps.get(index);
    const generated = { line: mapping.generatedLine, column: mapping.generatedColumn };

    if (!inner) {
      add(
        generated,
        rebase(rawSource, options.bundleSourcesDirectory),
        { line: mapping.originalLine, column: mapping.originalColumn },
        mapping.name,
      );
      return;
    }

    const original = originalPositionFor(inner.trace, {
      line: mapping.originalLine,
      column: mapping.originalColumn,
    });
    if (original.source === null || original.line === null) {
      return;
    }
    add(
      generated,
      rebase(inner.raw.sources[0] ?? original.source, options.innerSourcesDirectory),
      { line: original.line, column: original.column },
      original.name,
    );
  });

  // Carry over source contents: original sources from inner maps, the rest as-is.
  bundleMap.sources.forEach((source, index) => {
    if (source === null) {
      return;
    }
    const inner = innerMaps.get(index);
    if (inner) {
      inner.raw.sources.forEach((innerSource, innerIndex) => {
        const content = inner.raw.sourcesContent?.[innerIndex];
        if (innerSource !== null && content != null) {
          setSourceContent(
            generator,
            rebase(innerSource, options.innerSourcesDirectory),
            content,
          );
        }
      });
      return;
    }
    const content = bundleMap.sourcesContent?.[index];
    if (content != null) {
      setSourceContent(
        generator,
        rebase(source, options.bundleSourcesDirectory),
        content,
      );
    }
  });

  const composed: EncodedSourceMap = toEncodedMap(generator);
  return JSON.stringify(composed);
}
