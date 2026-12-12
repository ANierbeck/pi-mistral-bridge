# 0030 — Provider stream heartbeat during silent Vibe tool phases

## Status

Accepted (2026-12-12, owner decision; proposed 2026-12-12). Adds a synthetic
event to the provider-mode stream described by ADR-0003 (delta prompts with
rebuild fallback) and interacts with ADR-0006 (permission mapping) and
ADR-0011 (the enabled `read_file` builtin).

## Context

In provider mode the bridge streams what `vibe-acp` reports over ACP. Some
phases are legitimately silent: a Vibe builtin tool call (`self.wait`, silent
for up to 240 s; the gated-in `read_file`) produces one `tool_call`
notification with `in_progress` and then no `session/update` until it
finishes. The bridge's Pi-side stream stays open and idle for exactly that
window.

Downstream, the stream is wrapped by other consumers of Pi's model API — in
practice pi-model-router's stream proxy, which aborts a stream that shows no
event for its `stall_timeout_ms` (180 s default) and fails over to the next
candidate. A healthy turn therefore died as a "stall": the observed cancel
fired exactly 179.98 s after the last event
([research note](../research/2026-12-12-stream-stall-aborts.md)).

Three classes of silence have to be told apart:

1. expected silence during an active Vibe tool call;
2. a genuinely stalled model stream mid-text;
3. a zombie round (text ends truncated, no continuation).

## Options

1. **Raise the downstream timeout only.** Pros: no change in the bridge.
   Cons: it is a user-side setting that cannot distinguish class 1 from class 2;
   the class-1 window (240 s) keeps growing with Vibe's builtins.
2. **Emit benign liveness events while a tool call is active.** Pros: expected
   silence becomes visible to any inactivity detector; classes 2 and 3 stay
   detectable. Cons: the bridge injects synthetic events into a stream that
   otherwise mirrors ACP faithfully.
3. **Report the upstream behaviour to Mistral and wait.** Pros: addresses the
   root cause. Cons: not actionable in the owner's time frame; the zoom level of
   a third-party harness is not a supported topic for a vendor.

## Decision

Option 2, as a provider-mode gate around the prompt event iterator:

- `AcpSession` tracks the tool calls of the **active prompt** that have not
  reached a terminal status (`activeToolCalls`, cleared when a prompt starts and
  when it settles). A usage snapshot is not a terminal marker and never clears
  the id map used for permission mapping (ADR-0006).
- Builtin tool-call notifications, which carry no Pi mapping, yield a
  `tool_activity` marker event so the gate notices that a silent phase began.
- `heartbeatGate` in the provider: while a call is active and the current stream
  is open, a silent stretch of `heartbeatIntervalMs` emits **one empty delta**
  (`text_delta` with `delta: ''` into the open text block, `thinking_delta`
  otherwise). Appending `''` changes no content, so the delivered message is
  identical; consumers that count events as activity re-arm their timers.
- A stream re-attachment (the continue branch after a bridge batch) wakes the
  gate, because an attach is not an ACP event.
- `heartbeatIntervalMs` is a `mistral-bridge.json` key: default 60 000,
  `0` disables, values below 1 000 or above the Node timer maximum are
  rejected. Class 2 and class 3 silence is deliberately **not** masked.

## Consequences

- Healthy turns that wait on a silent builtin no longer trip a downstream stall
  detector; a genuinely stalled model stream still does.
- The stream is no longer a pure mirror of ACP traffic: a consumer must not
  assume that every `text_delta` carries content. Empty deltas are the wire
  format of the heartbeat.
- No invisible heartbeat exists while no content block is open (the start of a
  turn, or right after a re-attach): those windows stay silent by design, and
  the router-side timeout (300 s in the owner's config) covers them.
- `AcpSession` keeps tool-call metadata for calls whose terminal update Vibe
  never sent until the session closes; the per-prompt activity set is what
  bounds the gate, not the id map.
- If Vibe ever reports a heartbeat mechanism itself, or the 60 s budget changes
  (ADR-0006), this ADR is revisited with a new one.
