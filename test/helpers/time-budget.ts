/**
 * Upper bound for a CPU-time assertion measured with `performance.now()`: `ms`,
 * or four times `ms` under Stryker, whose instrumented code sets
 * `globalThis.__stryker__` and runs much slower. Async hang guards in the
 * provider, index and pi-model-store tests are timer-governed and deliberately
 * unscaled; they passed instrumented in the last green nightly. A scaled 2000 ms
 * budget (8000 ms) is reachable only with a longer per-test timeout such as
 * 10_000 ms; a test without its own timeout is capped by Vitest's default of
 * 5000 ms. See docs/research/2026-12-30-nightly-dry-run-time-budget.md.
 */
export function timeBudgetMs(ms: number, scope: object = globalThis): number {
  return '__stryker__' in scope ? ms * 4 : ms;
}
