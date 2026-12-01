/**
 * Tests for the esbuild output shim.
 */

import { getWorkflowBundleSdkVersion } from '@temporalio/worker/lib/workflow/bundle-metadata';
import { describe, expect, it } from 'bun:test';

import {
  getShimLineOffset,
  makeWorkflowBundleVersionAnnotation,
  shimEsbuildOutput,
  shimSourceMap,
  validateShimmedOutput,
} from './shim';

function parseInlineSourceMapLikeTemporal(code: string): unknown {
  const marker = 'base64,';
  const markerIndex = code.indexOf(marker);
  if (markerIndex === -1) {
    throw new Error('Missing inline source map');
  }

  const encoded = code.slice(markerIndex + marker.length).trim();
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  return JSON.parse(decoded);
}

describe('shim', () => {
  describe('shimEsbuildOutput', () => {
    it('wraps esbuild output with IIFE', () => {
      const code = 'var x = 1; module.exports = { x };';
      const shimmed = shimEsbuildOutput(code);

      expect(shimmed).toContain('(function()');
      expect(shimmed).toContain('})();');
    });

    it('initializes shared module cache', () => {
      const code = 'module.exports = {};';
      const shimmed = shimEsbuildOutput(code);

      expect(shimmed).toContain('globalThis.__webpack_module_cache__');
      expect(shimmed).toContain(
        'globalThis.__webpack_module_cache__ = globalThis.__webpack_module_cache__ || {}',
      );
    });

    it('exposes exports as __TEMPORAL__', () => {
      const code = 'module.exports = { test: true };';
      const shimmed = shimEsbuildOutput(code);

      expect(shimmed).toContain('globalThis.__TEMPORAL__ = module.exports');
    });

    it('preserves original code', () => {
      const code =
        'const api = require("@temporalio/workflow"); module.exports = { api };';
      const shimmed = shimEsbuildOutput(code);

      expect(shimmed).toContain('@temporalio/workflow');
    });

    it('keeps inline source map directive as final non-whitespace content', () => {
      const mapBase64 = 'eyJ2ZXJzaW9uIjozfQ';
      const code = `module.exports = { test: true };
//# sourceMappingURL=data:application/json;base64,${mapBase64}
`;

      const shimmed = shimEsbuildOutput(code);
      const lastLine = shimmed.trimEnd().split('\n').at(-1) ?? '';

      expect(lastLine).toStartWith('//# sourceMappingURL=data:application/json;base64,');
      expect(() => parseInlineSourceMapLikeTemporal(shimmed)).not.toThrow();
      expect(parseInlineSourceMapLikeTemporal(shimmed)).toEqual({
        version: 3,
        file: 'workflow-bundle.js',
      });
    });

    it('names the bundle file in source maps that lack one', () => {
      // The Worker resolves `sourceMap.file` when a bundle is passed as `{ code }`.
      const map = Buffer.from(JSON.stringify({ version: 3, mappings: '' })).toString(
        'base64',
      );
      const shimmed = shimEsbuildOutput(
        `module.exports = {};\n//# sourceMappingURL=data:application/json;base64,${map}\n`,
      );

      expect(parseInlineSourceMapLikeTemporal(shimmed)).toMatchObject({
        file: 'workflow-bundle.js',
      });
    });

    it('writes the SDK version annotation on line one in the format the Worker parses', () => {
      const shimmed = shimEsbuildOutput('module.exports = {};', { sdkVersion: '1.27.0' });

      expect(shimmed.split('\n')[0]).toBe(makeWorkflowBundleVersionAnnotation('1.27.0'));
      expect(getWorkflowBundleSdkVersion(shimmed)).toBe('1.27.0');
    });

    it('omits the SDK version annotation when no version is given', () => {
      const shimmed = shimEsbuildOutput('module.exports = {};');

      expect(shimmed.startsWith('(function()')).toBe(true);
    });

    it('shifts inline source map mappings by the lines the shim adds', () => {
      const map = { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' };
      const encoded = Buffer.from(JSON.stringify(map)).toString('base64');
      const code = `module.exports = {};\n//# sourceMappingURL=data:application/json;base64,${encoded}\n`;
      const options = { sdkVersion: '1.27.0' };

      const shimmed = shimEsbuildOutput(code, options);
      const parsed = parseInlineSourceMapLikeTemporal(shimmed) as { mappings: string };
      const offset = getShimLineOffset(options);

      expect(parsed.mappings).toBe(`${';'.repeat(offset)}AAAA`);
      // The first line of esbuild output lands exactly `offset` lines down.
      expect(shimmed.split('\n')[offset]).toBe('module.exports = {};');
    });

    it('shifts external source maps by the same number of lines', () => {
      const map = JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        names: [],
        mappings: 'AAAA',
      });
      const options = { sdkVersion: '1.27.0' };

      const shifted = JSON.parse(shimSourceMap(map, options)) as { mappings: string };

      expect(shifted.mappings).toBe(`${';'.repeat(getShimLineOffset(options))}AAAA`);
    });

    it('demonstrates Temporal-style parse failure when code trails inline source map', () => {
      const broken = `module.exports = {};
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ
globalThis.__TEMPORAL__ = module.exports;`;

      expect(() => parseInlineSourceMapLikeTemporal(broken)).toThrow();
    });
  });

  describe('validateShimmedOutput', () => {
    it('returns valid for correct output', () => {
      const code = `
        globalThis.__webpack_module_cache__ = {};
        globalThis.__TEMPORAL__ = { api: {} };
      `;
      const result = validateShimmedOutput(code);
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('returns invalid if missing __webpack_module_cache__', () => {
      const code = 'globalThis.__TEMPORAL__ = {};';
      const result = validateShimmedOutput(code);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('__webpack_module_cache__');
    });

    it('returns invalid if missing __TEMPORAL__', () => {
      const code = 'globalThis.__webpack_module_cache__ = {};';
      const result = validateShimmedOutput(code);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('__TEMPORAL__');
    });
  });
});
