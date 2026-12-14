# Provider stream heartbeat during silent Vibe tool phases

## Status

done (2026-12-12). Design approved by the owner on 2026-12-12: fix A
"auf jeden Fall", B additionally, C (upstream report to Mistral) discarded.
The architecture decision is recorded as
[ADR-0030](../adr/0030-provider-stream-heartbeat.md) (Accepted
2026-12-12, owner decision). Implemented in PR #79, merged as `d961ad8`.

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

1. Track the tool calls of the ACTIVE PROMPT: `AcpSession` keeps a
   per-prompt set of call ids that have not reached a terminal status,
   cleared when a prompt starts and when it settles. A usage snapshot is
   not a terminal marker and does not clear it (it can arrive while a call
   is still running, and the id map is what a late permission request maps
   against, ADR-0006). Builtin tool-call notifications carry no Pi mapping,
   so they yield a `tool_activity` marker event — otherwise the gate would
   never notice that a silent phase began.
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
   Superseded by ADR-0031 (2026-12-13): a due beat with no open block now
   opens a synthetic thinking block with one visible keep-alive line - the
   limitation is gone.
4. No heartbeat after the stream parked on a bridge batch (turn ended):
   the Pi side has no open stream then, and `session/prompt` events are
   parked for replay anyway. Attaching the next stream is not an ACP event,
   so the attach wakes the gate explicitly.
5. `heartbeatIntervalMs` is validated: `0` disables, values below 1 000 ms
   and values above Node's timer maximum are rejected (both would flood the
   stream), and a config without the key falls back to the default instead
   of handing `undefined` to `setTimeout`.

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
- Out of scope here (separate problem, belongs to the router project): the
  router's classifier probes running through `mistral-bridge` models cost
  Mistral allowance per classification — recorded as finding 6 of the
  research note and announced to the router session over intercom.

## Tasks

- [x] Research note with the evidence trail (`docs/research/2026-12-12-stream-stall-aborts.md`)
- [x] Proposed ADR for the architecture choice (ADR-0030)
- [x] `AcpSession`: per-prompt active tool-call set, `tool_activity` marker for unmapped tool calls
- [x] Provider: `heartbeatGate` + `emitHeartbeat`, wake on stream re-attach
- [x] Config: `heartbeatIntervalMs` with bounds (0 disables, 1 000 ms floor, Node timer maximum)
- [x] Tests (red-first): heartbeat during an active builtin, no heartbeat without one, `0` disables,
      missing key uses the default, resumed stream, per-prompt scoping, usage update keeps the permission id, config bounds
- [x] README documents the config key
- [x] Merge PR #79 (`d961ad8`)
- [x] Fix B applied to the router user config (`stall_timeout_ms: 300000`, 2026-12-12, outside this repo)
- [x] Re-run the (owner-approved) integration tests against `vibe-acp` 3.2.3 when the next release is prepared
      (2026-12-12, 5 prompts on `devstral-small`:
      `docs/research/2026-12-12-release-0-4-integration-run.md` — all surface,
      handshake, auth and permission checks pass; the heartbeat live trigger is
      not reproducible with sanctioned means and stays unit-pinned)

## Verified against

- `main` at `8e1bf36`; worktree `.worktrees/fix-heartbeat`.
- Release candidate `7c030c2`: owner-approved integration run against
  `vibe-acp` 3.2.3 (`docs/research/2026-12-12-release-0-4-integration-run.md`).
- Bridge debug logs, router decision log and Pi session file, 2026-12-12
  (cited with timestamps in the research note).
- pi-model-router source read 2026-12-12: `src/stream-proxy.ts`
  (`consumeWithDetection`, timer re-armed on every event),
  `src/context-utils.ts` ("default 180s"), `src/config-schema.ts:23` and
  `src/dynamic-config.ts` (`stall_timeout_ms` is a resync key).
- ACP tool-call status shapes: `src/acp-client.ts` `ParkedToolCall.status`
  (`acp.ToolCallStatus`), `handleUpdate` terminal handling.
