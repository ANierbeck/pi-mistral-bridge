# 0039 — After the corrective prompt a dead turn is only recovered by a tool call (amends ADR-0010, ADR-0012)

## Status

Accepted (2026-12-27).

## Context

ADR-0010 sends one corrective prompt after a dead response and ends the turn
as an error only when the corrective response is *detected* as dead again.
ADR-0012 defines what is detected. A response in any other imitation shape is
delivered as a normal `stop` turn: the task silently stops.

Measured 2026-12-27
([research](../research/2026-12-27-dead-turn-shapes.md), small sample): of 7
corrective responses that were not cancelled, 1 made a tool call, 2 were plain
text and 4 used an imitation shape ADR-0012 does not detect.

The dead text also stays in Pi's history, so a later rebuild (ADR-0003)
replays it to the model as an example of the assistant's own behaviour.

## Decision Drivers

- A turn that did nothing must not look like a finished turn.
- Imitation shapes change with models and versions; chasing every spelling in
  the detector does not converge.
- An answer that only explains code must not trigger recovery by itself.

## Options Considered

1. **Widen the detector only** — keeps legitimate text answers safe, but every
   new spelling is silent again.
2. **Require a tool call after the corrective prompt** — independent of the
   spelling; a legitimate text answer after a false alarm becomes an error.
3. **A second corrective prompt** — spends another request on a model that
   already ignored one.

## Decision

Option 2, plus one added shape and no replay of dead answers.

1. After the corrective prompt, the turn ends as an error unless the
   corrective response issues a Pi tool call or calls the `read_file` builtin
   (ADR-0011; it runs inside Vibe and never becomes a Pi `toolCall`). No other
   Vibe activity counts: tool discovery and a compaction are no work on the
   task. A response the detector matches is still an error,
   as before. An abort keeps winning over both.
2. When the detector matches, the error text is the one of ADR-0010. When it
   does not match, it is
   `mistral-bridge: no tool call followed the corrective prompt; this turn ends as an error.`
   Both keep the `mistral-bridge:` prefix and `stopReason: "error"`.
3. The detector additionally treats a line `--- run_typescript ---`
   (leading whitespace and blockquote prefixes allowed, nothing else on the
   line) as imitation evidence. Plain `tools.mcp_…` code lines stay
   undetected: they occur in legitimate explanations.
4. The bridge records the content blocks of a dead response in a
   `mistral-bridge.dead-turn` diagnostic on the assistant message
   (`details: { v: 1, blocks: [indices] }`), including its own failure text.
   A rebuild transcript leaves out the recorded text and thinking blocks, and
   the whole message when nothing is left. Tool calls are never left out.

## Consequences

- A model that keeps imitating after the corrective prompt now ends in a
  visible error, except in the `read_file` case below.
- A healthy answer that quotes a marker line and needs no tool ends as an
  error after the corrective prompt, where it was delivered before. The text
  stays visible in Pi; a later rebuild does not replay it.
- A refused `read_file` call counts too: a corrective response with such a
  call and undetected imitation is still delivered as a normal turn.
- A corrective response that only ran other Vibe builtins and answered in text
  ends as an error.
- Dead answers written before this change, and dead answers the detector does
  not recognise in the first place, are still replayed.
- The trigger of the imitation is not addressed here.
