# Review minors of the 0.3.0 candidate (F2–F12)

## Status

in progress — 2026-12-06 (implementation done, gates pending). Branch `fix/review-minors-0-3-0`, based on
`origin/main` at `94f941f`. Config-related findings (F1, ...) are handled in
a separate plan/worktree and are not part of this one.

## Problem

An independent code review of the 0.3.0 candidate produced Minor findings.
The owner decided that all of them are fixed now (AGENTS.md §7, Boyscout
Rule). Each finding below was checked against the code at `94f941f` before
it was changed.

## Solution

One batch, red-first (AGENTS.md §4) where behaviour changes, hardening
temporary-mutation checks for test-only findings.

| # | Where | Finding | Fix |
|---|-------|---------|-----|
| F2 | `src/mcp-bridge.ts` `handleCallTool`, `handleRequest` | client-supplied tool name logged and echoed untruncated (up to 4 MiB); `unauthorized`/`authorized` log the raw `req.url` | log names via `loggedName()`, cap the echoed name, log only a bounded query-free path |
| F3 | `computeCallId`, README, CHANGELOG | the logged callId is a hash of the arguments (low-entropy args can be confirmed offline) | document truthfully, hashing unchanged |
| F4 | `handleRequest` 413 branch | the body of an oversized request is drained unbounded until Node's `requestTimeout` | answer 413 with `Connection: close`, bounded drain grace, then destroy the request |
| F5 | `src/provider.ts` `startTurn` last-resort catch | `String(error)` becomes a user-visible message | content-free message built from `errorNameOf` (ADR-0013) |
| F6 | `AcpDebugLog`, provider bridge logger, error sink | log files use the default umask but hold full prompts / tool I/O | files `0o600`, newly created log directory `0o700` |
| F8 | default scope in provider mode | listener stays open, never handed to Vibe | see Open decisions |
| F9 | `src/vibe-protocol.ts` `buildEnabledToolsGlobs` | glob `<family>_[0-9]*_pi__*` also matches a user server named like `pi_1` | explanatory comment + note in the research doc (not in ADR-0019) |
| F10 | `test/mcp-bridge.test.ts` | "checks Authorization BEFORE reading the body" asserted `pulled < total` (buffering dependent) | deterministic: gate promise / observable ordering |
| F11 | same file | test title claims a cross-scope check it does not do | title fixed (cross-scope is the next test) |
| F12 | same file | `'closed'` reason test orders by `sleep(30/30/50)` | wait on observable events (`vi.waitFor`) |

### Tasks

- [x] F2 red test, fix
- [x] F3 comment, README, CHANGELOG
- [x] F4 red test, fix
- [x] F5 red test, fix
- [x] F6 red tests, fix
- [x] F8 investigate; implement or document
- [x] F9 comment + research note
- [x] F10 hardening (mutation check)
- [x] F11 title
- [x] F12 hardening (mutation check)
- [x] CHANGELOG, README, design/plan pointers
- [ ] Gates: tsc, lint, format:check, vitest, coverage, build

## Open decisions

None open. F8 was decided during implementation (outcome below).

### Outcomes per finding (checked against `94f941f`)

- **F2** confirmed (`unknown_tool` log + echo used the raw name; the
  `unauthorized` / `authorized` events logged `req.url`). Fixed with
  `loggedName()` and a new `loggedPath()`. Red: three tests failed (answer 5175
  chars, url 5020 chars).
- **F3** confirmed as a documentation gap: `computeCallId` is a plain
  SHA-256; comment, README and CHANGELOG now say it is not a secret.
- **F4** confirmed. A first attempt with `Connection: close` was rejected:
  Node then drops the socket at once and a client still writing loses the
  413 to a reset (measured, flaky `EPIPE` in 2 of 12 runs). Final fix: keep
  the keep-alive semantics, drain for `OVERSIZE_DRAIN_GRACE_MS` (1 s), then
  destroy the request. Red: the socket stayed open (`still open`) against the
  unfixed code.
- **F5** confirmed (`String(error)` in the last-resort catch). Message is
  now `Mistral bridge internal error (<ErrorName>) — see the error log`;
  the raw text never reaches a user-visible field. Not routed through
  `classifyAcpError`, because its `protocol` kind passes the raw message
  through (deliberate for ACP failures, ADR-0002, wrong for this internal
  crash path). Red: message contained the raw text.
- **F6** confirmed. `ensureLogDir` / `appendLogLine` (`src/error-log.ts`)
  are used by `AcpDebugLog`, the provider's bridge logger and the error sink.
  Modes apply on creation only; nothing existing is chmod-ed. Red: dir
  `0755` instead of `0700` in three tests.
- **F8** implemented. Evidence: in provider mode the default scope's `url`
  is never read; `bridgeServer()` (`src/provider.ts`) passes the bridge's
  name/url/token to the pool, which uses only the name
  (`buildEnabledToolsEnvValue`) and the token (log redaction); sessions get
  their own scope (`provider.ts` `session/new`). AskVibe never creates a
  bridge. ADR-0018 decision 5 only requires that closing a scope closes its
  listener and closing the bridge closes all, so closing an unused scope early
  contradicts nothing. New API `McpBridge.closeDefaultScope()`, called by
  the provider right after bridge creation. `url`/`token` stay readable.
  Red: `closeDefaultScope is not a function`, and the provider's default
  port still accepted connections.
- **F9** confirmed, not exploitable (permission requests for non-session
  tool calls are rejected, ADR-0006). Comment at `buildEnabledToolsGlobs` and
  a section in the two-sessions research doc; ADR-0019 untouched.
- **F10/F11/F12** test hardening. F10 now keeps the request body
  incomplete until the 401 arrived (ordering, not buffering); mutation
  (draining the body before the auth check) turns it red. F12 waits on
  `scope_closed` / `unauthorized` events with `vi.waitFor` and a barrier
  request; mutation (reason `mismatch` for a closed scope) turns it red. F11
  is a title fix (the cross-scope check is the next test).

## Verified against

- `origin/main` at `94f941f` (merge of PR #39). Code read:
  `src/mcp-bridge.ts`, `src/provider.ts`, `src/acp-client.ts`,
  `src/error-log.ts`, `src/vibe-protocol.ts`, `test/mcp-bridge.test.ts`.
- ADR-0006, ADR-0007, ADR-0013, ADR-0018, ADR-0019 (Accepted, not edited).
- Not verified against a real `vibe-acp` (no paid run for this batch).
