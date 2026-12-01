/**
 * A workflow outside any ES module scope that reaches into a `"type": "module"`
 * package by relative path.
 */
import { increment } from '../module-state/state';

export async function crossScopeWorkflow(): Promise<number> {
  return increment();
}
