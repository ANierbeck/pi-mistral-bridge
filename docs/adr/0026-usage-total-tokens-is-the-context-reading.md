# 0026 — `usage.totalTokens` carries the context reading, not Vibe's session counter

## Status

Accepted (2026-12-22, owner decision; proposed 2026-12-07). Taken over from
external PR #28 (wiechapeter, ADR-0014 there; renumbered because 0014 is
taken). Builds on the per-step delta design of
`docs/plans/2026-12-07-provider-usage-per-step.md`, which `main` already had.

## Context

Pi takes a turn's context occupancy from `Usage.totalTokens`: a non-zero value
wins over the summed fields, and both the compaction check and the footer
percentage come from it. It must mean "tokens in context now".

`usage_update._meta.totalTokens` is Vibe's `session_total_llm_tokens`, a session
counter that adds a whole prompt per model call and climbs past the window on its
own. After the per-step design, the bridge reported the *change* of that counter
per update. That is the right spend for one model call, but when one update
covers several calls the change exceeds the real context. Pi also reads
`input + cacheRead` as the size of one request and compacts at once when that
sum exceeds the window.

ACP defines `usage_update.used` as "Tokens currently in context". Vibe 3.2.0+
repeats the reading as `_meta.lastTurnTotalTokens`. PR #28 observed 17.6% real
occupancy reported as 216.7% with the session counter.

## Decision

- **`totalTokens` carries the reading**: `usage_update.used` when positive, else
  `_meta.lastTurnTotalTokens` (3.2.0+; covers the `0` Vibe sends before it has
  measured a call). The session counter `_meta.totalTokens` is never the reading.
- **Without any reading** (neither field positive) the per-step counter delta
  stays as `totalTokens`, as before. This keeps `main`'s behaviour for a Vibe
  that sends no reading; PR #28 proposed `0` there (Pi would then sum the parts).
  Open question below.
- **`input + cacheRead` is capped at the reading**, cached part first. One call is
  never capped (its prompt is part of the reading); an interval that covers
  several calls cannot read as an overflow.
- **The last reading is kept across prompts.** A prompt that streams no
  `usage_update` reports the last reading as `totalTokens`, and its response-derived
  prompt side is capped the same way. Before any reading, the response delta is used.
- `cost` stays zero (ADR-0003). The usage-implausible warning still compares the
  counter delta with the window (it detects changed counter semantics, not
  occupancy).

## Consequences

- `totalTokens` is no longer monotonic: it is occupancy, while `input`, `output`
  and `cacheRead` describe the newest call's traffic. No consumer may assume
  `input + output == totalTokens`.
- Pi's token totals undercount when one update covers several calls (the cap).
  `cost` is zero, so only a display line is affected.
- Compaction follows the context again, and the footer percentage matches
  Vibe's own reading.
- The reading lags by at most one prompt when a turn streams no update.
- `lastTurnTotalTokens` is inert on vibe-acp 3.1.4 and active on 3.2.x. On the
  installed 3.2.1 the field is only verified by unit tests against the fake agent
  (no paid run, AGENTS.md §4).

## Open Questions

- Should "no reading at all" report `0` (PR #28) instead of the counter delta?
  Vibe sent a reading on every update logged so far, so the path is rare.
