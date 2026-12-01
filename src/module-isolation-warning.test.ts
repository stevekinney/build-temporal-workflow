/**
 * Tests for the module isolation warning.
 */

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { bundleWorkflowCode } from './bundler';
import {
  MODULE_ISOLATION_WARNING_CODE,
  resetModuleIsolationWarningForTesting,
} from './module-isolation-warning';

const fixture = join(import.meta.dir, '../test/fixtures/basic-workflow/workflows.ts');

describe('module isolation warning', () => {
  let emitWarning: ReturnType<typeof spyOn<typeof process, 'emitWarning'>>;

  beforeEach(() => {
    resetModuleIsolationWarningForTesting();
    emitWarning = spyOn(process, 'emitWarning').mockImplementation(() => {});
  });

  afterEach(() => {
    emitWarning.mockRestore();
  });

  it('warns once per process, with a code that can be disabled, across bundler backends', async () => {
    await bundleWorkflowCode({ workflowsPath: fixture, bundler: 'esbuild' });
    await bundleWorkflowCode({ workflowsPath: fixture, bundler: 'bun' });

    const calls = emitWarning.mock.calls.filter(
      ([, options]) =>
        typeof options === 'object' && options?.code === MODULE_ISOLATION_WARNING_CODE,
    );
    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.[0])).toContain('reuseV8Context: false');
  });
});
