/**
 * Upper bound for a wall-clock assertion on CPU work, four times as large under
 * Stryker. Stryker's instrumented code sets `globalThis.__stryker__` and runs
 * much slower: one `src/diagnostic-text.ts` test went from 14 ms to 290 ms
 * locally, and the nightly dry run failed on a CI runner with 2011.55 ms against
 * 2000 ms. The factor is 4, so a 2000 ms budget (8000 ms) stays below a 10_000 ms
 * per-test timeout; a test without its own timeout is still capped by Vitest's
 * default of 5000 ms.
 */
export function timeBudgetMs(ms: number, scope: object = globalThis): number {
  return '__stryker__' in scope ? ms * 4 : ms;
}
