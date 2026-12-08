import type { TestContext } from 'node:test';

/** Restore absent keys by deletion, never by assigning the string "undefined". */
export function restoreEnvironment(t: TestContext, keys: string[]) {
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}
