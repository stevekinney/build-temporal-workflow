/**
 * Module-level state. Each workflow execution must get its own copy.
 */
let count = 0;

export function increment(): number {
  count += 1;
  return count;
}
