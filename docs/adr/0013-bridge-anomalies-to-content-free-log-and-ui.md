# 0013 — Bridge error log always on, separate from debug; anomalies to Pi's UI, not stderr

## Status

Accepted (2026-11-28).

## Context

ADR-0006 and ADR-0010 require the bridge to report anomalies and failures,
and AGENTS §15 says debug logs are written only when `debug` is enabled.
In practice the anomaly and warning messages are written with
`process.stderr.write` when no sink is injected, and production injects
none. On the owner's Pi installation these lines appear in the input area,
cannot be copied, and are in no file, so the owner cannot later see what
happened. Plan `docs/plans/2026-11-28-anomaly-log-and-ui-notify.md` describes
the code paths.

The owner decided on 2026-11-28: error records are always on; debug is a
different thing and stays opt-in; the extension gets its own log file for
errors.

## Decision Drivers

- An error must be reviewable after the fact without re-running the turn.
- Errors must be recorded with the default configuration (`debug: false`),
  because that is the configuration in which they occur.
- Pi's TUI must not be written to from outside its public API.
- The error log must not carry prompts, tool arguments, tool results or
  workspace content (AGENTS §8, §15).

## Options Considered

1. **Keep stderr.** No change; the input-area symptom stays.
2. **Error log only when `debug: true`.** Respects §15 as written, but the
   problems under investigation happen with `debug: false`, so the log would
   be missing exactly when needed.
3. **Always-on error log in its own file, separate from debug logs, plus
   `ctx.ui.notify` for errors.** Error records carry a fixed category and
   message text, no payloads. Debug logs stay under `debug: true` in their
   own files.

## Decision

Option 3, proposed.

- **Default log level is `error`.** Every error and anomaly the bridge reports
  is appended to `~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl`,
  regardless of `debug`. Each record has `t`, a fixed `category`, a sanitised
  `message`, and optional numeric counters.
- **Debug logging is unchanged and separate.** Full request and response
  logging stays under `debug: true` in the existing `mcp-bridge-*`,
  `vibe-acp-*` and `model-discovery-*` files. Enabling debug does not
  change the error file, and the error file never contains debug content.
- **Pi UI.** Errors are also shown through `ctx.ui.notify(message, "error")`
  where a UI context exists. Warnings are written to the error file only.
- **No stderr on the runtime path.** No code in `src/` writes to
  `process.stderr` while the bridge runs.

This amends AGENTS §15 for error records only: the content-free error file is
written regardless of `debug`. Everything else in §15 stays as it is.

## Consequences

- One more file per Pi process. Files are not deleted by the bridge (as with
  the per-process debug logs); retention is a separate decision.
- UI notifications for errors need rate limiting so that a storm of late waves
  does not flood the UI. Details are in the plan.
- Messages are sanitised at the source. Error text is reduced to the error
  class name and a fixed category, so no payload can enter the error file.
- Once accepted, AGENTS §15 needs a matching edit in a commit (rules live in
  AGENTS.md, §2); this ADR does not edit AGENTS.md itself.

## Open Questions

- Rate limit and retention values for the notify path and the error file
  (see plan).
