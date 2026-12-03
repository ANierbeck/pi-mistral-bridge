# ADR-0015: Normalized matching and deny-list hardening for the provider read allowlist

## Status

Proposed (2026-12-03). Amends [0014](0014-provider-mode-read-path-allowlist.md).

## Context

ADR-0014 (Accepted 2026-12-03) lets a provider-mode `session/request_permission`
for a `kind === "read"` tool call receive `allow_once` when every reported
location lies under a configured allowed prefix and none under a denied
prefix. The first code review of the implementation (subagent review run
`5b6b8dd7`, 2026-12-03, artifact
`5b6b8dd7-4769-454f-b95a-06883e8cea80_reviewer_output.md`) found that the
shipped comparison in `src/acp-client.ts` (`isUnderPathPrefix`) is raw string
prefix matching:

- A location such as `<piAgentDir>/skills/../auth.json` starts with the
  allowed `…/skills/` prefix and does not lexically match any denied prefix,
  so it would receive `allow_once` — a deny-list bypass that needs no
  filesystem write (`..` traversal). The controller verified this against
  `src/acp-client.ts:494-521` and `src/config.ts:197-207`.
- The fixed deny list in `src/config.ts` omits `<piAgentDir>/models.json`
  (AGENTS.md §6 names it Pi-owned; it can carry provider API keys) and does
  not cover a relocated `VIBE_HOME` (inherited by the Vibe process unchanged,
  `src/acp-client.ts:903-913`), where Vibe's credentials live.

ADR-0014 is immutable (AGENTS.md §12), so the correction is recorded in this
new ADR.

## Decision

1. Path matching in `isAllowedProviderRead` / `isUnderPathPrefix`
   (`src/acp-client.ts`) normalizes both sides with `path.posix.normalize`
   before comparison, and requires `location.path` to be absolute
   (`path.posix.isAbsolute`); non-absolute locations are rejected. This
   implements ADR-0014's "under a prefix" semantics: a path that reaches a
   denied location through `..` segments is treated as under that denied
   prefix.
2. The fixed deny list in `src/config.ts` (`providerDeniedReadPaths`)
   additionally contains `<piAgentDir>/models.json` and, when set and
   absolute or `~`-relative in the inherited environment, the expanded
   `VIBE_HOME`. The `~/.vibe` entry stays for the default installation.
   The builder is exported and environment-parameterized so tests do not
   mutate `process.env`.
3. Documented limitations (recorded in the README config row and the
   `isAllowedProviderRead` JSDoc; accepted risks, not open work):
   - Matching remains lexical; symlinks are not resolved. Planting a
     symlink inside an allowed prefix requires write access that the
     threat model already grants (the model holds Pi's unrestricted tools
     in provider mode, ADR-0002), so the symlink adds no capability.
   - Comparison is case-sensitive; on case-insensitive filesystems a widened
     allowlist could be matched with different letter case.
   - Any tool call reporting `kind === "read"` qualifies, not only the
     `read_file` builtin; Vibe's own tool gating keeps foreign tools from
     reaching a permission request.

## Consequences

- `..`-segment traversal cannot bypass the deny list: ADR-0014's invariant
  "the deny list can never be bypassed" holds as stated.
- Users who widen `providerAllowedReadPaths` (for example to `~/.pi` or
  `~`) keep the hardened safety net: `models.json` and a relocated Vibe
  home stay unreadable.
- A future `realpath`-based check would again be a new ADR.
