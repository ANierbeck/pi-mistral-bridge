# ADR-0016: Provider read allowlist limited to the `read_file` builtin

## Status

Proposed (2026-12-03). Amends [0014](0014-provider-mode-read-path-allowlist.md)
and narrows a limitation documented in
[0015](0015-normalized-allowlist-matching-and-deny-list-hardening.md).

## Context

ADR-0014 lets a provider-mode `session/request_permission` receive
`allow_once` for a read when every reported location lies under an allowed
prefix and none under a denied prefix. Its title and text are about Vibe's
`read_file` builtin (ADR-0011), but the shipped check
(`isAllowedProviderRead`, `src/acp-client.ts`) only looks at
`kind === "read"`. ADR-0015 recorded this as an accepted limitation: "Any tool
call reporting `kind === "read"` qualifies, not only the `read_file` builtin;
Vibe's own tool gating keeps foreign tools from reaching a permission
request."

The code review of the ADR-0014 implementation (minor finding 6) asked to
close that gap. The tool name is already available: `ToolCallInfo.toolName` is
taken from the tool call's `_meta.tool_name`, and the one enabled builtin is
`PROVIDER_ENABLED_BUILTIN_TOOLS` (`src/vibe-protocol.ts`). Relying on Vibe's
gating alone leaves the bridge's own check weaker than its documented intent.

## Decision

1. `isAllowedProviderRead` additionally requires the reported tool name to be
   one of `PROVIDER_ENABLED_BUILTIN_TOOLS` (today only `read_file`). A tool
   call with `kind === "read"` and a missing, non-string or different tool
   name is not allowed (fail closed); the permission request is answered
   `reject_once` and the anomaly is recorded like any other rejection
   (ADR-0006, ADR-0013).
2. All other ADR-0014/0015 rules (path allowlist, deny list, normalized
   matching, `allow_once` only) are unchanged.
3. The ADR-0015 limitation "any tool call reporting `kind === "read"`
   qualifies" no longer applies.

## Consequences

- A foreign tool that reports `kind === "read"` can no longer obtain
  `allow_once` through the read allowlist, independent of Vibe's own gating.
- If Vibe stops reporting `_meta.tool_name` for `read_file`, reads fall back to
  `reject_once` plus an anomaly instead of being silently allowed; the visible
  anomaly is the signal to re-verify the ACP surface (AGENTS.md §10, §16).
- Adding a further read-only builtin to `PROVIDER_ENABLED_BUILTIN_TOOLS`
  automatically makes it eligible for the allowlist; that is a deliberate,
  reviewed change to the constant.
