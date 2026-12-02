# Token spend for Pi: report each call, not Vibe's session totals

## Status

Proposed (2026-12-02). Checked against Vibe 3.2.0, Pi 1.7.0 and
`@agentclientprotocol/sdk` 2.9.1. The decision extends ADR-0014 (Proposed).
Follows [the context-reading plan](2026-12-02-usage-context-tokens.md), which
fixed `totalTokens` and left the other three fields as they were.

## Problem

Pi compacted a session at 109,720 tokens of a 400,000-token window. The
threshold check did not fire: 109,720 is below the window minus the reserve.
Pi's overflow check fired instead.

Pi treats a successful reply as a context overflow when the reply's
`usage.input + usage.cacheRead` exceeds the model window
(`pi-ai/dist/utils/overflow.js:154`, "silent overflow"). It then compacts at
once. Pi reads those two fields as the size of one request: `input` the
uncached part, `cacheRead` the cached part. Its own OpenAI-style mapping
computes `input` as prompt tokens minus cached tokens
(`pi-ai/dist/api/openai-completions.js:1140`).

The bridge fills them from `usage_update._meta.promptTokens` and
`cachedTokens`. Vibe sends session totals there:
`stats.session_prompt_tokens` and `stats.session_cached_tokens`
(`vibe/acp/agent.py:1935`). Each model call adds its whole prompt. The reply
that triggered the compaction carried `input` 3,624,993 and `cacheRead`
3,560,704, with `totalTokens` 109,720. Their sum, 7.2 million, is 18 times the
window.

Any run therefore compacts at its first `stop` once the session totals pass
the window, whatever the context holds. In that run the sum passed the window
at the sixth reply, and the first `stop` came 40 replies later.

The same totals inflate Pi's per-session token counts, because Pi adds the
`input` of every message. `cost` stays zero (ADR-0003), so nothing is billed
twice.

The prompt response repeats the shape. Its `usage` is the prompt's own sum
over its model calls (`vibe/acp/agent.py:1906`, `_usage`), so a prompt that
spans a long tool loop also climbs past the window.

## Solution

1. `AcpSession` keeps Vibe's last session counters. Each `usage_update`
   reports the change since the previous one, the spend of the calls in
   between:
   - `cacheRead` is the change in `cachedTokens`.
   - `input` is the change in `promptTokens` minus the change in
     `cachedTokens`. Vibe documents cached tokens as "the part of
     `input_tokens` the provider served from its prompt cache"
     (`vibe/app_server/models.py:455`).
   - `output` is the change in `completionTokens`.
   - `totalTokens` stays the context reading (ADR-0014).
2. A request cannot hold more prompt than the context. When an interval covers
   several model calls, the prompt side (`input + cacheRead`) is capped at the
   context reading, cached part first. One call is never capped, because its
   prompt is part of the reading.
3. An update that leaves the counters where they were repeats the spend of
   the newest call. Vibe sends one such update when every prompt ends
   (`vibe/acp/agent.py:1030`), and a Pi message keeps the last update it sees,
   so reporting no spend there would zero the last message of every run. A
   counter missing from `_meta` keeps its stored value. A new ACP session
   starts from zero, as Vibe's counters do.
4. `runPrompt` finishes with the last update streamed during the prompt. Only
   a prompt that streamed none uses the response's `usage`, mapped the same way
   and capped by the last reading.

Tests, red first (AGENTS §4):

- `test/acp-client.test.ts`: two updates with growing session totals yield the
  per-call change, with `input` net of cached tokens.
- `test/acp-client.test.ts`: the counters from the session that triggered the
  compaction give `input + cacheRead` at or below the context reading.
- `test/acp-client.test.ts`: a prompt whose response sums several calls
  finishes with its last streamed update, not the sum.
- `test/acp-client.test.ts`: an update without counters repeats the newest
  call's spend, and the next one is measured from the last counters seen.
- `test/acp-client.test.ts`: the update Vibe repeats at the end of a prompt
  keeps the last call's spend on the prompt result.
- Fixtures that expect `input` 80 beside `cacheRead` 5 change to 75, because
  80 includes the 5 cached tokens.

## Open decisions

1. Under-counting. The cap and the last-update rule drop the spend of hidden
   calls, such as a retry or a discovery call inside one Pi message. Pi then
   shows less traffic than Vibe served. `cost` is zero, so only a display line
   is at stake. A false overflow costs the transcript, so the cap wins.
2. Spend after a park. A `usage_update` that arrives while a turn is parked
   is replayed into the next Pi message (existing behaviour), so a call's
   spend can land on the message after the one it produced. Totals stay right.

## Verified against

- Vibe 3.2.0: `vibe/acp/agent.py:1935` sends `session_prompt_tokens`,
  `session_completion_tokens` and `session_cached_tokens` in `_meta`.
- Vibe 3.2.0: `vibe/app_server/models.py:451` defines `TokenUsage`, with cached
  tokens as part of input tokens.
- Vibe 3.2.0: `vibe/acp/agent.py:860` and `:903` send an update on
  `TurnCompleted` and on `StatsUpdated`. That is usually once per model call,
  but the source does not promise it. `:1030` sends one more when a prompt
  ends, and `:687` one when a session is created.
- A live run with three tool calls after the first version of this fix: the
  last message of the run reported zero spend, because of the update at
  `:1030`.
- Pi 1.7.0 (`pi-ai`): `isContextOverflow` case 2, and the OpenAI-completions
  usage mapping cited above.
- The session that triggered this report: compaction entry with
  `tokensBefore` 109,720 after a `stop` reply whose usage is quoted above.
  Rows in `docs/research/2026-12-02-usage-update-context-reading.md`.
