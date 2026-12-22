# Bridge errors: always-on error log and Pi UI instead of stderr

## Status

Done (2026-12-03). Owner decided (2026-11-28): error records are always on,
in their own file, separate from debug logs; default level `error`. Recorded in
ADR-0013 (Accepted 2026-11-28). Implemented and merged via PR #27 on 2026-12-03.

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

1. **Error log, always on.** Every anomaly, warning and error goes to
   `~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl`, with `t`, a fixed
   `category`, a sanitised `message`, and optional numeric counters. No
   prompts, tool arguments, tool results, workspace paths or error payloads.
   The file name follows the per-process convention of
   `debugLogFileName` (`errors-<pid>.jsonl`, no sequence number).
2. **Debug stays separate.** `debug: true` keeps writing the existing
   `mcp-bridge-*`, `vibe-acp-*` and `model-discovery-*` files. Nothing from
   the debug files is copied into the error file.
3. **Pi UI.** Errors call Pi's public `ctx.ui.notify(message, "error")`
   where a UI context exists (AGENTS §6, `docs/extensions.md`). Warnings go
   to the error file only. Without a UI (print mode, subagents) only the
   file is written.
4. **Remove the direct `process.stderr.write` calls from `src/`.** The sink
   functions stay as injection points for tests.
5. **Sanitise at the source.** `consumeLoop failed: ${String(error)}` can carry
   arbitrary text. The sink keeps the error class name and a fixed category;
   the full text stays out of the file.

Red-first (AGENTS §4): tests written against the current code first. They
assert that (a) no `process.stderr` write happens on the runtime path when
no sink is injected, (b) an error produces one line in `errors-<pid>.jsonl`
with category and no payload fields, with `debug: false`, (c) an error calls
`ctx.ui.notify` with level `error` when a UI is present and does not call it
without one, and (d) a warning writes to the file and does not notify.

## Open decisions

- **Notify rate limit**: how many notifications per minute, so that a storm
  of late waves does not flood the UI. Proposal: at most one notification per
  category per 60 s, the rest are counted in the file.
- **Retention**: per-process files are never deleted (as the per-process
  debug logs). Size cap or rotation is a separate decision.

## Verified against

- `main` at `678b5fa` (PR #25 merged; PR #24 released 0.1.4 at `dda295e`)
- Call sites checked by grep: `src/provider.ts`, `src/acp-client.ts`,
  `src/index.ts`, `src/config.ts` (see Problem)
- Pi API: `docs/extensions.md` in `@earendil-works/pi-coding-agent` 1.7.0
  (`ctx.ui.notify`)
- Not checked: how Pi renders stderr from an extension in the TUI (the
  owner's report is the only evidence for the input-area symptom)
