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
- Incremental results are carried between nights with `actions/cache`.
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
existing version. `typed-rest-client` is locked to 2.3.0 (inside core's
`~2.3.0`) because 2.3.1 pins a `qs` version with open advisories.

`npm audit` then reports 3 moderate entries, all one package chain: core's
`minimatch@10.2.x` (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4), with core and the
vitest runner listed as dependents. Core requires `~10.2.4` and npm offers no
fix. Core matches file names against the patterns of our own
`stryker.config.json`; no untrusted input reaches it.

## Open decisions

- Keep the remaining `minimatch` advisories as an accepted risk (recommended),
  or force `minimatch` 11 into core with an `overrides` entry, which leaves
  core's declared range.
- Job duration: the full scope (2671 mutants) has never been run. The job limit
  is 360 minutes, the GitHub maximum. `actions/cache` saves only after a
  successful job, so a cold run that exceeds the limit would never seed the
  incremental file. Check the first run.

## Verified against

Commit `b6a67b9` (`main`), Stryker 10.1.1, vitest 5.1.2. Run locally: a dry run
over the three modules and a mutation run over `src/transcript.ts` lines
350-420 (87 mutants, about one minute, score 90.8 %). Not run: the full scope
and the workflow itself on GitHub.
