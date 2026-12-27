# Command output by run mode: Pi 1.12.0 measurement

Checked on 2026-12-27 against Pi 1.12.0 (the installed binary, and the
`@earendil-works/pi-coding-agent` 1.12.0 devDependency in `node_modules`),
bridge commit `3286e4a`. Measurement behind
[ADR-0037](../adr/0037-command-output-follows-pis-ui.md). TUI (interactive
mode) was **not** measured. No model was called: `/probe` is an extension
command, and no provider was registered.

## Setup

- Throw-away extension `probe.ts` (below), in a fresh `mktemp -d` directory
  outside the repository. It is not committed.
- Each run: `pi --no-extensions -e probe.ts <mode args>` with
  `NODE_OPTIONS` unset, `PI_CODING_AGENT_DIR` pointing at a temporary agent
  directory, `PI_OFFLINE=1` and `PI_SKIP_VERSION_CHECK=1`. The real Pi config
  and sessions were not touched.
- stdout and stderr were captured to separate files. Stdin was `/dev/null`,
  except for RPC, which received one `prompt` line with message `/probe` and
  then waited 4 s before stdin closed.
- Pi started without any model and printed the same warning in all three
  modes (see below). It did not block on it.

```ts
// Throw-away measurement probe (ADR-0037). Not committed.
export default function (pi) {
  pi.registerCommand("probe", {
    description: "ADR-0037 measurement probe",
    handler: async (_args, ctx) => {
      ctx.ui.notify(`PROBE-NOTIFY hasUI=${ctx.hasUI}`, "info");
      process.stdout.write(`PROBE-WRITE hasUI=${ctx.hasUI}\n`);
    },
  });
}
```

## Observed lines

Trimmed: paths are elided, and the request id of the RPC UI request is elided.

Print mode (`pi -p "/probe"`), exit 0:

- stdout: no lines.
- stderr: `PROBE-WRITE hasUI=false`
- `PROBE-NOTIFY` appeared on neither stream.

JSON mode (`pi --mode json "/probe"`), exit 0:

- stdout: one line, the session header (`{"type":"session","version":3,...}`).
  No event for the command.
- stderr: `PROBE-WRITE hasUI=false`
- `PROBE-NOTIFY` appeared on neither stream.

RPC mode (`pi --mode rpc`, one `prompt` line with `/probe`), exit 0:

- stdout: `{"type":"extension_ui_request","method":"notify","message":"PROBE-NOTIFY hasUI=true","notifyType":"info"}`
- stdout: `{"id":"1","type":"response","command":"prompt","success":true,"data":{"disposition":"handled"}}`
- stderr: `PROBE-WRITE hasUI=true`

Warning on stderr in all three modes, because no model is configured:

- `Warning: No models available. Use /login to log into a provider via OAuth or API key. See:`

## Comparison with ADR-0037

- The `hasUI` column and the stdout/stderr placement match the ADR's table.
- The ADR marked the print and JSON `ctx.ui.notify` cells "not exercised".
  They are now observed: `notify` is called and produces no visible line on
  either stream. The ADR's decision is not affected. The bridge routes to the
  stdout writer when `hasUI` is false and never calls `notify` in those modes
  (`src/commands.ts`, `emit`).
- No observation contradicts the ADR.

## Pi sources (1.12.0, `node_modules/@earendil-works/pi-coding-agent/dist`)

- `main.js:577-580`: `shouldTakeOverStdout` is `appMode !== "interactive"`
  (minus plain runtime metadata commands), and `takeOverStdout()` is called at
  line 579. So every non-interactive mode takes stdout over.
- `core/output-guard.js:38-50`: `takeOverStdout()` replaces
  `process.stdout.write` with a writer to `process.stderr`. `writeRawStdout`
  (line 67) is the path Pi's own protocol uses to reach the real stdout.
- `modes/rpc/rpc-mode.js:25`: RPC mode calls `takeOverStdout()` as well.
  `rpc-mode.js:30` writes protocol lines through `writeRawStdout`.
  `rpc-mode.js:92` is `notify(message, type)`, which emits the
  `extension_ui_request` with `method: "notify"` seen above.
- `modes/print-mode.js:64` (JSON events), `:107` (session header) and `:129`
  (text answer) use `writeRawStdout`. Those are the lines that reach stdout;
  an extension's own `process.stdout.write` does not.

## Not measured

- TUI (interactive mode). The ADR's statement that TUI has a UI rests on Pi's
  documented behaviour, not on this run.
- Pi versions other than 1.12.0.
- A real model turn. None was started.
