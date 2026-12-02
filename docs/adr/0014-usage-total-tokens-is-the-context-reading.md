# 0014 — `usage.totalTokens` carries the context reading, not Vibe's session sum

## Status

Proposed (2026-12-02).

## Context

Pi takes a turn's context occupancy from `Usage.totalTokens`. A non-zero
`totalTokens` wins over the summed cache fields, and the compaction check and
the footer percentage both come from that number. The field has one
meaning for Pi: the tokens in context now.

ADR-0003 makes the bridge report `cost` as zero, because Vibe does not price a
call in the ACP payload. ADR-0005 takes the context window from
`usage_update.size`. Neither ADR says what `totalTokens` must carry, and the
implementation filled it with `usage_update._meta.totalTokens`.

That field is a session counter. Vibe sends `stats.session_total_llm_tokens` in
`_meta`, the sum of `session_prompt_tokens` and `session_completion_tokens`
(`vibe/app_server/models.py:483`). Every model call adds its whole prompt, so
the value climbs with the call count rather than with the context.

Vibe documents the trap in its own code. The cumulative usage "counts every
call's prompt and climbs past the window on its own", while the context usage
is "the live context, as the Harness measured it on its newest model call"
(`vibe/app_server/_unified_harness_backend_adapter.py:23945`). ACP defines
`usage_update.used` as "Tokens currently in context." (`acp/schema.py:1606`).

Observed in one session on a 400,000-token window: `used` moved from 65,409 to
70,416 while `_meta.totalTokens` moved from 393,561 to 866,710. Pi reported
216.7% of the window for a context holding 17.6%, and compacted while the real
context kept growing. `_meta.lastTurnTotalTokens` repeated 70,416, so a second
in-payload copy of the reading exists.

The prompt response path repeats the defect. `runPrompt` prefers the response's
`usage` field, which is the prompt's own sum over its model calls: 369,967
tokens for a prompt whose context reading was 70,416.

## Decision Drivers

- Pi compacts and reports from this field, so a wrong unit costs context
  resets, not just a misleading label.
- The bridge may depend on ACP and documented Vibe flags only (AGENTS §16), so
  the fix must use fields that both publish.
- The reading must not need per-session state that resume or a session
  rebuild perturbs (ADR-0003). The spend may: Vibe's own counters restart with
  each ACP session, and so does the bridge's baseline.
- `cost` stays zero (ADR-0003), so the counters have no billing effect.
- Pi reads `input + cacheRead` as the size of one request. Its overflow check
  compacts at once when that sum exceeds the window
  (`pi-ai/dist/utils/overflow.js:154`), so those two fields carry occupancy
  risk too.

## Options Considered

1. **Keep the session sum.** Pros: no change, and the number keeps the meaning
   Vibe gave it. Cons: Pi's occupancy then grows with call count inside one
   session, observed at 216.7% of the window for a context of 17.6%, so the
   compaction threshold fires on spend rather than on occupancy.
2. **Report the delta between consecutive counters.** Pros: derived from the
   counter alone, so it needs no field that a Vibe upgrade could drop. Cons: the
   delta is a per-call prompt only when one update covers one call, and a
   two-call interval measured 131,464 tokens while `used` read 65,409. It also
   needs a per-session baseline, which a resume or rebuild resets.
3. **Report `usage_update.used` as `totalTokens`, with fallbacks.** Pros: the
   field is ACP's own definition of the reading, it needs no state, and every
   update the bridge has logged carries it. Cons: a `0` reading needs a second
   source, and with neither present the bridge must report that it does not
   know.

## Decision

Option 3, proposed.

- **`totalTokens` carries the reading, or `0` when Vibe measured none.**
  `mapUsageUpdate` uses `update.used` when it is positive, else
  `_meta.lastTurnTotalTokens`, else `0`. `_meta.totalTokens` is never the
  reading. A `0` makes Pi sum the parts of the same payload, which is the only
  estimate left when Vibe has measured no call.
- **The prompt result reports the last reading the session saw.** The reading is
  kept across prompts, so a turn that streams no `usage_update` still reports
  the occupancy Vibe last measured. Only a session that has never seen a
  reading falls back to the response's `usage` field.
- **The other fields carry the spend of the newest calls, not session
  totals.** Vibe's `promptTokens`, `completionTokens` and `cachedTokens` are
  session totals (`vibe/acp/agent.py:1935`). Kept as they were, they passed the
  window after a few calls, and Pi's overflow check compacted a context of
  109,720 tokens on a 400,000 window. The session keeps the last counters and
  each update reports the change: `cacheRead` the cached tokens, `input` the
  prompt tokens net of the cached ones (Vibe counts cached tokens as part of
  the prompt, `vibe/app_server/models.py:455`), `output` the completion tokens.
  `input + cacheRead` is capped at the context reading, so an interval that
  covers several calls cannot read as an overflow. An update that leaves the
  counters unchanged, such as the one Vibe sends when a prompt ends
  (`vibe/acp/agent.py:1030`), repeats the newest call's spend. A counter
  missing from `_meta` keeps its last value. `cacheWrite` stays 0 and `cost` stays zero
  (ADR-0003).
- **The prompt result reports the last update of that prompt.** The response's
  `usage` sums the prompt's model calls, so it is used only when the prompt
  streamed no update, mapped and capped the same way.
- **The wire semantics are documented in one place.** `src/vibe-protocol.ts`
  records beside `USAGE_UPDATE_META` that the three counters are session
  totals, which the bridge reports as changes, and that `used` is the reading.

## Consequences

- `totalTokens` is no longer monotonic. It describes occupancy now, while
  `input`, `output` and `cacheRead` describe the traffic of the newest calls.
  No consumer may assume `input + output == totalTokens` for a bridged model.
  Pi does not, because it prefers `totalTokens`.
- Pi's token totals for a session undercount when one update covers several
  calls, because of the cap, and when a Pi message spans several updates,
  because the message keeps the last one. `cost` is zero, so only a display
  line is affected.
- Compaction follows the context again, and the footer percentage matches
  Vibe's own reading of the same session.
- A Vibe version that sends neither `used` nor `lastTurnTotalTokens` degrades
  to `0` and lets Pi sum the parts, not to the session spend.
- The reported occupancy lags by at most one prompt when a turn streams no
  update. The number is the last measurement, never a projection.
- Vibe's own compaction log records the cumulative figure too
  (`mistralai/vibe/harness/runtime/session/compaction_log.py:24`,
  `reported_context_tokens`). That is a Vibe-side issue, out of scope here.
- If Pi ever publishes a dedicated occupancy field, this mapping should move to
  it, and a successor ADR should supersede this one.

## Open Questions

- Should a session that has streamed no reading at all report the response
  field, as it does today, or `0`? The response sums that prompt's model calls.
  Vibe sent a reading on every update logged so far, so the path stays rare.
