# Nightly mutation follow-ups

**Status:** in progress (2026-12-29; scope approved by the owner on 2026-12-29)

## Problem

The report-only nightly Stryker run 52495784251 (main `5160b8c`) scored 75.6%.
On lines changed since v0.6.0, three behavioral areas still had surviving
mutants that the unit tests did not pin down. The nightly configuration also
mutates only `provider.ts`, `acp-client.ts` and `transcript.ts`, although the
redaction modules are security-relevant and changed after v0.6.0.

## Solution

Add focused regression tests for the three approved behavioral areas and prove
each listed survivor red with a hand mutation before restoring the source. Add
`src/diagnostic-text.ts` and `src/error-log.ts` to the nightly `mutate` list
and update the configuration-pinning test in the same PR. The nightly remains
report-only and does not replace the pre-release mutation spot-check (AGENTS.md
section 1).

### Surviving mutants to kill

| Area | Mutant IDs and mutations | Current anchor on main |
| --- | --- | --- |
| Abort after a corrective response that did not recover | 2172: abort message to `""`; 2173: `turn.ended = true` to `false`; 2174: `return false` to `true` | `finishTurn` in `src/provider.ts`, `turn.correctiveSent`, `!recovered`, `live.aborted` branch (around lines 1853-1866) |
| Terminal dead-turn error contract | 2231: event `reason: "error"` to `""`; 2232: remove `stream.end()`; 2233: `turn.ended = true` to `false`; 2235: sent-prefix array to `[]` | `endDeadTurnError` in `src/provider.ts` (around lines 1931-1958) |
| Ordinary assistant thinking in a rebuild | 2419: `return [neutralizeHistoryMarkers(block.thinking)]` to `["Stryker was here"]` | `renderAssistant` in `src/transcript.ts:246` |

The IDs and replacements above come from the `5160b8c` report; PR #140
shifted `provider.ts`. The worker must locate the equivalent current
expressions and confirm each mutation against the current source before using
it as red evidence.

The abort test must use a corrective response that reaches the
`!recovered` branch without a detector match; an abort after a second dead
response takes an earlier branch and does not prove these mutants red. The
transcript test must retain a non-indicator thinking block and assert its
content, while the existing exact-indicator exclusion test remains in place.

## Open decisions

None. Other survived mutants and contrived redaction fuzz leftovers are outside
this owner-approved scope. No README or CHANGELOG change is planned here because
the parallel redaction PR owns those files.

## Verified against

- main `c28fdec` (PR #140 merged), with current code anchors read in
  `src/provider.ts`, `src/transcript.ts` and their tests.
- Nightly run 52495784251, report
  `/tmp/mut-report.4kQKy2/mutation-report-1/mutation/mutation.json`, based on
  `5160b8c`; mutant IDs and replacements were extracted from that JSON.
- `stryker.config.json`, `test/mutation-nightly-config.test.ts` and
  `.github/workflows/mutation-nightly.yml` on main `c28fdec`.

## Tasks

- [x] Add red-first provider tests and kill mutants 2172-2174 and
  2231-2233/2235 with individual hand mutations. (2026-12-29: 2172-2174,
  2231 and 2233 killed by individual hand mutations, red evidence in the
  commit body. 2232 and 2235 verified NOT observable through public
  behavior — their hand mutations survive the whole provider suite: 2232,
  because the terminal error push already completes the pi-ai event stream
  and the following `stream.end()` is redundant for the single-consumer
  contract; 2235, because every `endDeadTurnError` path leaves the session
  dirty, so `decideFlow` rebuilds before any delta decision could consult
  the recorded prefix.)
- [ ] Add a red-first transcript test and kill mutant 2419. (2026-12-29: the
  briefed non-indicator thinking test is added and red-proven against the
  thinking-return expression, but the report JSON locates 2419 at old L246
  cols 56-58 — the `[]` in the WAIT_INDICATOR exclusion, not the
  thinking-return line the table above describes. A hand mutation of that
  actual equivalent survives all transcript tests; killing it needs an
  indicator-exclusion content assertion. Owner decision pending.)
- [x] Add the two redaction modules to `stryker.config.json` and update
  `test/mutation-nightly-config.test.ts`.
- [x] Run typecheck, lint, format:check, vitest, coverage with unchanged
  thresholds, and build. (2026-12-29: all green — 20 files / 1238 tests,
  coverage 95.22/89.5/93.53/96.9 with thresholds unchanged, build exit 0.)
- [ ] Controller review, push, PR, CI and review-endpoint checks.
