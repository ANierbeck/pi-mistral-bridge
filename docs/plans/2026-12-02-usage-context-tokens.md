# Context tokens for Pi: report the ACP reading, not Vibe's session sum

## Status

Proposed (2026-12-02). Checked against Vibe 3.2.0, Pi 1.7.0 and
`@agentclientprotocol/sdk` 2.9.1. The decision is recorded in ADR-0014
(Proposed).

## Problem

Pi reads context occupancy from `Usage.totalTokens`. Its compaction check
takes `usage.totalTokens` when the field is non-zero and otherwise sums the
cache fields. Its footer divides the projected occupancy by the model window.
Both readings are right only if `totalTokens` means "tokens in context now".

The bridge fills that field from `usage_update._meta.totalTokens`
(`src/acp-client.ts`, `mapUsageUpdate`). Vibe sends a session counter there:
`stats.session_total_llm_tokens`, the sum of `session_prompt_tokens` and
`session_completion_tokens` (`vibe/app_server/models.py:483`). Each model call
adds its whole prompt to that number.

Vibe states the difference itself. The cumulative token usage "counts every
call's prompt and climbs past the window on its own". The context usage is "the
live context, as the Harness measured it on its newest model call"
(`vibe/app_server/_unified_harness_backend_adapter.py:23945`). The ACP schema
carries the same sentence on the wire. `usage_update.used` is "Tokens currently
in context." and `size` is "Total context window size in tokens."
(`acp/schema.py:1606`).

The bridge already reads `used` and maps it to `contextUsed`, then drops it.
Only `used`, plus `size` for the window, answers Pi's question.

One ACP session on a 400,000-token window carries both quantities. Its context
reading was 70,416 while the counter passed the window at 866,710, in the same
update. Pi compacts at a threshold below the window, so the counter was past the
trigger while the real reading stayed at 18% of it.
`docs/research/2026-12-02-usage-update-context-reading.md` holds the rows and
the source citations behind them.

A second path repeats the defect. `runPrompt` finishes a prompt with the prompt
response's `usage` field when present. That field is the prompt's own sum over
its model calls, and one recorded prompt reported about five times its own
context reading. Pi keeps that number on the turn's last message, so a fix in
`mapUsageUpdate` alone would not survive the end of the turn.

## Solution

1. `mapUsageUpdate` reports the context reading as `totalTokens`. It uses
   `update.used` when positive, else `_meta.lastTurnTotalTokens`, else `0`,
   which means Vibe has measured no call yet. `_meta.totalTokens` is never the
   reading. The middle step needs one new constant in `USAGE_UPDATE_META`.
2. The session keeps the last reading it saw, across prompts. `runPrompt`
   reports that reading, so a turn that streams no update still reports the
   occupancy Vibe last measured. Only a session that has never seen a reading
   falls back to the response field.
3. `input`, `output` and `cacheRead` keep Vibe's values. `cost` stays zero
   (ADR-0003). That left a second defect, fixed by
   [the spend plan](2026-12-02-usage-spend-per-call.md).
4. `src/vibe-protocol.ts` documents the wire semantics beside
   `USAGE_UPDATE_META` and gains the `lastTurnTotalTokens` key.

Tests, red first (AGENTS §4):

- `test/acp-client.test.ts`: a `usage_update` whose counters dwarf `used` must
  yield `usage.totalTokens === used`. The same prompt must return the streamed
  reading, not the response sum.
- `test/acp-client.test.ts`: a `0` reading with `_meta.lastTurnTotalTokens`
  present yields that value. With neither present it yields `0`, never
  `_meta.totalTokens`. The wire enforces `used`, so the first fallback is
  reached through a `0` reading, not an absent field: the agent rejects a
  `session/update` without `used`.
- `test/acp-client.test.ts`: a second prompt that streams no update reports the
  reading of the first, not the sum in its own response.
- Two existing fixtures expect `105` where the reading is `100`, in
  `test/acp-client.test.ts` and `test/provider.test.ts`. Those numbers change to
  `100`, because `105` is the counter that caused this report.

## Open decisions

1. Should `input` exclude `cacheRead`? Decided in
   [the spend plan](2026-12-02-usage-spend-per-call.md): yes, and all three
   counters are reported per call, because Pi's overflow check reads them.
2. Should the bridge report `0` rather than the response field when a session
   has streamed no reading at all? It reports the response field today, which
   sums that prompt's model calls. Vibe sent a reading on every update logged
   so far, so the path stays rare.
3. Should the bridge report occupancy through a dedicated Pi field? Pi has none
   today, because it derives occupancy from `usage.totalTokens`. Revisit if Pi
   adds one.

## Verified against

- Vibe 3.2.0: `vibe/acp/agent.py` `_send_usage_update` sends
  `used=stats.context_tokens`, `size=runtime.context_window` and the session
  counters in `_meta`.
- Vibe 3.2.0: `vibe/app_server/models.py:483` defines
  `session_total_llm_tokens = session_prompt_tokens + session_completion_tokens`.
- ACP: `acp/schema.py:1606` defines `used` and `size` as quoted above.
- Pi 1.7.0: `calculateContextTokens` prefers `usage.totalTokens`, and the footer
  prints projected occupancy over the window.
- Wire evidence and Vibe source citations:
  `docs/research/2026-12-02-usage-update-context-reading.md`.
