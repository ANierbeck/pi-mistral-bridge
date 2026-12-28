# 0041 — A dead response's text is replaced by a notice

## Status

Proposed (2026-12-28).

## Context

A response the dead-turn detector matches (ADR-0010, ADR-0012, ADR-0039,
ADR-0040) is recovered, but ADR-0010 keeps its text verbatim in the delivered
Pi message. In one observed case that text was a block of fabricated
`[bridge record]` entries with invented tool results. The invented values later
reached another model and Pi's compaction
([measurements](../research/2026-12-28-fabricated-bridge-records.md)).

A [spike](../research/2026-12-28-final-message-override.md) showed that content
changed on the terminal event is what Pi's context, session file, compaction,
extensions and TUI use. Only the streamed deltas keep the old text.

## Decision Drivers

- Fabricated results must not be read as work that was done.
- The bridge's recorded block indices must stay valid.
- No change to Pi.

## Options Considered

1. Keep the text (ADR-0010). No change; the fabrication stays in the session.
2. Replace every text block of a detector-matched response. Simple and
   complete; an answer flagged by mistake loses its text too.
3. Replace only from the first matching line to the end of the block. Keeps
   leading prose, which can itself claim work that was never done.
4. Remove the blocks. Breaks the block indices the bridge has recorded.

## Decision

Option 2.

1. In a response the detector matches, the first text block of the new blocks
   becomes this notice and every further one becomes empty:
   `mistral-bridge: removed text that wrote tool calls or results as plain
   text. Nothing in it was executed.`
2. Blocks are replaced in place; their number and order do not change.
3. This holds for the first and the corrective response, and when the turn is
   aborted after the response was detected.
4. Thinking blocks are not changed: other models and compaction do not receive
   them, and a rebuild drops recorded dead blocks.
5. The failure text of an ended turn stays. So does the text of a corrective
   response that ends as an error only because it called no tool (ADR-0039):
   the detector did not match it, and it may be a real explanation.

This amends what the Consequences of ADR-0010 and ADR-0039 say about the text of
a matched response staying in the delivered message.

## Consequences

- Pi's history, session file and compaction no longer carry the fabricated
  text. The notice is what a compaction summary sees.
- The text is still visible while it streams, and clients that accumulate
  deltas (JSON, RPC) receive it.
- An answer flagged by mistake, for example one that quotes a `[bridge record]`
  line, is gone from the session and cannot be recovered from it.
- The session file can no longer be used to study what the model wrote in a
  dead response. The `mistral-bridge.dead-turn` diagnostic still records that
  it happened.
- Imitation the detector does not recognise is unaffected.
