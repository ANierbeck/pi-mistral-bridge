# Heartbeat lost to Vibe's usage_update ticks (2026-12-13)

Owner report: Mistral calls through the bridge kept collapsing on 2026-12-13
although 0.4.0 shipped the stream heartbeat (ADR-0030). This note records the
evidence from the bridge debug logs (`~/.pi/agent/logs/mistral-bridge/`) and
the router log. Content-free: timestamps, durations and counts only.

## Evidence

1. **The aborting phase is Vibe's `self.wait`** ("Waiting for background
   work", `effect-…` ids). The router process loaded the 0.4.0 code on
   2026-12-12 16:33 UTC; since then it ran 22 waits. 14 failed: 4 at 80–89 s
   (the router's first-token window, see "Still open") and 10 at 300.0, 300.1,
   360.0, 420.1, 480.1 (×2), 540.1 (×2), 660.1 and 1015.8 s — multiples of
   60 s plus ~0.1 s. 8 ended regularly, among them waits of 240 (×2), 300 (×2),
   420 and 600 s, so the heartbeat code WAS loaded and worked — but not
   reliably.
2. **Vibe sends one `usage_update` every ~60.002 s during a wait**, measured
   over eleven consecutive ticks (deltas 60.000–60.004 s, a tick one ms after
   the `tool_call`). The bridge's beat interval default is also 60 s.
3. **Cause:** the heartbeat gate (`src/provider.ts`) re-armed a full
   `heartbeatIntervalMs` after EVERY ACP event. `usage_update` maps to no Pi
   stream event, yet it resets the timer; tick and beat then race within ~2 ms
   and the tick regularly won. A stretch of lost beats longer than the router's
   stall window aborts the stream — the abort times above are exactly "last
   beat + window".
4. Red test: a `self.wait` with `usage_update` ticks every 30 ms against a
   40 ms interval produced `expected 0 to be greater than or equal to 3` beats
   on the unfixed gate.

## Fix

The gate measures silence from the last event pushed to a Pi stream
(`LiveTurn.lastEmitAt`, set in `emit`) or from the last beat attempt (so a
skipped beat does not spin), never from the last ACP event. A freshly attached
stream starts its own window.

## Still open (separate problems)

- **No open content block** (the model's FIRST action is the wait): no invisible
  heartbeat exists, four aborts at 80–89 s match the router's 90 s first-token
  window. Needs a design decision (visible wait indicator).
- **Router side** (reported to the router session): the live router process
  still appears to use a 300 s stall window although the key was removed from
  its user config on 2026-12-12; the "likely rate limit" label is misleading
  for tool waits.
