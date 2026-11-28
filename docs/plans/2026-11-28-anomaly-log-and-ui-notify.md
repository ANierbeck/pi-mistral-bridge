# Bridge anomalies: content-free log and Pi UI instead of stderr

## Status

Proposed (2026-11-28). Owner agreed to the direction; the decision on
always-on logging versus debug-only is recorded in ADR-0013 (Proposed).

## Problem

Anomalies and warnings are written with `process.stderr.write` in four
places when no sink is injected, and production injects no sink:

- `src/provider.ts:1143` (`anomaly()`: late MCP batches dropped, `onResponse`
  callback failed, `consumeLoop failed`, `emitBatch on an ended stream`)
- `src/acp-client.ts:798` (`defaultAnomalySink`: permission anomalies,
  `allow_always` downgrades)
- `src/index.ts:182` (discovery warnings) and `src/config.ts:255`
  (unknown-key warnings)

Consequences observed by the owner on 2026-11-28:

- The messages appear in the Pi input area, where they cannot be copied.
- They are in no file. `debug: false` (the shipped default) writes nothing,
  and even with `debug: true` the anomalies are not in
  `mcp-bridge-<pid>.jsonl`. Searching the session files and the bridge logs
  for the owner's reports found no matching text.
- The owner cannot tell afterwards which anomaly happened when.

## Solution

1. Route every anomaly and warning through one sink that the bridge owns:
   a content-free JSONL file `~/.pi/agent/logs/mistral-bridge/anomalies-<pid>.jsonl`
   with `t`, `category`, `message` and optional numeric counters. No prompts,
   tool arguments, tool results, paths from the workspace or error payloads.
2. Also show the anomaly through Pi's public `ctx.ui.notify(message, level)`
   where a UI context exists (AGENTS §6, `docs/extensions.md`). Without a UI
   (print mode, subagents) only the file is written.
3. Remove the direct `process.stderr.write` calls from `src/`. The sink
   functions stay as injection points for tests.
4. Sanitise messages at the source: `consumeLoop failed: ${String(error)}`
   can carry arbitrary text. The sink keeps the error class name and a fixed
   category; the full text stays out of the file.

Red-first (AGENTS §4): tests written against the current code first. They
assert that (a) no `process.stderr` write happens in provider mode when no
sink is injected, (b) an anomaly produces one line in the anomaly log with
category and no payload fields, (c) `ctx.ui.notify` is called when a UI is
present and not called without one.

## Open decisions

- **Always-on file or debug-only file.** AGENTS §15 says debug logs are
  written only when `debug` is enabled. The anomaly file would be always
  on. This needs ADR-0013 (Proposed); the owner decides.
- **Notification level** per category (`warning` for dropped batches,
  `error` for consumer failures) and whether `notify` is rate-limited
  (a storm of late waves must not flood the UI).
- **Retention.** Per-process files are never deleted (as the per-process
  debug logs). Size cap or rotation is a separate decision.

## Verified against

- `main` at `dda295e` (PR #24 merged, 0.1.4 released)
- Call sites checked by grep: `src/provider.ts`, `src/acp-client.ts`,
  `src/index.ts`, `src/config.ts` (see Problem)
- Pi API: `docs/extensions.md` in `@earendil-works/pi-coding-agent` 1.7.0
  (`ctx.ui.notify`)
- Not checked: how Pi renders stderr from an extension in the TUI
  (the owner's report is the only evidence for the input-area symptom)
