# First-action wait: keep-alive without an open content block

## Status

Done (2026-12-14; implemented and merged via PRs #86 and #87, ADR-0031
accepted by the owner 2026-12-14). Companion ADR:
[ADR-0031](../adr/0031-synthetic-thinking-block-first-action-wait.md).

## Problem

The stream heartbeat (ADR-0030) appends empty deltas to the open content block.
When the model's FIRST action of a turn is a Vibe builtin tool call (`self.wait`,
"Waiting for background work") — no text or thinking block was ever opened —
there is no block to keep alive, so `emitHeartbeat` silently skips every beat.
Downstream first-token inactivity windows are not flipped by ACP events that
map to no Pi event: of the 22 waits observed on 2026-12-13, 4 were aborted at
80–89 s by pi-model-router's 90 s first-token window
([research note](../research/2026-12-13-heartbeat-usage-tick-race.md), "Still
open"). The user sees nothing while the turn dies.

## Solution

On a due beat with an active tool call and no open block, the bridge opens a
thinking block and emits one visible keep-alive line
(`Vibe tool call still running; keeping the stream alive.`). The thinking delta
flips downstream first-token windows to their stall window (confirmed with the
router session: `thinking_delta` flips `hadContent` regardless of payload),
shows the user the wait (so it can be aborted deliberately), and gives the
following beats a block to append empty deltas to. The indicator is emitted
once per silent phase; later beats change no content.

`heartbeatIntervalMs: 0` keeps disabling the whole gate; silence with no tool
in progress stays unmasked (ADR-0030 rules unchanged).

## Open decisions

- Indicator wording (constant `WAIT_INDICATOR_TEXT` in `src/transcript.ts`) —
  trivial, changed in place if the owner wants different words.

## Verified against

- Commit 1abf44f (post-#85 gate), `src/provider.ts` `emitHeartbeat` and the
  text/thinking block management (lines ~1030–1235 read on 2026-12-13).
- Dead-turn check (ADR-0010) reads `text` blocks only
  (`findImitatedToolCallText`, `src/transcript.ts:311`): a synthetic thinking
  block cannot trigger the corrective retry.
- Router-side confirmation (intercom, router session, 2026-12-13): a
  `thinking_delta` flips `hadContent` on event type, not payload.

## Tasks

- [x] Plan + Proposed ADR-0031.
- [x] Red test: first event of the turn is a `self.wait` tool call, silence
      longer than the interval → expect a thinking block with the indicator
      and at least one later empty heartbeat; red against 1abf44f.
- [x] Implementation in `emitHeartbeat` + `WAIT_INDICATOR_TEXT` constant.
- [x] Review round 1 (Sourcery, 7 findings): eligibility re-check at emit time, synthetic block ended before model thinking, indicator filtered from history rendering (red-first tests for the last two), ADR sections and index row added; two findings justified on the PR.
- [x] Gates: tsc, lint, format:check, vitest, coverage, build.
- [x] Commit, PR, reviews, merge (PR #86, commit 87d73cd; the debug-log
      beats and indicator landed with PR #87, commit ce725e1).
