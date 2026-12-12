# Provider stream heartbeat during silent Vibe tool phases

## Status

approved (owner decision 2026-12-12: fix A "auf jeden Fall", additionally B;
C — upstream report to Mistral — discarded)

## Problem

Sessions through the bridge were aborted mid-turn. Root cause (see
[the research note](../research/2026-12-12-stream-stall-aborts.md)): during
Vibe builtin tool calls (`self.wait`, up to 240 s) the ACP stream is
legitimately silent, and the pi-model-router's stream-proxy aborts streams
after 180 s of mid-stream inactivity (default `stall_timeout_ms`), failing
over to the next candidate. The bridge's Pi-side stream stays open and
silent for exactly that window, so healthy turns die.

## Solution

**A — bridge heartbeat (this plan):** while a Vibe tool call is
`in_progress` and the current Pi stream is open, emit a periodic benign
stream event so downstream inactivity detectors see liveness.

1. Track in-progress Vibe tool calls per live turn: `tool_call` /
   `tool_call_update` events with `status: in_progress` add the call id,
   terminal statuses delete it; every `usage` event prunes the set (a
   usage snapshot ends a model round, so no call of that round can still
   legitimately be in progress).
2. `consumeLoop` iterates the prompt through a heartbeat gate: when no
   ACP event arrived for `heartbeatIntervalMs` (new `mistral-bridge.json`
   key, default 60 000, `0` disables) AND the gate condition holds
   (in-progress set non-empty, current stream not ended), emit the
   heartbeat; otherwise keep awaiting the next event. The pending
   `next()` promise is reused across heartbeat fires (no event loss, no
   double consumption).
3. The heartbeat event is an **empty delta into the already-open content
   block**: `text_delta` with `delta: ''` when a text block is open,
   `thinking_delta` with `delta: ''` when a thinking block is open. The
   delivered message content is unchanged (appending `''` is a no-op);
   the router re-arms its stall timer on EVERY event, so an empty delta
   is enough. When no block is open (e.g. a builtin call before any
   output), no heartbeat is possible without polluting the message — the
   gate skips (documented limitation; covered by B's larger window).
4. No heartbeat after the stream parked on a bridge batch (turn ended):
   the Pi side has no open stream then, and `session/prompt` events are
   parked for replay anyway.

Deliberately NOT masked: class 2 silence (a genuinely stalled model stream
mid-text) and class 3 (a zombie round) — the stall detector stays
effective for them; B only enlarges their window.

**B — router defense in depth (user config, not this repo):**
`stall_timeout_ms: 300000` in the pi-model-router user config (a
`DYNAMIC_CONFIG_RESYNC_KEY`; the router picks it up without a restart).
Trade-off accepted by the owner: a genuinely stalled stream now hangs up
to 300 s before the failover fires.

## Open decisions

- None for A/B. Class 3 (truncated round, no continuation) is upstream
  Vibe behaviour: today it ends by a manual abort or the 300 s stall.
- The router's classifier probes through `mistral-bridge` models cost
  Mistral allowance per classification (research note, finding 6) —
  flagged to the router session, owner decision there.

## Verified against

- `main` at `8e1bf36`; worktree `.worktrees/fix-heartbeat`.
- Bridge debug logs, router decision log and Pi session file, 2026-12-12
  (cited with timestamps in the research note).
- pi-model-router source read 2026-12-12: `src/stream-proxy.ts`
  (`consumeWithDetection`, timer re-armed on every event),
  `src/context-utils.ts` ("default 180s"), `src/config-schema.ts:23` and
  `src/dynamic-config.ts` (`stall_timeout_ms` is a resync key).
- ACP tool-call status shapes: `src/acp-client.ts` `ParkedToolCall.status`
  (`acp.ToolCallStatus`), `handleUpdate` terminal handling.
