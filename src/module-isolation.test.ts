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

  it.each([
    ['esbuild', esbuildHelper],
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
