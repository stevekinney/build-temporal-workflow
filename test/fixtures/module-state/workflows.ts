/**
 * Workflows whose results depend on module-level state, in a package with
 * `"type": "module"`.
 */
import { increment } from './state';

let localCount = 0;

export async function countingWorkflow(): Promise<string> {
  localCount += 1;
  return `${localCount}:${increment()}`;
}
