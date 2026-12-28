# Nightly report-only mutation testing

## Status

Done (2026-12-28). The owner decided on 2026-12-28 to add the job as its own
pull request. It has not run on GitHub yet.

## Problem

Mutation checks happen only as the spot-check before a release proposal
(AGENTS.md section 1), by hand and on the changes of that release. Nothing
measures regularly how well the tests pin the three largest behaviour modules.

## Solution

A scheduled GitHub workflow (`.github/workflows/mutation-nightly.yml`, also
startable by hand) runs Stryker over `src/transcript.ts`, `src/provider.ts` and
`src/acp-client.ts` (`stryker.config.json`).

- Report-only: no pull request or push trigger, not a required check,
  `thresholds.break` is `null`.
- Incremental results are carried between nights with `actions/cache/restore`
  and `actions/cache/save`. The save step runs with `if: always()`; the combined
  action saves only after a successful job. The key prefix hashes
  `package-lock.json`, `stryker.config.json`, `vitest.config.ts`,
  `test/helpers/**`, `test/setup-env.ts` and `test/__snapshots__/**`, so results
  from another setup are not reused. A change to one of them starts from zero.
- Limit: Stryker's incremental mode compares the mutated files and the test
  files. A change in an `src` module that is not mutated does not invalidate
  old results, although the mutated modules may import it, so a reused result
  can be stale.
- Stryker runs under `timeout --foreground --signal=INT --kill-after=5m 330m`,
  30 minutes before the job limit of 360 minutes (the GitHub maximum). On SIGINT
  Stryker 10.1.1 writes the results it has to the incremental file
  (`reporters/mutation-test-report-helper.js`), so the next run continues from
  there. A second signal makes it exit without writing
  (`unexpected-exit-handler.js`). Without `--foreground`, `timeout` signals the
  child and then its process group, so Stryker could receive two. The binary is
  called directly, without `npx` in between.
- A night that hits the limit fails the job (exit 124). It has no HTML or JSON
  report, so the summary says so; the artifact holds the partial incremental
  file. Stryker's worker processes stay behind until the runner removes orphan
  processes at the end of the job.
- A concurrency group allows one run at a time and does not cancel it.
- The score goes to the job summary (`scripts/mutation-summary.ts`); the HTML
  and JSON reports are an artifact kept for 90 days.
- The job is additive. The release gate of AGENTS.md section 1 stays the
  subagent-based spot-check.

`test/mutation-nightly-config.test.ts` pins these properties. The vitest runner
uses the `forks` pool because the permission tests call `process.umask()`, which
worker threads do not support.

## Dependency evaluation (AGENTS.md section 10)

`@stryker-mutator/core` and `@stryker-mutator/vitest-runner`, both `^10.1.1` and
locked to 10.1.1, are development dependencies only; nothing from them is
bundled into `dist/`. The lock file gains development packages and changes no
existing version.

Two `overrides` entries, scoped to `@stryker-mutator/core`:

- `minimatch: ^11.0.13`. Core requires `~10.2.4`, and 10.2.6 carries
  GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4 (3 moderate `npm audit` entries,
  with core and the vitest runner as dependents). Core only matches file names
  against the patterns of our own `stryker.config.json`, but the override removes
  the vulnerable copy. It leaves core's declared range. Core now uses the
  `minimatch@11.0.13` already locked at the top level, so the lock file loses the
  nested copy and gains no package.
- `typed-rest-client: 2.3.0`. 2.3.1 is inside core's `~2.3.0` range and pins a
  `qs` version with open advisories; without the entry only the lock file would
  hold 2.3.0.

`npm audit` reports 0 vulnerabilities with both entries. Remove each entry when a
Stryker release no longer needs it.

## Open decisions

None. To check on the first runs on GitHub: how long the full scope (2671
mutants, never run completely) takes, and that a run which hits the time limit
saves its cache.

## Verified against

Stryker 10.1.1, vitest 5.1.2, on top of commit `b6a67b9` (`main`). Run locally
on macOS:

- `npm audit`: 0 vulnerabilities.
- A dry run over the three modules (2671 mutants, 708 tests).
- A mutation run over `src/transcript.ts` lines 350-420 (87 mutants, about one
  minute, score 90.8 %).
- A run over `src/transcript.ts` stopped by `timeout` with SIGINT: exit 124 and a
  partial incremental file with 34 tested mutants; the next run reused all 34.
  This used the `timeout` of macOS, not the GNU one of the runner.

The action tags `actions/cache@v6` and `actions/upload-artifact@v7` exist. Not
run: the full scope and the workflow itself on GitHub.

Gates run on this branch, all exit 0: `npm run typecheck`, `npm run lint`,
`npm run format:check`, `npx vitest run`, `npm run test:coverage` (thresholds
unchanged), `npm run build` and `npm audit`.
