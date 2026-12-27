# Old versus new replay format: comparison run (inconclusive)

Run 2026-12-27 against the real `vibe-acp` 3.2.3, on `mistral-large-4-0`,
thinking level `high`, with the owner's budget of 20 prompts (all used).
Script: `spikes/transcript-format-comparison.ts`.

## Setup

- Two arms, alternating: the old `--- past tool call ---` sections (renderer
  and preamble of `1eb55d1`) and the `[bridge record]` format of ADR-0040.
- Each prompt: a new ACP session, one rebuild prompt, no warm-up, no
  corrective prompt, no retry. Cancelled at the first tool call; no tool ran.
- The same synthetic history in both arms: 66 tool calls, 108 messages, about
  44,000 characters (old) and 42,000 (new), ending in a request that needs a
  tool.
- Served tools: `pi__bash`, `pi__read`, `pi__edit`, `pi__write`.

## Result

| Arm | prompts | real tool call | imitation shape | plain text | error |
|-----|---------|----------------|-----------------|------------|-------|
| old format | 10 | 10 | 0 | 0 | 0 |
| new format | 10 | 10 | 0 | 0 | 0 |

## What this shows, and what it does not

- The setup did not reproduce imitation with the old format, so it cannot
  show whether the new format lowers it.
- It does show that with the new format the model still called tools in all 10
  prompts: no sign of a regression in this narrow setup.
- Possible reasons for no imitation, none of them tested: the history is short
  and uniform next to real sessions; the system prompt is a short synthetic
  one; each prompt was the first of its session and the request plainly asked
  for a tool; the correlation in
  [dead-turn shapes](2026-12-27-dead-turn-shapes.md) may come from session
  length or content rather than the record format.
