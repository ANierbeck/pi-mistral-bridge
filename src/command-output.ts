/**
 * Headless output of the user-invoked diagnostics commands (ADR-0025).
 *
 * Print and RPC modes have no UI, so a `/mistral-bridge.doctor` or
 * `/mistral-bridge.models` report goes to stdout. This is the only stdout writer
 * in `src/`; the ADR-0013 static guard exempts this file. It runs only when the
 * user invokes a command, never on the runtime path (AGENTS.md §15).
 */
export function writeCommandOutput(text: string): void {
  process.stdout.write(text);
}
