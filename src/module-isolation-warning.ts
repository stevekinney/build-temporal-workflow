/**
 * Warning about module-level state in esbuild and Bun.build workflow bundles.
 *
 * The official Webpack bundle re-runs each workflow module per workflow
 * execution when the Worker reuses its V8 context (`reuseV8Context`, which is
 * on by default). esbuild and Bun.build hoist every module into one scope, so
 * module bodies run once and their top-level state is shared by every workflow
 * execution on that Worker. Until the bundle emits per-module factories,
 * Workers that load it must set `reuseV8Context: false`.
 */

export const MODULE_ISOLATION_WARNING_CODE = 'BUILD_TEMPORAL_WORKFLOW_MODULE_ISOLATION';

export const MODULE_ISOLATION_WARNING_MESSAGE =
  'Workflow bundles from build-temporal-workflow do not isolate module-level state between ' +
  'workflow executions when the Worker reuses its V8 context, which is the default. ' +
  'Create every Worker that loads this bundle with `reuseV8Context: false`. ' +
  'See "Module isolation" in the build-temporal-workflow README.';

let warned = false;

/**
 * Emit the module isolation warning once per process.
 *
 * Silence it with `node --disable-warning=BUILD_TEMPORAL_WORKFLOW_MODULE_ISOLATION`.
 */
export function warnAboutModuleIsolation(): void {
  if (warned) {
    return;
  }
  warned = true;
  process.emitWarning(MODULE_ISOLATION_WARNING_MESSAGE, {
    type: 'BuildTemporalWorkflowWarning',
    code: MODULE_ISOLATION_WARNING_CODE,
  });
}

/**
 * Reset the once-per-process guard. For tests only.
 */
export function resetModuleIsolationWarningForTesting(): void {
  warned = false;
}
