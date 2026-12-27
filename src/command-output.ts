/**
 * Headless output of the user-invoked diagnostics commands (ADR-0025, ADR-0037).
 *
 * Only print/json mode has no UI (`hasUI: false`), so a `/mistral-bridge.doctor`
 * or `/mistral-bridge.models` report is written to `process.stdout` there, which
 * Pi redirects to stderr in non-interactive modes (ADR-0037); TUI and RPC modes
 * show it via `ui.notify` (src/commands.ts). This is the only stdout writer in
 * `src/`; the static guard in `test/error-log.test.ts` exempts this file. It
 * runs only when the user invokes a command, never on the runtime path
 * (AGENTS.md §15).
 */
export function writeCommandOutput(text: string): void {
  process.stdout.write(text);
}
