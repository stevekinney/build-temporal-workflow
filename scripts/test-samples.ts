/**
 * Test bundleWorkflowCode against temporalio/samples-typescript.
 *
 * Preparation and bundling are separate steps:
 *
 * - `bun run samples:prepare` clones the samples repository with degit and
 *   installs each sample's dependencies, recording the outcome in a marker
 *   file per sample. This is slow and network-bound, so it runs outside any
 *   test timeout.
 * - `runAllSamples()` (used by `bun run test:samples`) only bundles. It fails
 *   loudly for a sample that was never prepared.
 *
 * Run this file directly to prepare and bundle in one go.
 */

import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { bundleWorkflowCode } from '../src/bundler';

const SAMPLES_DIR = resolve(import.meta.dirname, '..', '.tmp', 'samples-typescript');

/** Written after `npm install` exits, so a killed install never looks done. */
const INSTALL_MARKER = '.build-temporal-workflow-install';

/** Parallel `npm install` runs during preparation. */
const INSTALL_CONCURRENCY = 4;

interface SampleResult {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  error?: string;
}

interface Sample {
  name: string;
  workflowsPath: string;
}

type InstallOutcome = { status: 'installed' } | { status: 'failed'; error: string };

async function cloneSamples(): Promise<void> {
  if (existsSync(SAMPLES_DIR)) {
    console.log('Samples already cloned, skipping degit.');
    return;
  }

  console.log('Cloning temporalio/samples-typescript...');
  const degitModule = await import('degit');
  const degit = degitModule.default;
  const emitter = degit('temporalio/samples-typescript', { cache: false, force: true });
  await emitter.clone(SAMPLES_DIR);
  console.log('Clone complete.');
}

async function discoverSamples(): Promise<Sample[]> {
  const entries = await readdir(SAMPLES_DIR, { withFileTypes: true });
  const samples: Sample[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const candidates = [
      join(SAMPLES_DIR, entry.name, 'src', 'workflows.ts'),
      join(SAMPLES_DIR, entry.name, 'src', 'workflows', 'index.ts'),
    ];

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        samples.push({ name: entry.name, workflowsPath: candidate });
        break;
      }
    }
  }

  return samples;
}

function markerPath(sampleName: string): string {
  return join(SAMPLES_DIR, sampleName, INSTALL_MARKER);
}

async function readInstallOutcome(
  sampleName: string,
): Promise<InstallOutcome | undefined> {
  try {
    return JSON.parse(await readFile(markerPath(sampleName), 'utf8')) as InstallOutcome;
  } catch {
    return undefined;
  }
}

async function installSample(sample: Sample): Promise<InstallOutcome> {
  const existing = await readInstallOutcome(sample.name);
  if (existing) return existing;

  const sampleDir = join(SAMPLES_DIR, sample.name);
  if (!existsSync(join(sampleDir, 'package.json'))) {
    const outcome: InstallOutcome = { status: 'failed', error: 'no package.json' };
    await writeFile(markerPath(sample.name), JSON.stringify(outcome));
    return outcome;
  }

  // Start clean: a node_modules left by an interrupted install is incomplete.
  await rm(join(sampleDir, 'node_modules'), { recursive: true, force: true });

  const proc = Bun.spawn(['npm', 'install', '--ignore-scripts'], {
    cwd: sampleDir,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  const outcome: InstallOutcome =
    exitCode === 0
      ? { status: 'installed' }
      : {
          status: 'failed',
          error: `npm install exited ${exitCode}: ${stderr.slice(0, 200)}`,
        };
  await writeFile(markerPath(sample.name), JSON.stringify(outcome));
  return outcome;
}

/**
 * Clone the samples repository and install every sample's dependencies.
 */
export async function prepareSamples(): Promise<void> {
  await cloneSamples();
  const samples = await discoverSamples();
  console.log(`Installing dependencies for ${samples.length} samples...`);

  const queue = [...samples];
  const worker = async (): Promise<void> => {
    for (let sample = queue.shift(); sample; sample = queue.shift()) {
      const outcome = await installSample(sample);
      console.log(`  ${sample.name} ... ${outcome.status}`);
    }
  };
  await Promise.all(Array.from({ length: INSTALL_CONCURRENCY }, worker));
}

async function bundleSample(
  sample: Sample,
  bundler: 'esbuild' | 'bun',
): Promise<SampleResult> {
  const outcome = await readInstallOutcome(sample.name);
  if (!outcome) {
    return {
      name: sample.name,
      status: 'fail',
      error: 'not prepared; run `bun run samples:prepare` first',
    };
  }
  if (outcome.status === 'failed') {
    return { name: sample.name, status: 'skip', error: outcome.error };
  }

  try {
    const bundle = await bundleWorkflowCode({
      workflowsPath: sample.workflowsPath,
      bundler,
    });

    if (!bundle.code.includes('__TEMPORAL__')) {
      return {
        name: sample.name,
        status: 'fail',
        error: 'Bundle output missing __TEMPORAL__ marker',
      };
    }

    return { name: sample.name, status: 'pass' };
  } catch (error) {
    return {
      name: sample.name,
      status: 'fail',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Bundle every prepared sample. Run `prepareSamples()` first.
 */
export async function runAllSamples(
  bundler: 'esbuild' | 'bun' = 'esbuild',
): Promise<SampleResult[]> {
  if (!existsSync(SAMPLES_DIR)) {
    throw new Error('Samples are not prepared. Run `bun run samples:prepare` first.');
  }

  const samples = await discoverSamples();
  console.log(
    `Discovered ${samples.length} samples with workflow files (bundler: ${bundler}).\n`,
  );

  const results: SampleResult[] = [];

  for (const sample of samples) {
    process.stdout.write(`  ${sample.name} ... `);
    const result = await bundleSample(sample, bundler);
    const detail = result.error ? ` (${result.error.slice(0, 80)})` : '';
    console.log(result.status + detail);
    results.push(result);
  }

  return results;
}

function printSummary(results: SampleResult[]): void {
  const pass = results.filter((r) => r.status === 'pass').length;
  const fail = results.filter((r) => r.status === 'fail').length;
  const skip = results.filter((r) => r.status === 'skip').length;

  console.log('\n--- Summary ---');
  console.log(`  Pass: ${pass}`);
  console.log(`  Fail: ${fail}`);
  console.log(`  Skip: ${skip}`);
  console.log(`  Total: ${results.length}`);

  if (fail > 0) {
    console.log('\nUnexpected failures:');
    for (const r of results.filter((r) => r.status === 'fail')) {
      console.log(`  - ${r.name}: ${r.error}`);
    }
  }
}

// Run standalone: `bun scripts/test-samples.ts prepare` only prepares;
// with no argument, it prepares and then bundles with esbuild.
if (import.meta.main) {
  await prepareSamples();
  if (process.argv[2] !== 'prepare') {
    const results = await runAllSamples();
    printSummary(results);
    const failures = results.filter((r) => r.status === 'fail');
    process.exit(failures.length > 0 ? 1 : 0);
  }
}
