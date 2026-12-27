# 0038 — A message without new token counters reports no usage parts

## Status

Accepted (2026-12-27).

Amends ADR-0026 (which parts `message.usage` carries) and ADR-0034 (what a
message with an all-zero `billed` looks like). Both stay in force otherwise.

## Context

Vibe repeats unchanged counters in `usage_update`, and some updates carry no
counters at all. In both cases `repeatLastStep` (`src/acp-client.ts`) keeps the
previous step, so that the context reading stays available. When the repeat is
all a message ever receives, that message carries the previous message's
`input`, `output` and `cacheRead`. Pi sums these fields over the assistant
messages of a session, so the same model call is counted twice. The
owner-approved integration run for release 0.6.0 showed it: the message of a
killed prompt repeated the previous one while its `billed` was all zero
(README, "Verified against").

`billed` (ADR-0034) is the growth of Vibe's counters since the previous message
and already tells the two cases apart.

One path derives a step without feeding `billed`: the response of a 2nd or later
prompt that streamed no counters (`stepFromResponse` feeds `billed` for a
session's first prompt only). Such a step is not a repeat, but its `billed` is
zero too. In 330 single-process debug logs no prompt went without a
counter-bearing `usage_update`
(`docs/research/2026-12-26-vibe-acp-usage-telemetry.md`, section 5).

## Decision Drivers

- Summing `message.usage` in Pi must not count a model call twice.
- `totalTokens` is the context size Pi compacts on (ADR-0026) and must not drop.
- No new state beside what ADR-0034 already records.

## Options Considered

1. **Zero the parts when the message's `billed` is all zero** — one rule on data
   the message already has; also zeroes a response-derived step of a 2nd+ prompt
   without streamed counters.
2. **A freshness flag from the ACP session** — `repeatLastStep` would mark its
   step, and only marked steps would be zeroed. Keeps the response-derived step,
   but adds a second notion of "new" beside `billed`, and on vibe-acp 3.2.3 the
   value it would keep also moves the counter baseline (README, known
   limitation).
3. **Return zeros from `repeatLastStep`** — loses the usage of a message that
   received a new step first and a repeat afterwards.
4. **Leave it** — Pi's session totals stay too high.

## Decision

Option 1. A message that carries a request diagnostic (ADR-0034) and whose
accumulated `billed` has `input`, `output` and `cacheRead` all `0` is delivered
with `usage.input`, `usage.output` and `usage.cacheRead` set to `0`.
`usage.totalTokens` is unchanged.

The rule looks at the accumulated `billed` of the whole message, not at the last
counter growth: a dead turn (ADR-0010) covers two prompts with one message. It
applies on every way a message is delivered, after the last write of
`message.usage`.

A message without a request diagnostic is not changed.

## Consequences

- A repeated step is no longer counted twice in Pi's totals.
- A message can show a context size next to zero `input`, `output` and
  `cacheRead`.
- A 2nd+ prompt of a session that streams no counters reports no parts, although
  its response carries usage. This holds for every vibe-acp version. It was not
  observed in the checked logs.
- The known limitation that `message.usage` can be too high after a prompt
  without streamed counters (a moved baseline) is not fixed by this.
- `billed`, `contextReading` and AskVibe mode are unchanged.
