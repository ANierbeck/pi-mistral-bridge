# Nightly mutation follow-ups

**Status:** done (2026-12-29; scope approved by the owner on 2026-12-29; PR #142)

## Problem

The report-only nightly Stryker run 52495784251 (main `5160b8c`) scored 75.6%.
On lines changed since v0.6.0, three behavioral areas still had surviving
mutants that the unit tests did not pin down. The nightly configuration also
mutates only `provider.ts`, `acp-client.ts` and `transcript.ts`, although the
redaction modules are security-relevant and changed after v0.6.0.

## Solution

Add focused regression tests for the three approved behavioral areas and prove
each observable survivor red with a hand mutation before restoring the source.
Mutants 2232 and 2235 are not red-proven: per the owner decision of 2026-12-29
they are recorded as documented equivalents (see "Open decisions"). Add
`src/diagnostic-text.ts` and `src/error-log.ts` to the nightly `mutate` list
and update the configuration-pinning test in the same PR. The nightly remains
report-only and does not replace the pre-release mutation spot-check (AGENTS.md
section 1).

### Surviving mutants: red-proven kills and documented equivalents

| Area | Mutant IDs and mutations | Current anchor on main |
| --- | --- | --- |
| Abort after a corrective response that did not recover | 2172: abort message to `""`; 2173: `turn.ended = true` to `false`; 2174: `return false` to `true` | `finishTurn` in `src/provider.ts`, `turn.correctiveSent`, `!recovered`, `live.aborted` branch (around lines 1853-1866) |
| Terminal dead-turn error contract | 2231: event `reason: "error"` to `""` (kill); 2232: remove `stream.end()` (documented equivalent, owner decision 2026-12-29); 2233: `turn.ended = true` to `false` (kill); 2235: sent-prefix array to `[]` (documented equivalent, owner decision 2026-12-29) | `endDeadTurnError` in `src/provider.ts:1927` — terminal push L1949, `stream.end()` L1950, `turn.ended = true` L1951, `recordSentPrefix` L1952 |
| Heartbeat keep-alive indicator exclusion in a rebuild | 2419: the `[]` in `return []` to `["Stryker was here"]` | `renderAssistant` in `src/transcript.ts:246`: `if (block.thinking === WAIT_INDICATOR_TEXT) return [];` |

The IDs and replacements above come from the `5160b8c` report; PR #140
shifted `provider.ts`. The equivalent current expressions were located and
confirmed against the current source before being used as red evidence.
Mutants marked "documented equivalent" (2232 and 2235) are explicitly not
red-proven; their disposition and evidence are recorded under
"Open decisions".

The abort test must use a corrective response that reaches the
`!recovered` branch without a detector match; an abort after a second dead
response takes an earlier branch and does not prove these mutants red. The
transcript tests retain the non-indicator thinking block with asserted content
and the existing exact-indicator exclusion test, and add a comparison test
proving the WAIT_INDICATOR_TEXT block contributes no rendered content at all
(byte-identical rebuild with and without it).

## Open decisions

None open. Resolved 2026-12-29 by owner decision (option 1: document the
equivalents): nightly mutants 2232 and 2235 are recorded as **documented
equivalents**, not as killed mutants. Code path: `endDeadTurnError` in
`src/provider.ts` — 2232 removes `turn.stream.end()` (L1950, the line after the
terminal `reason: 'error'` push), 2235 replaces the `recordSentPrefix(state,
[...live.contextMessages, turn.message])` array (L1952) with `[]`. Rationale,
from the hand-mutation evidence in commit `fdfc2a9` (each mutation applied
individually; both survive all 220 provider tests): 2232 is not observable
because the terminal error push already completes the pi-ai event stream, so
the following `stream.end()` is redundant for the single-consumer contract;
2235 is not observable because every `endDeadTurnError` path leaves the session
dirty (`markDirty(state, 'dead-turn')` in `handleDeadTurn`, L1910), so
`decideFlow` rebuilds before any delta decision could consult the recorded
prefix. Killing them would require contrived multi-consumer or
steering-during-rebuild scenarios. Other survived mutants and contrived
redaction fuzz leftovers are outside this owner-approved scope. No README or
CHANGELOG change is planned here because the parallel redaction PR owns those
files.

## Verified against

- Branch originally based on main `c28fdec` (PR #140 merged), with code
  anchors read in `src/provider.ts`, `src/transcript.ts` and their tests;
  the merged code tree is `2e6b84e`, integrating origin/main `8312cde`
  (PR #141, redaction shapes); later commits only correct these plan notes.
- Nightly run 52495784251, report
  `/tmp/mut-report.4kQKy2/mutation-report-1/mutation/mutation.json`, based on
  `5160b8c`; mutant IDs and replacements were extracted from that JSON.
- `stryker.config.json`, `test/mutation-nightly-config.test.ts` and
  `.github/workflows/mutation-nightly.yml` on main `c28fdec`.
- Hand-mutation evidence for the 2232/2235 disposition: commit `fdfc2a9` body
  (both mutations applied individually, each surviving all 220 provider tests)
  and the implementing worker's output artifact
  `21b68896-c9ab-4986-b19e-df00839a74be_worker_output.md` (pi session
  subagent-artifacts directory, not committed): 2232 verified against the pi-ai
  event-stream implementation (the terminal push completes the async iterator),
  2235 against the `markDirty('dead-turn')` rebuild path in `handleDeadTurn`.
- Follow-up on `fix/mutation-followups` (2026-12-29, parent `fdfc2a9`):
  mutant 2419 re-located at `src/transcript.ts:246` cols 56-58, the `[]` of
  `if (block.thinking === WAIT_INDICATOR_TEXT) return [];`; the hand mutation
  `return []` -> `return ['Stryker was here']` was red-proven against the
  new comparison test and restored with `git checkout -- src/transcript.ts`.

## Tasks

- [x] Add red-first provider tests; kill mutants 2172-2174, 2231 and 2233
  with individual hand mutations; record 2232 and 2235 as documented
  equivalents (owner decision 2026-12-29, see Open decisions). (2026-12-29:
  2172-2174, 2231 and 2233 killed by individual hand mutations, red evidence
  in the commit body of `fdfc2a9`. 2232 and 2235 verified NOT observable
  through public behavior — their hand mutations survive the whole provider
  suite (220 tests, evidence in `fdfc2a9`): 2232, because the terminal error
  push already completes the pi-ai event stream and the following
  `stream.end()` is redundant for the single-consumer contract; 2235,
  because every `endDeadTurnError` path leaves the session dirty, so
  `decideFlow` rebuilds before any delta decision could consult the recorded
  prefix.)
- [x] Add a red-first transcript test and kill mutant 2419. (2026-12-29: the
  non-indicator thinking test was added and red-proven against the
  thinking-return expression; the report JSON locates 2419 at old L246 cols
  56-58 — the `[]` in the WAIT_INDICATOR exclusion, not the thinking-return
  line. 2026-12-29 follow-up: a new regression test asserts the rebuild is
  byte-identical with and without the WAIT_INDICATOR_TEXT thinking block.
  The hand mutation of the real equivalent, `return []` -> `return ['Stryker
  was here']` at `src/transcript.ts:246`, turned exactly that test red
  (received `[assistant]\nStryker was here\nDone waiting.` vs expected
  `[assistant]\nDone waiting.`, 1 failed / 135 passed in
  `test/transcript.test.ts`); `src/transcript.ts` was restored with
  `git checkout -- src/transcript.ts` and the focused file re-run green
  (136 passed). Red evidence also in the follow-up commit body.)
- [x] Add the two redaction modules to `stryker.config.json` and update
  `test/mutation-nightly-config.test.ts`.
- [x] Run typecheck, lint, format:check, vitest, coverage with unchanged
  thresholds, and build. (2026-12-29 on the merged branch, Node 26.15.1
  and Node 22.24.0: all six gates exit 0 — 20 files / 1648 tests, coverage
  95.36/89.67/93.7/97.01 with thresholds unchanged.)
- [x] Controller review, push, PR, CI and review-endpoint checks.
  (2026-12-29: PR #142; reviewer verdict "Ready to merge? Yes" with no
  Critical/Important findings; required CI checks green; all three review
  endpoints read, with only the advisory Sourcery quota comment.)
