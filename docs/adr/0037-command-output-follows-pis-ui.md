# 0037 — Command output follows Pi's UI; RPC mode has one

## Status

Accepted (2026-12-27).

## Context

[ADR-0025](0025-diagnostics-commands-and-warning-routing.md) decides where the
output of `/mistral-bridge.doctor` and `/mistral-bridge.models` goes. Its
decision rule is `ctx.ui.notify` when `ctx.hasUI`, the stdout writer
otherwise. Its text also describes which run modes fall on which side, and
that description is wrong in two ways:

- It names print **and RPC** mode as the modes without a UI ("print/RPC mode",
  "print/RPC (`hasUI: false`)").
- It says the output of those modes goes to stdout.

Observed with Pi 1.12.0 on 2026-12-27, with a throw-away extension command that
reports `ctx.hasUI`, calls `ctx.ui.notify` and calls `process.stdout.write`:

| Run mode | `ctx.hasUI` | `ctx.ui.notify` | `process.stdout.write` |
|---|---|---|---|
| RPC (`--mode rpc`) | `true` | a `notify` UI request on stdout | arrives on **stderr** |
| print (`-p`) | `false` | no visible output | arrives on **stderr** |
| JSON (`--mode json`) | `false` | no visible output | arrives on **stderr** |

The interactive TUI was not part of this run; that it has a UI is Pi's
documented behaviour and not in question here.

The full run, with the lines each mode printed and the Pi sources the
reasons rest on, is kept in
[docs/research/2026-12-27-command-output-by-mode.md](../research/2026-12-27-command-output-by-mode.md).
In print and JSON mode the `notify` call produced no visible line on either
stream.

The reason for the last column is Pi, not the bridge: in every non-interactive
mode Pi redirects `process.stdout.write` to stderr (`takeOverStdout()`,
`dist/core/output-guard.js`), so that its own protocol or answer is the only
thing on stdout.

The code of the bridge already follows the decision rule, so RPC mode shows the
reports through `ui.notify`. Only the description is wrong.

## Decision Drivers

- The record must say what a user of each mode sees.
- Accepted ADRs are not edited (AGENTS.md §12).
- A report must not corrupt the JSON event stream or the RPC protocol.

## Options Considered

1. **Correct the description, keep the behaviour** — the report stays readable
   in a terminal (stderr is shown), and stdout stays clean for Pi. Cost: in
   print mode, redirecting stdout does not capture the report; `2>&1` or `2>`
   does.
2. **Write past Pi's redirect to file descriptor 1** — the report would be on
   stdout in print mode, but would break the event stream in JSON mode unless
   the bridge told the modes apart, which the public extension API gives no
   sanctioned way to rely on for this.

## Decision

Option 1. ADR-0025's decision rule stands. Its description of the modes is
replaced by this:

- TUI and RPC mode have a UI: both commands answer through `ctx.ui.notify`.
- Print and JSON mode have none: both commands write to `process.stdout`, which
  Pi delivers on stderr.
- This write happens only when the user invokes a command. It is not a
  runtime-path write in the sense of ADR-0013 and AGENTS.md §15.

No code behaviour changes. User documentation and code comments that say the
report appears on stdout are corrected.

## Consequences

- A script that runs a diagnostics command headlessly has to read stderr.
- The bridge depends on Pi's redirect for where the text ends up, not for
  whether it is written. A Pi version that stops redirecting moves the report to
  stdout; re-check this table when Pi's print or JSON mode changes.
