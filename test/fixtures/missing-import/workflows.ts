/**
 * A workflow whose import can't be resolved, on line 4.
 */
import { missing } from './does-not-exist';

export async function missingImportWorkflow(): Promise<string> {
  return missing();
}
