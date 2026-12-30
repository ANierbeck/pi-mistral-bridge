# Nightly mutation run: the dry run exceeded a wall-clock budget

Date: 2026-12-30. Inputs are synthetic test strings only.

## Finding

| Nightly run | Date | Commit | Result |
| --- | --- | --- | --- |
| 52495784251 | 2026-12-29 | `5160b8c` | green |
| 52724388868 | 2026-12-30 | `fa0c4d4` | aborted in Stryker's initial dry run |

The failure was in `test/diagnostic-text.test.ts`, 'quotes behind unequal
backslashes': `expected 2011.5510780000004 to be less than 2000`.

Between the two commits, `src/diagnostic-text.ts` and `src/error-log.ts` joined
the `mutate` list in `stryker.config.json`, so the dry run now measures their
instrumented code.

## Local measurements

Node 22.24.0, 14 cores. Times in ms.

| Input shape | Plain vitest | Stryker-instrumented sandbox |
| --- | ---: | ---: |
| unequal backslashes | 14 | 291 |
| words split by control characters | 50 | 150 |
| spaces behind `password="` | 16 | 148 |
| backslashes inside a quoted value | 3 | 142 |
| whitespace behind `token=` | 59 | 138 |
| cookie lines ending in `=` | 37 | 128 |

The CI runner measured 2011.55 ms for the failing test, about 7x the local
instrumented value.

## Decision

`timeBudgetMs()` (`test/helpers/time-budget.ts`) multiplies CPU-time upper bounds
by 4 under Stryker and leaves them unchanged otherwise.

- The failing test is a case of an `it.each` with an explicit `10_000` ms
  timeout, so its scaled budget of 8000 ms is reachable.
- Tests without their own timeout are capped by Vitest's default of 5000 ms,
  which is lower than a scaled 2000 ms budget.

## Limits

- Per-test durations from CI are not available, so the headroom of the other
  tests on the runner is unknown.
- Under Stryker, a mutant that makes a regular expression slow must now be
  slower to be killed by timing.
