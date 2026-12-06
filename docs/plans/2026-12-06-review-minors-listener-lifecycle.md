# Review minors: listener lifecycle (F4, F8, F9, S5)

## Status

done — 2026-12-07. Branch `fix/review-minors-0-3-0` (PR #42), based on
`origin/main` at `94f941f`. Sibling plans:
[log hygiene](2026-12-06-review-minors-log-hygiene.md),
[test hardening](2026-12-06-review-minors-test-hardening.md).
Measurements: [docs/research/2026-12-07-review-minors-measurements.md](../research/2026-12-07-review-minors-measurements.md).

## Problem

The review of the 0.3.0 candidate and the Sourcery review of PR #42 found
four defects around the bridge's listeners and the lazy creation of the
provider's resources: an oversized request body drained without bound, an
idle default-scope listener that stays open for the provider's lifetime, a
misleading glob that is not documented, and a creation race that can
dereference a missing bridge or install a stale pool. Orphaned listeners and
children are forbidden (AGENTS.md §15). The owner decided that every Minor is
fixed now (AGENTS.md §7).

## Solution

| # | Where | Finding | Fix |
|---|-------|---------|-----|
| F4 | `handleRequest` 413 branch | the body of an oversized request was drained unbounded until Node's `requestTimeout` | answer 413, drain for `OVERSIZE_DRAIN_GRACE_MS` (1 s), then destroy the request (`Connection: close` was measured and rejected) |
| F8 | default scope in provider mode | its listener stays open, never handed to Vibe | new `McpBridge.closeDefaultScope()`, called by the provider right after bridge creation |
| F9 | `src/vibe-protocol.ts` `buildEnabledToolsGlobs` | glob `<family>_[0-9]*_pi__*` also matches a user server named like `pi_1` | explanatory comment and a note in the two-sessions research doc (not in ADR-0019) |
| S5 | `src/provider.ts` `createResources` | after `await createBridge(...)` and the new `await closeDefaultScope()` a concurrent `openSession()`/`dispose()` could null `this.bridge`/`this.pool`, then `bridgeServer()` dereferenced null, or a stale pool was installed | the bridge stays in a local; a `resourcesGeneration` counter (bumped by `disposeResources`) is checked after each await; a stale run closes its own bridge, installs nothing and rejects with `AcpClientError('protocol', …)` |

The task list is under "Tasks" below, after Verified against.

## Open decisions

None. F8 was decided during implementation:

- Evidence: in provider mode the default scope's `url` is never read;
  `bridgeServer()` passes the bridge's name/url/token to the pool, which uses
  only the name (`buildEnabledToolsEnvValue`) and the token (log redaction);
  sessions get their own scope (`provider.ts` `session/new`). AskVibe never
  creates a bridge. ADR-0018 decision 5 only requires that closing a scope
  closes its listener and closing the bridge closes all, so closing an unused
  scope early contradicts nothing. `url`/`token` stay readable.
- F9 is not exploitable: permission requests for non-session tool calls are
  rejected (ADR-0006).
- S5: a stale creation fails the caller's turn with a protocol error instead
  of silently handing it the new session's resources; the next turn builds
  fresh resources (tested). A failing `closeDefaultScope()` closes the bridge
  before the error propagates.

## Verified against

- `origin/main` at `94f941f` (merge of PR #39), then the branch HEAD of PR #42.
  Code read: `src/mcp-bridge.ts`, `src/provider.ts`, `src/vibe-protocol.ts`,
  `test/mcp-bridge.test.ts`, `test/provider.test.ts`.
- ADR-0006, ADR-0007, ADR-0018, ADR-0019 (Accepted, not edited).
- Not verified against a real `vibe-acp` (no paid run for this batch).

## Tasks

- [x] F4 red test, fix
- [x] F8 investigate; implement
- [x] F9 comment, research note
- [x] S5 red test (gate on `createBridge` and on `closeDefaultScope`), fix
- [x] README, CHANGELOG, design/plan pointers
- [x] Gates: tsc, lint, format:check, vitest, coverage, build
