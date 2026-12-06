# Per-session MCP tool scope and no-tools visibility

## Status

proposed — 2026-12-06. Owner approved the analysis direction (diagnosis in
chat, 2026-12-06) and asked for implementation; the design choices in
"Open decisions" are the controller's recommendation, pending owner review.
Decision record: ADR-0018 (Proposed).

## Problem

Provider-mode turns sometimes reach the bridge with an empty Pi tool list.
The model then cannot run Pi's `bash`, `edit`, or `write`, and the user sees
work stall, for example a worktree checkout that cannot run.

Evidence (content-free, debug logs, 2026-12-03 and 2026-12-06):

- Session `96040`: 7 of 10 turns with `tools_updated 0`; the other 3 with 32.
- The bridge only mirrors what Pi passes (`src/provider.ts` `runTurn` →
  `bridge.setTools`). The empty list comes in with the turn.
- Cause in the bridge: one `McpBridge` per provider, one shared
  `currentTools`, one shared turn counter and batch handler, while one Vibe
  process hosts several ACP sessions (ADR-0007).
- The bridge then correctly rejects Vibe's own builtins (ADR-0006), which
  shows up as `permission-anomaly` in the error log.

## Solution

Work item A — per-session scope (ADR-0018):

1. `src/mcp-bridge.ts`: move the per-session state (tools, turn counter,
   parked and resolved calls, batch handler) into a scope object. Expose
   `openScope()` returning `{ url, token, setTools, onBatch, deliverResults, close }`.
   The HTTP listener resolves the bearer token to a scope. Keep the existing
   `McpBridge` surface working for current callers and tests.
2. `src/provider.ts`: open one scope per ACP session at `session/new`
   (`provider.ts`, `proc.newSession`). Use that scope for `setTools`,
   `deliverResults` and batch routing. Route `onBatch` to the owning session
   only. Close the scope with the session and in `disposeResources`.
3. `src/vibe-protocol.ts` / `buildProviderProcessEnv`: the spawn-time
   `VIBE_MCP_SERVERS` entry points at a scope with an empty tool list.

Work item B — visibility (no behaviour change for valid turns):

4. When a turn arrives with an empty Pi tool list in a session that had
   tools before, record a content-free error entry with category
   `provider-no-tools` and show it via `ctx.ui.notify` (ADR-0013). The message
   is constant text. It carries no prompts, tool names or arguments.

Out of this repo (question to the router peer, not changed here): whether
retry and follow-up dispatches forward the original `context.tools`. The
router does not modify requests; it only calls the bridge.

## Open decisions

1. **Shared listener or one listener per session.** Recommended: shared
   listener with per-token scopes (one port). Fallback: one listener per
   session, if the shared one proves awkward. Verification with the real
   `vibe-acp` needs owner go and a prompt budget (AGENTS.md §4).
2. **Environment server.** Recommended: keep `VIBE_MCP_SERVERS` but with an
   empty tool list, so the Vibe-side name gating (`VIBE_ENABLED_TOOLS`) is
   unchanged. Alternative: remove the entry. Check with Vibe before changing.
3. **Severity of `provider-no-tools`.** Recommended: `warning` (the turn
   still runs; it just lacks tools). Alternative: `error`.
4. **Auxiliary tool-less calls** (compaction, titles) are legitimate. They
   must not trigger the warning. The warning fires only when the same session
   had tools and the new turn has none. Owner to confirm this rule.

## Tasks (red first, AGENTS.md §4)

Each test must be observed RED before the code change:

- [ ] T1 (`test/mcp-bridge.test.ts`): two scopes on one bridge. Scope B
  `setTools([])` leaves scope A's `tools/list` and `tools/call` of `read_file`
  working. RED: no scope API yet.
- [ ] T2 (`test/mcp-bridge.test.ts`): a parked call from scope A reaches only
  scope A's batch handler.
- [ ] T3 (`test/mcp-bridge.test.ts`): an unknown token gets `401`; a closed
  scope's token gets `401`.
- [ ] T4 (`test/provider.test.ts`): with two ACP sessions in one fake process,
  a turn with `tools: []` on session B does not change session A's tool list.
- [ ] T5 (`test/provider.test.ts`): a turn with no tools after a turn with
  tools in the same session records `provider-no-tools` (content-free) and
  calls `ui.notify`; a first turn with no tools does not.
- [ ] Implement T1–T5 until green; then full gates.

## Verification

- Gates (worktree, before commit): `npx tsc --noEmit`, `npm run lint`,
  `npm run format:check`, `npx vitest run`, `npm run test:coverage` with the
  thresholds in `vitest.config.ts` unchanged, `npm run build`.
- No real `vibe-acp` runs (AGENTS.md §4). The ACP side uses the in-process
  fake agent; the MCP side uses a real client on loopback.
- After merge and owner go: one owner-approved real provider-mode check with a
  stated prompt budget, to confirm Vibe uses the per-session scope with two
  sessions in one process (open decision 1).
- Debug logs are scanned content-free (ADR-0013).

## Verified against

- Repo `main` at `eefc16f` (v0.2.0), branch `fix/per-session-mcp-scope`.
- vibe-acp 3.1.4 (`vibe-acp --version`). Pi 1.8.0 (`pi --version`).
- Code lines read: `src/provider.ts` (`streamSimple`, `runTurn` with
  `setTools`, `createResources`, `onBatch`); `src/mcp-bridge.ts`
  (`createMcpBridge`, `currentTools`, `setTools`, `handleCallTool`);
  `src/acp-client.ts` (`newSession` with `mcpServers`, pool `get` by alias);
  `src/vibe-protocol.ts` (`buildProviderProcessEnv`, `VIBE_MCP_SERVERS`).
- Not verified: Vibe's behaviour with several sessions per process (open
  decision 1). Stated as not checked.
