# Vibe 3.2.10 permission-surface research

Date: 2027-01-01. Scope: source inspection only; no real vibe-acp 3.2.10
session, no prompts and no Mistral allowance consumed.

## Artifact

- Wheel: `/tmp/mv3210/mistral_vibe-3.2.10.whl`.
- SHA-256: `fed0907688b040904047c503f76bbfc149ae48c8d09b9761db8e17cbceb963bb`.
- Installed host version during this research: `vibe-acp 3.2.3` (uv tool
  `mistral-vibe v3.2.3`). The upgrade is a separate planned step.
- Extracted sources: `/tmp/mv3210/extracted/`.

## Findings

1. **A new allow-once optionId reuses the allow-once kind.**
   `vibe/acp/utils.py:33-42` defines
   `ALLOW_ONCE_OUTSIDE_WORKSPACE = "allow_once_outside_workspace"` beside
   `ALLOW_ONCE = "allow_once"`. `utils.py:85-98` builds the outside-path
   options as `allow_once_outside_workspace` with kind `allow_once` plus
   `reject_once`; plain `allow_once` is not in that list.
2. **The new option widens scope.** `utils.py:49-59` maps the new optionId to
   `ApprovalDecisionType.APPROVE`.
   `vibe/app_server/approvals/gate.py:1147-1152` defines the corresponding
   scope with `"allowOutsideDefaultScope": True`.
3. **Permission requests carry more call shape.**
   `vibe/acp/agent.py:1851-1866` states and implements that title, kind,
   locations and input are carried on every permission request; main-session
   content/status handling differs from subagent calls. The exact emitter line
   for `_meta.tool_name` still needs to be pinned before the characterization
   test is treated as wire evidence.
4. **The current bridge has a kind fallback.**
   `src/acp-client.ts:1636-1640` and `src/ask-vibe.ts:241-247` first match
   optionId and then kind. With the 3.2.10 outside-path option list, an
   automatic allow can therefore select `allow_once_outside_workspace`.

## Consequences for the bridge

- Automatic allow/reject selection must use exact optionIds and fail closed
  with `cancelled` when the exact option is absent (Proposed ADR-0044).
- Request-carried read calls must be tested against ADR-0014's existing
  allowlist: all reported locations absolute, allowed and not denied; missing,
  relative, outside or foreign-name calls fail closed.
- A green characterization of the existing request fallback is evidence that
  no production read-path change is needed; it is not a reason to invent one.
- These are source findings, not runtime verification. The final black-box run
  remains a separate owner-approved step.
