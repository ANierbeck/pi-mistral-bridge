# 0019 — Unique MCP server name per ACP session (amends ADR-0007 and ADR-0018)

## Status

Accepted — 2026-12-06. Owner-approved; verified end-to-end by the owner-approved real run 7 (PASS; docs/research/2026-12-06-two-concurrent-sessions-spike.md).

## Context

ADR-0018 gives every ACP session its own MCP scope (listener, token, tool
list). Several ACP sessions share one `vibe-acp` process per model alias
(ADR-0007), and every session's `session/new` entry used the same server
name (`pi`).

vibe-acp 3.1.4 keeps MCP auth state per **process**, keyed by server
**name**: `app_server/_mcp_auth.py` stores `_fingerprints[name]`, and the
last session to bind a name wins. `_resolve_locked` returns `"invalid"` for a
stale reference, so the earlier session's tool calls fail before any HTTP
request reaches its scope. The fingerprint already covers name, URL and auth
(`_server_fingerprint`), so a distinct name is the only lever that gives each
session its own entry. Tool names published by Vibe are `<server>_<tool>`
(`core/tools/mcp/tools.py:161`); the `_meta.tool_name` display form is
`mcp_<server>.<tool>`.

Analysis and evidence: `docs/plans/2026-12-06-mcp-server-name-collision.md`
and `docs/research/2026-12-06-two-concurrent-sessions-spike.md`.

### Update 2026-12-06: Vibe normalizes server names

Real runs 4 and 6 (hyphenated names `pi-1` / `pi-2`) showed zero tool calls:
Vibe builds a tool's display name as
`_normalize_identifier(f"{server.name}_{remote_name}")`
(`mistralai_vibe_local_harness/vibe/_mcp_naming.py::_display_names`, Vibe
3.1.4), which maps every character outside `[A-Za-z0-9_$]` to `_`. Server
`pi-1` therefore publishes `pi_1_pi__echo_a`, and `VIBE_ENABLED_TOOLS`
(`_mcp_models.py::MCPToolFilter.allows`) matches that normalized name, so the
hyphenated glob could never match. The group name is normalized the same way
(`mcp_pi_1`). Server names built from `[A-Za-z0-9_$]` only are unchanged by
normalization, hence the underscore below.

## Decision

1. **Each ACP session's MCP server is named `<family>_<scope label>`**
   (`sessionMcpServerName` in `src/vibe-protocol.ts`). The family is the
   bridge's server name (`pi`, `DEFAULT_MCP_SERVER_NAME`); the scope label is the
   per-bridge sequence number of the session's ADR-0018 scope, so a rebuild
   gets a new name.
2. **The spawn-time family drives the `VIBE_ENABLED_TOOLS` glob**
   `<family>_[0-9]*_pi__*` (then `read_file`, ADR-0011). Only the bridge's
   own `pi__` tools of family servers match (ADR-0006 gating intent).
3. **Tool-call and permission mapping use the session's own name**: a
   `tool_call` maps to a Pi tool, and a `session/request_permission` is
   answered `allow_once`, only when `_meta.tool_name` starts with
   `mcp_<session name>.pi__`. A `pi__` tool of another session's server on
   the same process is rejected and logged like any other non-bridge tool.

This amends the naming rule of ADR-0007 (the process env names one server
family, not one server) and ADR-0018 (`session/new` carries the
per-session name).

## Consequences

- Concurrent and sequential sessions on one process no longer overwrite each
  other's MCP auth state, provided Vibe keeps that state strictly per name
  (confirmed by the owner-approved real run 7, PASS; see docs/research/2026-12-06-two-concurrent-sessions-spike.md).
- A user-configured Vibe MCP server whose name is `<family>_<digits…>`
  (`pi_1`, `pi_2`, …) would match the glob and could collide with a
  bridge session name. Documented risk; the family is not user-configurable
  today.
- fnmatch cannot express "digits only": the glob admits any name whose
  character after the family underscore is a digit.
- The debug event `session_scope` carries the session's server name
  (content-free).

## Alternatives considered

- **One `vibe-acp` process per ACP session.** Isolates all process-wide
  state independent of Vibe internals, but changes the ADR-0007 process
  model and costs one process start and its memory per session.
- **At most one live ACP session per process.** Cheap, but a returning
  session must rebuild its whole history (ADR-0003 cost), and truly
  concurrent sessions still collide.

## Related

- Amends [ADR-0007](0007-process-model-and-env-based-configuration.md)
  (naming rule of the process env).
- Amends [ADR-0018](0018-per-session-mcp-tool-scope.md) (`session/new`
  server name).
- Plan: `docs/plans/2026-12-06-mcp-server-name-collision.md`.
