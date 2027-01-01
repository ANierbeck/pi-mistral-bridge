# Paid turn run against vibe-acp 3.2.1 (2026-12-07)

Owner-approved run (AGENTS.md §4). Script: `spikes/verify-vibe-3-2-turns.ts`
(throwaway). Output is content-free (counts, token numbers, stop reasons).

## Setup

- `vibe-acp` 3.2.1, bridge `origin/main` `12c5ab8`, model alias `devstral-small`
  (chosen as the cheapest discovered model), context window reported as 200,000.
  Bundled `@agentclientprotocol/sdk`: the lockfile at `12c5ab8` resolves 2.9.1;
  the actual installed `node_modules` tree was not recorded.
- **Budget: exactly 3 prompts**, no retries, one MCP tool (`echo_a`).
  - Process 1 (no thinking override): turn 1 plain, turn 2 asks for one tool call.
  - Process 2 (thinking override with the first level the model reports): turn 3 plain.

## Result: PASS

- All three turns ended with `end_turn`; the tool was called exactly once over the
  bridge's MCP server (turn 2, `toolCalls=1`).
- `usage_update` delivered a context reading on every measured step
  (`usage_update.used`), e.g. turn 2: 7325 → 7365 → 7527 → 7783 → 7791. The
  bridge's `totalTokens` equalled `contextUsed` on every step, which is the ADR-0026
  behaviour on a real Vibe 3.2.1. `input + cacheRead + output` equalled it too
  (e.g. 4379 + 2944 + 2 = 7325), so the cap never had to cut.
- Each turn begins with up to two updates that carry `used=0` and no counters
  (all usage fields 0); the reading appears from the third update on. A repeated
  identical update was reported again as the same step (`repeatLastStep`). A
  consumer must therefore tolerate zero-usage steps at the start of a turn.
- `_meta.lastTurnTotalTokens` was not read on this run (`used` was positive every
  time the bridge took a reading), so that fallback is still covered by unit
  tests only.

## Limits of this run

- The model reports thinking levels `off, low, medium, high, max`; the script took
  the first one, **`off`**. Process 2 started and answered, but no thinking
  output was requested (`thinkingDeltas=0` is expected for `off`). A non-`off`
  level on 3.2.x is **not** verified.
- One model, one tool, short prompts; no abort, no parallel sessions, no turn near
  the 60 s budget.
- Token cost of the run: about 7.3k context per turn, three turns.
