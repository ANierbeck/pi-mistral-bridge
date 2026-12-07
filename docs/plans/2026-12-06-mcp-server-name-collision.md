# Same-name MCP servers collide across ACP sessions in one Vibe process

## Status

done — 2026-12-06 (corrected 2026-12-07). The fix "unique server name per
session" (Work item D, ADR-0019 Accepted) is merged in PR #39 (merge commit
`94f941f`) and was verified end-to-end by the owner-approved real run 7
(PASS: both scopes called only their own tool, `unauthorizedRequests=0`;
docs/research/2026-12-06-two-concurrent-sessions-spike.md). The release
block named in the original Problem is lifted. Solution step 2 (local
reproduction of the mechanism without allowance) was not done; run 7
verifies the fix, not the mechanism (see Verified against).
Related: ADR-0018 (accepted), plan `2026-12-06-per-session-mcp-scope.md`,
research `docs/research/2026-12-06-two-concurrent-sessions-spike.md`.

## Problem

With ADR-0018 every ACP session gets its own MCP scope, but every
`session/new` names its server entry the same (`pi`, the bridge server name).
Real vibe-acp 3.1.4, one process, two sessions with the same server name and
different URL/token (spike runs 1 and 2): the session created FIRST lost its
tool calls. Vibe emitted the `tool_call`, but no MCP request reached the
bridge (no `parked`, no `unknown_tool`, `unauthorizedRequests=0`). The second
session worked.

Mechanism (read from the installed Vibe source, 3.1.4; paths relative to
`site-packages/vibe`; not yet proven by a run):

- One `MCPAuthenticationService` exists per process
  (`app_server/_runtime.py:1200`) and keeps its state keyed by server NAME:
  `_fingerprints` etc. (`app_server/_mcp_auth.py:91-96`).
- Binding a server with a known name but different URL/headers overwrites the
  fingerprint (last binder wins) and advances the descriptor/connection
  generation (`_install_fingerprint`, `_mcp_auth.py:173-183`).
- A call from the earlier session resolves its authorization reference;
  `_resolve_locked` returns "required/invalid" because the reference's
  fingerprint/descriptor revision no longer matches
  (`_mcp_auth.py:288-299`), and the registry returns before any HTTP request
  (`core/tools/mcp/registry.py:455-470`). This matches "tool_call, no
  request, no 401".

Why it matters in normal use, not only for parallel sessions: finished ACP
sessions stay open until their key is rebuilt or the provider is disposed
(`src/provider.ts`, no eviction). Any call with another session key (a
sessionless auxiliary request, a second Pi session) opens a second session
with the same server name. When the main session continues afterwards (delta
turn), its tool calls fail.

Run 3 (unique names `pi1`/`pi2`, glob `pi*_pi__*`) produced no `tool_call` at
all in either session. Cause unknown: the published name is
`<alias>_<tool>` (`core/tools/mcp/tools.py:161`) and the glob matches it by
`fnmatch`, so the filter does not explain it. The bridge did not log
`initialize`/`tools/list` yet, so it is open whether Vibe connected at all.

Release impact (as written when the problem was found): `0.2.0` used the
env-level server (one shared server, no name collision) and is not affected;
`main` since PR #38 was affected and must not have been released until this
was fixed or mitigated (AGENTS.md §1: the owner decides). Resolved: the fix
is merged in PR #39 (see Status).

## Solution

Work in order; every step ends with a stop-and-decide gate.

1. **Make it observable (no allowance).** Content-free MCP request logging in
   the bridge: per-scope label, `mcp_request` (rpc method, tool name),
   `tools_listed` (count), unauthorized reason (`missing`/`mismatch`/`closed`),
   and a provider `session_scope` event linking ACP session id to scope label
   (ADR-0013). Red-first tests. Dispatched; result committed on the PR #39
   branch.
2. **Reproduce without allowance where possible.** Check whether the
   mechanism can be shown with a local fake MCP server and the Vibe
   `MCPAuthenticationService` in isolation (Python, no model call, no network
   beyond loopback). If it reproduces, that proves the root cause cheaply and
   gives a regression check for future Vibe versions. Result goes to
   `docs/research/`.
3. **Choose the fix** (Open decision 1) and write a Proposed ADR for it
   (amends ADR-0007 and/or ADR-0018; accepted ADRs are not edited, §12).
4. **Implement red-first** per the chosen option; unit tests against the
   in-process fake agent.
5. **One owner-approved real verification run** (2 prompts, owner budget):
   two concurrent sessions in one process, each calls its own tool; plus a
   sequential case (session A, then B, then A again) because that is the
   common failure path.

## Open decisions

1. **Fix strategy.** Options, recommendation first:
   - **Unique server name per ACP session** (e.g. `pi_<n>`), gating glob
     covering all of them. Smallest change, keeps the shared process. Depends
     on Vibe keeping state strictly per name, and run 3 is unexplained, so it
     needs step 1/2 evidence first. The glob must stay as strict as today
     (ADR-0006/0015/0016: only the bridge's own tools); prefix match on a
     reserved prefix, not a bare `*`.
   - **One vibe-acp process per ACP session.** Strongest isolation (all
     process-wide state separate), independent of Vibe internals. Costs one
     process start and memory per session and changes ADR-0007 (one process
     per model alias). Idle shutdown already exists in the pool.
   - **At most one live ACP session per process** (close the previous one when
     a new key arrives). Cheap, but a returning main session must rebuild its
     whole history (ADR-0003 cost), and truly concurrent sessions still
     collide. Rejected as primary fix; possible interim mitigation.
   Controller recommendation: unique names if step 1/2 confirm the name-keyed
   state and explain run 3; otherwise process-per-session.
   **Resolved (2026-12-06):** unique server name per ACP session, ADR-0019
   (Accepted); verified by run 7.
2. **Interim mitigation for `main`.** Whether to ship the "one live session
   per process" mitigation (or revert PR #38's env removal) before the real
   fix, if a release is wanted earlier. Owner decision.
   **Resolved:** moot, no interim mitigation was shipped; the real fix
   (decision 1) is merged in PR #39.
3. **Allowance for step 5.** Needs a new owner go with budget (6 prompts are
   already spent on this topic).
   **Resolved (2026-12-06):** the owner approved run 7 (2 prompts, 64,887
   tokens); it passed. The sequential case (session A, B, A again) named in
   step 5 was not run separately.

## Verified against

- Repo: branch `feat/listener-per-scope` at `e9836a8` (PR #39), `main` at
  `769d852`; vibe-acp 3.1.4.
- Checked by reading: `app_server/_mcp_auth.py:173-183` and `:288-299`,
  `core/tools/mcp/registry.py:455-470` (controller); the remaining line
  references come from a scout report and were not re-read.
- Still not verified: that the name-keyed mechanism is the exact cause
  (run 7 verifies the fix end-to-end, not the mechanism); why run 3
  produced no tool call; the exact failure text Vibe reports for the lost
  call; whether the registry (`core/tools/manager.py:136`) is per session.
- Work item D: implemented on top of `9ca33f9`; verified by unit tests
  against the in-process fake agent and by the owner-approved real run 7
  (2026-12-06, PASS — see Status;
  docs/research/2026-12-06-two-concurrent-sessions-spike.md).

## Work item D — unique server name per session (ADR-0019)

Implements Open decision 1, first option (Solution steps 3 and 4).

> Note 2026-12-06: the first version used hyphenated names (`pi-1`). Vibe
> normalizes server names in tool display names (`[^A-Za-z0-9_$]` → `_`), so
> `pi-1` is published as `pi_1_pi__*` and the hyphenated glob never matched
> (real runs 4 and 6: zero tool calls). Names are now `<family>_<label>`;
> see ADR-0019 "Update 2026-12-06" and the research doc, "Run 6".

- [x] `sessionMcpServerName(family, label)` → `<family>_<label>`
  (`src/vibe-protocol.ts`); `buildEnabledToolsGlobs(family)` now yields
  `["<family>_[0-9]*_pi__*", "read_file"]`. The spawn-time server name stays
  the family `pi`.
- [x] `AcpSession.mcpServerName` holds the session's own name; tool-call
  mapping and the provider-mode permission bridge use it instead of the
  process-level name (`src/acp-client.ts`).
- [x] `runRebuild` names each `session/new` server
  `sessionMcpServerName(bridge.serverName, scope.label)`; the `session_scope`
  debug event carries `mcpServer` (`src/provider.ts`).
- [x] Red-first unit tests: `test/vibe-protocol.test.ts` (name and glob),
  `test/acp-client.test.ts` (two sessions `pi_1` / `pi_2` on one process:
  mapping and `allow_once` / `reject_once` per session),
  `test/provider.test.ts` (distinct `pi_<n>` per `session/new`, new name on
  rebuild; `session_scope.mcpServer`).
- [x] Proposed ADR-0019; `spikes/verify-two-sessions.ts` uses `pi_1` / `pi_2`
  with spawn family `pi` (not run).
- [x] One owner-approved real run (Solution step 5): two sessions `pi_1` /
  `pi_2` in one process — run 7, PASS (2 prompts; research doc, "Run 7").
