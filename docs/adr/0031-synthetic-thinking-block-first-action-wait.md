# 0031 — Synthetic thinking block when a silent tool phase precedes all content

## Status

Accepted (2026-12-13 proposed; accepted 2026-12-14). Extends ADR-0030 (provider
stream heartbeat); interacts with ADR-0010 (dead-turn detection).

## Context

ADR-0030's heartbeat appends an empty delta to the open content block of the
turn. A turn whose first event is a Vibe builtin tool call (`self.wait` runs
up to 25 minutes in the owner's sessions) has NO open block: nothing can be
appended, and beats are skipped. The stream then shows no Pi-side activity at
all, and downstream first-token windows that key on "any delta event" abort the
turn (observed: 4 aborts at 80–89 s on 2026-12-13, the router's 90 s
first-token window). The heartbeat's protection is therefore unavailable in
exactly the case with the longest legitimate silence.

## Decision Drivers

- The longest legitimate silence must survive downstream inactivity
  detectors without failing over to another model (turn loss mid-work).
- The user must see that the turn is waiting, so the wait can be aborted
  deliberately instead of dying silently.
- The delivered message content changes must stay minimal and attributable;
  bridge-generated text must not leak into later prompts as the model's own
  thinking.
- The heartbeat's existing rules (ADR-0030) stay intact: disabled at
  `heartbeatIntervalMs: 0`, silence without a tool call is never masked.

## Options Considered

1. **Do nothing, rely on the downstream timeout** — the status quo: lost 4 of
   22 waits on 2026-12-13; rejected.
2. **Open an empty text block and emit an empty `text_delta`** — flips the
   first-token window on event type, but the user still sees nothing while
   the turn waits, and the delivered message gains an empty text block.
3. **Open a thinking block with one visible keep-alive line** — flips the
   window, is visible and abortable, and keeps the change to one line per
   silent phase; chosen.

## Decision

When a heartbeat beat is due (a tool call is active, the stream is open, the
configured interval of silence has passed) and the turn has no open content
block, the bridge opens a thinking block and emits one visible keep-alive line:

> `Vibe tool call still running; keeping the stream alive.`

Later beats in the same phase append empty deltas to that block, as in
ADR-0030. The gate's other rules (disabled at `heartbeatIntervalMs: 0`,
silence with no tool in progress is never masked) are unchanged. Eligibility
is re-checked at emit time: a beat never lands after the tool phase ended.
The synthetic block ends before the model's own thinking, so the indicator
stays a standalone line, and the indicator block is dropped when assistant
history is rendered into a later prompt — Vibe never sees it as the model's
own thinking.

With `debug` on, the provider records every beat and the indicator as a
content-free `ev: "heartbeat"` entry (`kind` `indicator` or `beat`, plus the
ACP session id) in the bridge debug log, so the effect can be counted from
the logs; the indicator wording is never written there.

## Consequences

- The delivered message of such a turn gains a thinking block with one
  indicator line — a content change the owner can see; turns whose model emits
  text or thinking before the tool call are unchanged (empty deltas change no
  content, ADR-0030).
- A `thinking_delta` flips downstream first-token windows to their stall
  window on event type, not payload (confirmed with the router session), so
  the turn survives as long as the tool call legitimately runs.
- The user sees the wait in the transcript and can abort it deliberately
  instead of losing the turn to an inactivity abort.
- The indicator is bridge-generated text attributed to the model's message;
  ADR-0010's imitated-tool-call scan reads `text` blocks only, so the
  synthetic thinking block cannot trigger the corrective retry.
- The wording is an implementation constant, not a promise to downstream
  consumers; nothing may parse it.
