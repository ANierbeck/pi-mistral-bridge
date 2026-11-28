# 0013 — Bridge anomalies go to a content-free log and Pi's UI, not stderr

## Status

Proposed (2026-11-28).

## Context

ADR-0006 and ADR-0010 require the bridge to report anomalies and failures,
and AGENTS §15 says debug logs are written only when `debug` is enabled.
In practice the anomaly and warning messages are written with
`process.stderr.write` when no sink is injected, and production injects
none. On the owner's Pi installation these lines appear in the input area,
cannot be copied, and are in no file, so the owner cannot later see what
happened. Plan `docs/plans/2026-11-28-anomaly-log-and-ui-notify.md` describes
the code paths.

## Decision Drivers

- An anomaly must be reviewable after the fact without re-running the turn.
- Pi's TUI must not be written to from outside its public API.
- The log must not carry prompts, tool arguments, tool results or workspace
  content (AGENTS §8, §15).

## Options Considered

1. **Keep stderr.** No change; the input-area symptom stays.
2. **Anomaly log only when `debug: true`.** Respects the §15 rule as written,
   but the problems the owner is investigating happen with `debug: false`,
   so the log would be missing exactly when needed.
3. **Always-on content-free anomaly log plus `ctx.ui.notify`.** Anomaly
   records carry a fixed category and message text, no payloads. The UI
   gets a notification where a UI exists. Full debug logs stay under
   `debug: true`.

## Decision

Option 3, proposed. Every anomaly and warning of the bridge is:

- appended to `~/.pi/agent/logs/mistral-bridge/anomalies-<pid>.jsonl` with
  `t`, a fixed `category`, a sanitised `message`, and optional numeric
  counters; and
- shown through `ctx.ui.notify` when a UI context exists.

No code in `src/` writes to `process.stderr` on the runtime path. This
amends AGENTS §15 for the anomaly records only: the content-free anomaly
file is written regardless of `debug`. Full request and response logging
remains gated by `debug`.

## Consequences

- One more file per Pi process. Files are not deleted by the bridge (as with
  the per-process debug logs); retention is a separate decision.
- Notifications need rate limiting so that a storm of late waves does not
  flood the UI. Details are in the plan.
- Messages are sanitised at the source. Error text is reduced to the error
  class name and a fixed category, so no payload can enter the anomaly file.
- Once accepted, AGENTS §15 needs a matching edit in a commit (rules live in
  AGENTS.md, §2); this ADR does not edit AGENTS.md itself.

## Open Questions

- Whether `notify` levels differ per category (see plan, open decisions).
- Whether the anomaly file should be on by default in release builds or only
  in a shipped default flag (`anomalyLog: true`). The owner decides before
  acceptance.
