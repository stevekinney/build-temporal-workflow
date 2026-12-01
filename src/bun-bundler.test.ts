/**
 * Tests for the Bun.build backend.
 */

import { existsSync, rmSync } from 'node:fs';

import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { createBuildOutputDirectory } from './bun-bundler';

describe('createBuildOutputDirectory', () => {
  const created: string[] = [];

  afterEach(() => {
    for (const directory of created.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('creates a distinct directory for builds that start in the same millisecond', () => {
    const now = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const first = createBuildOutputDirectory();
      const second = createBuildOutputDirectory();
      created.push(first, second);

      expect(first).not.toBe(second);
      expect(existsSync(first)).toBe(true);
      expect(existsSync(second)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });
});
