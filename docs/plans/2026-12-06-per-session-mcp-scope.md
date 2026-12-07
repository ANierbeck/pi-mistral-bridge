# Per-session MCP tool scope and no-tools visibility

## Status

done — 2026-12-06. Work items A and B merged via PR #38 (`769d852`) with
a shared listener; the owner changed decision 1 to one listener per
session (2026-12-06). Work item C (one loopback listener per scope,
branch `feat/listener-per-scope`, PR #39) is implemented and verified:
C1–C5 green, full gates green, and the owner-approved run 7 against
real vibe-acp 3.1.4 (2026-12-06, two prompts) confirmed per-session tool
isolation with two concurrent sessions — see
docs/research/2026-12-06-two-concurrent-sessions-spike.md. PR #39 is merged
(merge commit `94f941f`); nothing remains.
Decision record: ADR-0018 (Accepted 2026-12-06).

Update 2026-12-06 (review minors, `docs/plans/2026-12-06-review-minors-listener-lifecycle.md`):
in provider mode the default scope is never handed to Vibe, so the provider
now closes its idle listener right after creating the bridge
(`McpBridge.closeDefaultScope()`); session scopes are unchanged, and no
ADR-0018 decision changes. AskVibe mode does not use the bridge at all.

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
   `VIBE_MCP_SERVERS` entry is removed — Vibe's env layer overrides
   same-named ACP `mcpServers` entries whole, so the entry would
   replace every per-session scope (ADR-0018 decision 3).

Work item B — visibility (no behaviour change for valid turns):

4. When a turn arrives with an empty Pi tool list in a session that had
   tools before, record a content-free entry with category
   `provider-no-tools` and severity `warning` in the error log only, with no
   UI notification (ADR-0013; Open decision 4). The message
   is constant text. It carries no prompts, tool names or arguments.

Answered by the router peer (2026-12-06, verified against its own code,
origin/main 7e8a933): no retry, re-dispatch, follow-up or fallback path
rebuilds a bridge request without the original `context.tools` — every
candidate request flows through one `tryStream` → `hostStreamSimple` path
that reuses the unchanged context. The tool-less requests observed by the
bridge are the router's own by-design sub-calls (delegation, bulk_read,
worker_step), built as a single user message with no tools; via the
bulk_reader candidate group a mistral-bridge model can serve them, and
they can run while a main turn is parked — overwriting the provider-wide
shared tool list. That closes the causal chain for work item A.
Correlation details and counts: the addendum of 2026-12-06 in
docs/research/2026-12-03-provider-zero-tool-turns.md.

## Open decisions

1. **Shared listener or one listener per session.** Owner decision
   (2026-12-06): **one listener per session** — each scope binds its own
   `127.0.0.1` random port with its own token; closing the scope closes
   its listener. Replaces the controller's first choice (shared listener
   with per-token scopes, merged in PR #38); implemented by work item C. Verified against real vibe-acp 3.1.4
   (owner-approved run, 2026-12-06, one prompt): the model sees and calls a
   tool served only through a per-session `session/new` scope — see
   docs/research/2026-12-06-per-session-scope-spike.md. Two concurrent
   sessions in one real Vibe process are verified by the owner-approved
   run 7 (2026-12-06); bridge-side isolation is covered by unit tests.
2. **Environment server.** Decided (code review, 2026-12-06): remove the
   spawn-time `VIBE_MCP_SERVERS` entry — Vibe's env layer overrides
   same-named ACP `mcpServers` entries whole, so the entry would
   replace every per-session scope. The `VIBE_ENABLED_TOOLS` name
   gating is unchanged (ADR-0018 decision 3).
3. **Severity of `provider-no-tools`.** Decided (controller, 2026-12-06;
   superseded by decision 4): `error`, through the existing ADR-0013 anomaly sink and `ctx.ui.notify`
   path (rate-limited), so the owner actually sees it in the UI. A first
   turn with no tools in a session never fires it.
4. **Auxiliary tool-less calls** (compaction, titles) are legitimate. They
   must not trigger the record. It fires only when the same session had
   tools and the new turn has none. Owner confirmed (2026-12-06),
   superseding decision 3: the anomaly severity is downgraded to `warning`
   because legitimate auxiliary empty-tools turns are indistinguishable
   from a real symptom; revert to `error` if a real symptom is ever
   observed.

## Verified against

- Work item C: branch `feat/listener-per-scope` at `e9836a8` plus the
  uncommitted PR-review fixes (2026-12-06); work items A/B: repo `main`
  at `eefc16f` (v0.2.0), branch `fix/per-session-mcp-scope`.
- vibe-acp 3.1.4 (`vibe-acp --version`). Pi 1.8.0 (`pi --version`).
- Code lines read: `src/provider.ts` (`streamSimple`, `runTurn` with
  `setTools`, `createResources`, `onBatch`); `src/mcp-bridge.ts`
  (`createMcpBridge`, `currentTools`, `setTools`, `handleCallTool`);
  `src/acp-client.ts` (`newSession` with `mcpServers`, pool `get` by alias);
  `src/vibe-protocol.ts` (`buildProviderProcessEnv`, `VIBE_MCP_SERVERS`).
- Two concurrent sessions per process verified against real vibe-acp
  3.1.4 (owner-approved run 7, 2026-12-06:
  docs/research/2026-12-06-two-concurrent-sessions-spike.md);
  single-session honouring of the per-session `session/new` scope:
  docs/research/2026-12-06-per-session-scope-spike.md.

## Work item C — one listener per scope (owner decision 1)

Each `BridgeScope` gets its own HTTP server on `127.0.0.1:0` and its own
token. A request is authorised only against the token of the scope that
owns the port (constant-time compare, no scan across scopes), so a valid
token of scope A is rejected with `401` on scope B's port. `openScope()`
becomes async (it awaits `listen`); `scope.close()` closes the scope state
immediately and then its listener, so a closed scope's port refuses new
connections. `bridge.close()` closes every scope and awaits every listener.
An `openScope()` racing `bridge.close()` closes its fresh listener and
rejects; no listener outlives the bridge (AGENTS.md §15).

- [x] C1 (`test/mcp-bridge.test.ts`): two scopes have different ports;
  scope A's token on scope B's port gets `401`.
- [x] C2: after `scope.close()` a new request to its port fails to connect;
  other scopes keep serving.
- [x] C3: `openScope()` started before `bridge.close()` resolves rejects with
  `bridge closed: cannot open a new scope` and leaves no listening port.
- [x] C4: `bridge.close()` closes every scope's listener.
- [x] C5: provider tests updated to the async `openScope()` and to
  "closed scope refuses connections" where they asserted `401` for a
  closed scope's token.

## Tasks (red first, AGENTS.md §4)

Each test must be observed RED before the code change:

- [x] T1 (`test/mcp-bridge.test.ts`): two scopes on one bridge. Scope B
  `setTools([])` leaves scope A's `tools/list` and `tools/call` of `read_file`
  working. RED: `TypeError: bridge.openScope is not a function`
  (test/mcp-bridge.test.ts:637).
- [x] T2 (`test/mcp-bridge.test.ts`): a parked call from scope A reaches only
  scope A's batch handler. RED: same `openScope is not a function`
  (test/mcp-bridge.test.ts:671).
- [x] T3 (`test/mcp-bridge.test.ts`): an unknown token gets `401`; a closed
  scope's token gets `401`. RED: same (test/mcp-bridge.test.ts:703).
- [x] T4 (`test/provider.test.ts`): with two ACP sessions in one fake process,
  a turn with `tools: []` on session B does not change session A's tool list.
  RED: token-equality failure, both `session/new` records carried the same
  token (test/provider.test.ts:3172).
- [x] T5 (`test/provider.test.ts`): a turn with no tools after a turn with
  tools in the same session records `provider-no-tools` (content-free,
  severity `warning`, no `ui.notify`, decision 4); a first turn with no tools does not. RED: no
  `provider-no-tools` record existed yet (ENOENT, test/provider.test.ts:3235).
- [x] Implement T1–T5 until green; then full gates (all green, see
  Verification).

## Verification

- Gates (worktree, before commit): `npx tsc --noEmit`, `npm run lint`,
  `npm run format:check`, `npx vitest run`, `npm run test:coverage` with the
  thresholds in `vitest.config.ts` unchanged, `npm run build`.
- Run (2026-12-06, worktree at `c246f90`, uncommitted implementation): all
  green — `tsc` clean; `lint` 0 errors (1 pre-existing warning,
  `src/index.ts:158`); `format:check` clean; `vitest run` 426/426 in 13
  files; coverage green with thresholds unchanged; `build` green.
- No real `vibe-acp` runs (AGENTS.md §4). The ACP side uses the in-process
  fake agent; the MCP side uses a real client on loopback.
- Real vibe-acp run (owner-approved, 2026-12-06, one prompt, worktree at
  `4d22cbc`): no `VIBE_MCP_SERVERS` entry at spawn, bridge server only via
  the per-session `session/new` entry — the model saw and called the
  bridge's tool through the scope, the turn completed normally, no
  orphaned process. Evidence and cost:
  docs/research/2026-12-06-per-session-scope-spike.md.
- Real vibe-acp run 7 (owner-approved, 2026-12-06, two prompts): two
  concurrent sessions in one process, each scope served only its own
  session's tool, `unauthorizedRequests=0`, both scopes' ports
  distinct. Evidence and cost:
  docs/research/2026-12-06-two-concurrent-sessions-spike.md.
- Debug logs are scanned content-free (ADR-0013).
