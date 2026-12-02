# 0014 — `usage.totalTokens` carries the context reading, not Vibe's session sum

## Status

Proposed (2026-12-02).

## Context

Pi takes a turn's context occupancy from `Usage.totalTokens`. A non-zero
`totalTokens` wins over the summed cache fields, and the compaction check and
the footer percentage both come from that number. The field therefore has one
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
- A fix must not need per-session state that resume or a session rebuild
  perturbs (ADR-0003).
- `cost` stays zero (ADR-0003), so the counters have no billing effect and the
  fix may leave them alone.

## Options Considered

1. **Keep the session sum.** Pi's occupancy then grows with call count inside
   one session. Observed at 216.7% of the window for a context of 17.6%.
2. **Report the delta between consecutive counters.** The delta is a per-call
   prompt only when one update covers one call. A two-call interval measured
   131,464 tokens while `used` read 65,409. It also needs a per-session
   baseline, which a resume or rebuild resets.
3. **Report `usage_update.used` as `totalTokens`, with fallbacks.** The field is
   ACP's own definition of the reading, it needs no state, and it is present on
   every update the bridge has logged.

## Decision

Option 3, proposed.

- **`totalTokens` carries the reading.** `mapUsageUpdate` uses `update.used`
  when it is positive, else `_meta.lastTurnTotalTokens`, else
  `_meta.totalTokens`. The last resort keeps a working value for a Vibe version
  that sends neither of the first two.
- **The prompt result prefers the streamed reading.** `runPrompt` reports the
  last `usage` event of the prompt and falls back to the response's `usage`
  field only when no update arrived during that prompt.
- **The counters keep their meaning.** `input`, `output` and `cacheRead` stay
  Vibe's session counters, `cacheWrite` stays 0 and `cost` stays zero
  (ADR-0003).
- **The wire semantics are documented in one place.** `src/vibe-protocol.ts`
  records beside `USAGE_UPDATE_META` that the three counters are session
  totals and that `used` is the reading.

## Consequences

- `totalTokens` is no longer monotonic, and it can be smaller than `input` in
  the same object. The two describe different quantities: occupancy now, and
  session traffic. No consumer may assume `input + output == totalTokens` for a
  bridged model. Pi does not, because it prefers `totalTokens`.
- Compaction follows the context again, and the footer percentage matches
  Vibe's own reading of the same session.
- A Vibe version that sends neither `used` nor `lastTurnTotalTokens` keeps
  today's behaviour, so the fix degrades to the defect rather than to zero.
- Vibe's own compaction log records the cumulative figure too
  (`mistralai/vibe/harness/runtime/session/compaction_log.py:24`,
  `reported_context_tokens`). That is a Vibe-side issue, out of scope here.
- If Pi ever publishes a dedicated occupancy field, this mapping should move to
  it, and a successor ADR should supersede this one.

## Open Questions

- Should `input` exclude `cacheRead`? Vibe reports `cachedTokens` beside
  `promptTokens`, and the payload does not show whether one contains the other.
  With `cost` at zero the answer only affects a display line.
- Should the bridge hold the last reading when `used` is `0` instead of falling
  through? Vibe already holds it server-side, so the bridge sees `0` only on
  the handshake updates.
