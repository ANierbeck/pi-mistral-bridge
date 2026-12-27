# 0039 — After the corrective prompt a dead turn is only recovered by a tool call (amends ADR-0010, ADR-0012)

## Status

Proposed (2026-12-27).

## Context

ADR-0010 sends one corrective prompt after a dead response and ends the turn
as an error only when the corrective response is *detected* as dead again.
ADR-0012 defines what is detected. A response in any other imitation shape is
delivered as a normal `stop` turn: the task silently stops.

Measured in the bridge's debug logs of one machine (metadata only, 2026-12-27,
correction turns of every model): of 7 correction responses for
`mistral-large-4-0` that ran to `end_turn` without being cancelled, 1 made a
tool call, 2 were plain text and 4 contained no tool call but an imitation
shape ADR-0012 does not detect (3 with a `--- run_typescript ---` header, 1
with a `tools.mcp_…` code line). Turns the bridge cancelled are not counted.
The sample is small.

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
   corrective response issues a Pi tool call or shows Vibe builtin tool
   activity (the `read_file` builtin of ADR-0011 runs inside Vibe and never
   becomes a Pi `toolCall`). A response the detector matches is still an error,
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

- A model that keeps imitating now always ends in a visible error.
- A healthy answer that quotes a marker line and needs no tool ends as an
  error after the corrective prompt, where it was delivered before. The text
  stays visible in Pi; a later rebuild does not replay it.
- Builtin activity includes calls Vibe's gate refused. A corrective response
  with a refused builtin call and undetected imitation is still delivered as a
  normal turn.
- Dead answers written before this change, and dead answers the detector does
  not recognise in the first place, are still replayed.
- The trigger of the imitation is not addressed here.
