# 0018 — Per-ACP-session MCP tool scope (amends ADR-0002)

## Status

Accepted — 2026-12-06.

## Context

ADR-0002 hands Pi's tools to Vibe through a loopback MCP bridge, and states
that per Pi session the bridge creates an ACP session whose `mcpServers`
point at it. The implementation does not keep that state per session:

- `src/provider.ts` (`runTurn`) calls `bridge.setTools(...)` before every
  prompt. There is one `McpBridge` per provider (`createResources`), and its
  `currentTools` is a single mutable list (`src/mcp-bridge.ts`, `setTools`).
- One Vibe process exists per model alias (ADR-0007) and hosts several ACP
  sessions. The bridge's `turn` counter, parked-call map, resolved-call cache
  and batch handler are shared by all of them as well.
- `onBatch` (`src/provider.ts`) attributes a parked batch to the first live
  prompt it finds, because MCP calls carry no ACP session id.

Consequence observed in the debug logs of 2026-12-03 and 2026-12-06: a turn
that arrives with an empty Pi tool list (retry after an empty response, an
automatic follow-up, or any auxiliary request routed to the same provider)
replaces the list for every session in the process. The model then sees no
Pi tools, falls back to Vibe's own builtins, and the bridge correctly rejects
those (ADR-0006). In session `96040`, 7 of 10 turns had `tools_updated 0`;
the other 3 had 32 tools. See `docs/research/2026-12-03-provider-zero-tool-turns.md`.

## Decision

1. **Each ACP session gets its own MCP scope.** A scope has its own bearer
   token, its own Pi tool list, its own turn counter, parked-call map,
   resolved-call cache and batch handler. A scope is opened when the ACP
   session is created and closed with it.
2. **Batches route to their own session.** A batch from a scope is delivered
   only to that session's live turn. The cross-session "first live prompt"
   lookup is removed.
3. **No environment-level MCP server entry.** The spawn-time
   `VIBE_MCP_SERVERS` entry (ADR-0007) is removed: Vibe's env layer
   overrides same-named ACP `mcpServers` entries whole
   (`WithUnionMerge`, `vibe_schema.py:1068-1072`), so the entry would
   replace every per-session scope. Scopes are reached only through
   `session/new`; the `VIBE_ENABLED_TOOLS` name gating (ADR-0006) is
   unchanged.
4. **Unknown tokens stay rejected** with `401` (existing behaviour).
5. **One loopback listener per scope.** Each scope binds its own HTTP
   listener on `127.0.0.1` with a random port and its own random bearer
   token, and accepts only that token. A token of one scope is rejected
   with `401` on another scope's port. Closing a scope closes its
   listener; closing the bridge closes every listener.
6. The process model of ADR-0007 (one process per model alias) is unchanged.

## Consequences

- An auxiliary turn with no tools can no longer remove the tools of a running
  turn, and no session can see another session's tool list. Least privilege
  holds per session.
- More state per session (one token, one scope object, one loopback
  port). Scopes and their listeners are torn down on session end and on
  provider dispose, so no orphaned state or open port remains
  (AGENTS.md §15).
- Isolation is enforced at the port as well as the token: a session can
  only reach its own listener, and a closed session's port refuses new
  connections instead of answering them.
- Relies on Vibe honouring the per-session `mcpServers` of `session/new` for
  tool calls of that session in a process that also hosts other sessions.
  Verified against real vibe-acp 3.1.4 on 2026-12-06 (owner-approved paid
  run, one prompt): with no env-level entry, the model sees and calls a
  bridge tool served only through a per-session scope — see
  docs/research/2026-12-06-per-session-scope-spike.md. Two concurrent
  sessions in one process remain unverified against real Vibe; the
  bridge-side isolation is covered by unit tests. Tracked as open decision 1
  in the plan.

## Alternatives considered

- **Keep the last non-empty tool list.** Rejected: an auxiliary call without
  tools would inherit tools it must not see (least privilege).
- **Merge the lists of all sessions.** Rejected: it leaks tools across
  sessions and leaves the race in place.
- **One shared listener with per-token scopes.** Implemented first and
  merged (PR #38); replaced by decision 5 on the owner's decision. It saves
  one port per session, but every token is checked against one shared
  endpoint and a closed scope's token is still answered (with `401`).

## Related

- Amends the state model of [ADR-0002](0002-provider-mode-pi-owns-the-agent-loop.md).
  Keeps the principles of ADR-0002 (Pi owns the loop, Pi executes every tool).
- Relies on [ADR-0007](0007-process-model-and-env-based-configuration.md)
  (process per model) without changing it.
- Plan: `docs/plans/2026-12-06-per-session-mcp-scope.md`.
