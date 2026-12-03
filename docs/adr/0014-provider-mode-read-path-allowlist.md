# ADR-0014: Provider mode read-path allowlist for the `read_file` builtin

**Status:** Accepted 2026-12-03

## Context

ADR-0011 admits Vibe's read-only `read_file` builtin in provider mode (Vibe
resolves it itself), but the ADR-0006 permission callback only answers
`allow_once` for the bridge's own MCP tools — every other
`session/request_permission` gets `reject_once` plus an anomaly record.
Consequence: out-of-workspace reads (for example skill files under
`~/.pi/agent/...`) always fail in provider mode and surface as a red
`permission-anomaly` notification that looks like an attack but is routine
(docs/research/2026-12-03-provider-zero-tool-turns.md, open questions).

Owner decision 2026-12-03: allow out-of-workspace reads in provider mode
behind a path allowlist, scoped so credential-bearing files stay unreadable.

## Decision

In provider mode, a `session/request_permission` whose `toolCallId` resolves
to a read-only tool call (`kind === "read"`, i.e. the `read_file` builtin) is
answered `allow_once` — never `allow_always*` — when **all** of its locations
are under a configured allowed prefix and none is under a denied prefix.
Everything else is unchanged: `reject_once` + anomaly log, answered
immediately, never left pending (AGENTS.md §15).

- **Allowed prefixes:** new config key `providerAllowedReadPaths` (string
  array, absolute or `~`-relative; global `~/.pi/agent/mistral-bridge.json`
  plus project override `.pi/mistral-bridge.json`). Default:
  `<piAgentDir>/skills` and `<piAgentDir>/npm` — covers user skills and
  npm-installed package skills (e.g. pi-intercom).
- **Denied prefixes always win**, even if also configured as allowed:
  `<piAgentDir>/logs`, `<piAgentDir>/sessions`, `<piAgentDir>/mcp.json`,
  `<piAgentDir>/auth.json`, `<piAgentDir>/settings.json`, and all of
  `~/.vibe` (AGENTS.md §14: never read, copy or forward Vibe credentials).
- Only `kind === "read"` qualifies; write/exec kinds are never allowed.
- Allowed reads are debug-log-only: no anomaly, no error record (ADR-0013
  error records stay content-free). Rejections keep the ADR-0006 anomaly.
- AskVibe mode is unchanged (permissions go to Pi's UI, rejected headless).

## Consequences

- The bridge must track `kind` and `locations` of each `tool_call` session
  update (`ToolCallInfo` extension in `src/acp-client.ts`).
- A model in provider mode can read any file under the allowed prefixes; the
  deny list keeps MCP credentials, auth data, session transcripts and logs
  out of reach. Widening the allowlist is an explicit per-install config
  choice, not a default.
- The red anomaly notification disappears for allowed reads; genuinely
  unexpected permission requests still produce it.
