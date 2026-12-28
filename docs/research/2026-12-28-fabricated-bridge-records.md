# A dead response full of fabricated `[bridge record]` blocks

Measured 2026-12-28, main at `b6a67b9`. Method: a script over one Pi session
file of the owner that counts fixed patterns per assistant message. No prompts,
arguments or output were copied out of the session.

## The incident

At 14:53:26 UTC `mistral-large-4-0` produced one assistant message with:

- a first response of 15 line-initial `[bridge record]` blocks in one text
  block of 25,858 characters, with no tool call;
- tool results that never happened inside those blocks, among them a commit SHA
  that does not exist and a test count that no checked run had produced;
- a `mistral-bridge.dead-turn` diagnostic for that response;
- after the corrective prompt, a real tool call.

So detection and recovery (ADR-0039, ADR-0040) worked. The fabricated text
stayed in the message.

## Where the fabricated SHA appeared later

| Time (UTC) | Where |
| --- | --- |
| 14:53:26 | the fabricating message (its only occurrence before the model switch) |
| 16:22:53 onwards | tool calls, tool results and thinking of the next model, after a model switch |
| 16:25:07 onwards | compaction entries of the session |

The fabricated values therefore reached other models and Pi's compaction. The
report of the fabricated work had to be checked against the repository and
retracted.

## Other shapes on the same day

Messages at 14:54:50, 14:55:44 and 15:03:27 UTC carry fenced code blocks with
`await tools.` calls. All but the last also issued a real tool call. Their
content was not read, so whether they are imitation is **not** established.
No other message of that day carried a line-initial `[bridge record]`,
`[tool <name> {`, `--- past tool …`, `--- run_typescript ---` or
`tools.mcp_…pi__…(` line.

## What the code does with a dead response (read at `b6a67b9`)

- `src/provider.ts:1772` checks only the blocks added since the last check and
  records them with `recordDeadBlocks` (`src/request-diagnostics.ts:115`).
- The mark is a bridge diagnostic. It keeps the blocks out of the bridge's own
  rebuild transcript. Pi's compaction and other providers receive the message
  content as it is (inferred from that design and consistent with the table
  above; not tested on its own).
- `src/transcript.ts:514` returns "not dead" for any response with a real
  `toolCall` block, so records written next to a real call are not marked. A
  rebuild quotes them with `> ` (`src/transcript.ts:186`) but still replays
  them. Not observed on this day.

## Limits

One session, one incident. The shares of imitation shapes with and without
replayed records are in
[dead-turn shapes](2026-12-27-dead-turn-shapes.md); they are correlational. A
[comparison run](2026-12-27-transcript-format-comparison.md) of the two record
formats was inconclusive.
