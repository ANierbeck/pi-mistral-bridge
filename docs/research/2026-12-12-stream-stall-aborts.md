# Why bridge sessions were aborted mid-turn (2026-12-12)

Owner report: sessions through the bridge keep stopping ("immer wieder
abgebrochen"), sometimes mid-text. This note records the evidence trail from
the bridge debug logs (`~/.pi/agent/logs/mistral-bridge/`), the router
decision log (`~/.pi/logs/classifier-decisions.jsonl`) and the Pi session
file. Content-free: timestamps, counts and model refs only.

## Evidence

1. **Turn 13:10:10-13:13:32** (agent log `-61343-1`, prompt 5): the model
   text completed at 13:10:32; Vibe's Rust builtin tool call `self.wait`
   ("Waiting for background work", `timeout_ms` 240000, LazyCompileDispatcher
   background work) held `session/prompt` open with ZERO further
   `session/update` events. The client sent `session/cancel` **exactly
   179.98 s** after the last event — a timer, not a human abort.
2. The timer is the **pi-model-router stream-proxy stall detection**
   (`src/stream-proxy.ts`, `consumeWithDetection`): a single timer armed on
   EVERY received stream event, firing after `stall_timeout_ms` of
   mid-stream inactivity — **default 180 s** (`src/context-utils.ts`:
   "the gap is already generous (default 180s)"). On fire it aborts the
   stream and fails over to the next candidate. The abort reaches the
   bridge as the Pi request's abort signal; the bridge sends
   `session/cancel` and dirty-closes the session (ADR-0003).
3. **Turn 13:14:36-13:15:40** (prompt 8): cancelled 69 ms after four MCP
   tool results landed; the same window shows router failover churn
   ("[router] All 4 candidate(s) failed" at 13:14:35, comparator timeouts
   on free cloud models). Ambiguous between an owner abort and a
   router soft-failure abort.
4. **Turn 14:08:21-14:09:17** (agent log `-61343-9`): the model round ENDED
   mid-sentence (a `usage_update` arrived at 14:08:22 with the answer text
   truncated mid-sentence), then silence; the owner aborted 54 s later. Not
   a stall-timer abort — the round itself produced no continuation.
   Upstream Vibe behaviour, unresolved here.
5. Router decision log: turn `#77` outcome `ok` after 195.9 s (the hang),
   turn `#79` outcome `ok` after 64.2 s — the router records the aborted
   turns as completed requests.
6. Side finding: the router's classifier probes run through
   `mistral-bridge` models (agent log `-61343-8`: one classification prompt
   on a large model, 16.5 s) — every classification costs Mistral
   allowance (ADR-0001 budget). Worth a look in the router project.

## Classes of ACP-stream silence (open Pi stream)

- **Class 1 — expected silence:** Vibe builtin tool calls (`self.wait`,
  the gated-in `read_file`, ADR-0011) run with no `session/update` between
  their `in_progress` and their terminal update. `self.wait` alone can be
  legitimately silent for up to 240 s — LONGER than the router's 180 s
  stall window. This is the dominant abort cause.
- **Class 2 — failure silence:** the model itself stalls mid-text (no
  events, round not ended). The stall abort is the DESIRED recovery here —
  it must not be masked.
- **Class 3 — zombie round:** the round ends with truncated text and no
  continuation (the 14:08 case). Neither timer fires promptly; today only
  a manual abort ends it (or the stall timer, later).

## Conclusion

The bridge must distinguish expected silence from failure silence: emit
heartbeat stream events ONLY while a Vibe tool call is `in_progress`
(class 1); class 2/3 silence stays visible to the stall detector. As
defense in depth, the router's `stall_timeout_ms` is raised to 300 s in
the user config (a dynamic-resync key; no restart needed).

Fix plan: [docs/plans/2026-12-12-provider-stream-heartbeat.md](../plans/2026-12-12-provider-stream-heartbeat.md).
