# Plan — diagnostics commands and warning routing (2026-11-28)

## Status

Done — implemented and merged via PR #49 on 2026-12-07; ADR-0025 accepted
2026-12-22.

Original design record for external PR #23 (ADR-0025, renumbered from 0011);
implemented via PR #49. Scope: make the bridge's state readable from inside Pi
and stop warnings from painting over the TUI.

## Problem

The bridge reports problems as `process.stderr` lines. Under the TUI that write
corrupts a frame and never reaches the transcript, so a user with an empty model
picker cannot tell "Vibe is not signed in" from "wrong config" from "provider
name collision" without restarting with `"debug": true`.

## Solution

1. ~~`src/notify.ts` — `createSessionNotifier()`~~: dropped during the rebase
   onto main. Warnings use main's ADR-0013 sink (`errors-<pid>.jsonl` plus
   `ctx.ui.notify` through `setUi`); no runtime stderr (AGENTS.md §15).
2. `src/index.ts` — the provider, the AskVibe pool and `ModelCatalog` use main's
   error sink (`errors.sink`), which reaches the UI through `setUi` on
   `session_start` / `session_shutdown`, so a failed background refresh is
   visible in the UI.
3. `src/models.ts` — `DiscoveryOutcome` + `lastDiscovery` getter, recorded for
   every attempt (initial discovery and background refresh). An abort caused by
   `dispose()` is not recorded. A discovery result is published before the
   catalog commits it, so a throwing `onModels` is retried by the next
   discovery.
4. `src/commands.ts` — `/mistral-bridge.doctor` and
   `/mistral-bridge.models [refresh]`. Report: provider, `vibe-acp` command,
   config files (present/absent), timeouts, `ask_vibe`/debug state, models with
   aliases, discovery outcome, remediation hint. Output goes to
   `ctx.ui.notify` when `hasUI`, stdout otherwise; every untrusted field is
   stripped of terminal control characters and `Bearer` values are redacted.
   Commands are registered in both the normal and the provider-name-collision
   branch.
5. Tests: `test/commands.test.ts` (report builder, channel selection, refresh,
   collision, sanitation), `test/models.test.ts`
   (`lastDiscovery`, publish-before-commit retry, dispose abort),
   `test/index.test.ts` (command registration, refresh
   anomaly reaching the UI).
6. Docs: README "Commands" + troubleshooting, CHANGELOG, ADR-0025.

## Non-goals

- No new config keys, no network access, no change to discovery semantics.
- The doctor does not read the Vibe credential store (AGENTS.md §14).

## Open decisions

None recorded. The warning-channel change during the rebase is recorded in
ADR-0025.

## Verified against

Status verified against PR #49 (merged 2026-12-07) and origin/main 579abad;
tool versions were not re-checked for this status-only update. Original gate
list:

`npm run typecheck`, `node scripts/lint.ts`, `node scripts/format.ts`,
`npx vitest run`, `npm run build`.
