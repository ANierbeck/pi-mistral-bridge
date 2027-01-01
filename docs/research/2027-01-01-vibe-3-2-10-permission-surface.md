# Vibe 3.2.10 permission-surface research

Date: 2027-01-01. Scope: source inspection only; no real vibe-acp 3.2.10
session, no prompts and no Mistral allowance consumed.

## Artifact

- Wheel: `/tmp/mv3210/mistral_vibe-3.2.10.whl`.
- SHA-256: `fed0907688b040904047c503f76bbfc149ae48c8d09b9761db8e17cbceb963bb`.
- Installed host version during this research: `vibe-acp 3.2.3` (uv tool
  `mistral-vibe v3.2.3`). Upgraded afterwards, on 2027-01-01, to
  `vibe-acp 3.2.10` (`agent-client-protocol` 1.1.0,
  `mistralai-vibe-harness` 0.1.55); the installed `vibe/acp/utils.py` lines
  25-100 are identical to the wheel's.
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
   content/status handling differs from subagent calls.
   `_meta.tool_name` is emitted by `vibe/acp/session_updates.py:917-927`
   (`_tool_meta`, which maps `file_system.read_file` to `read_file`), used by
   `permission_tool_call` (`session_updates.py:447-472`). Read locations carry
   the resolved path.
4. **The current bridge has a kind fallback.**
   `src/acp-client.ts:1636-1640` and `src/ask-vibe.ts:241-247` first match
   optionId and then kind. With the 3.2.10 outside-path option list, an
   automatic allow can therefore select `allow_once_outside_workspace`.

5. **Outside-workspace reads are offered no plain `allow_once`.**
   `mistralai-vibe-harness` 0.1.55 (the 3.2.10 dependency),
   `runtime/tools/sandbox.py:74`, lists `file_system.read_file` among the file
   tools with an outside-default-scope path. ADR-0014's allowlist is about
   exactly such reads.

6. **The recorded read location can differ from the file that is read.**
   `vibe/acp/session_updates.py` `_resolved_path` takes `Path(value)` of the
   raw model argument, joins it to the session cwd and resolves it, without
   expanding `~`: `~/x` is recorded as `<cwd>/~/x`, and `~/../y/x` loses the
   `~` altogether. `mistralai-vibe-harness` 0.1.55,
   `sandbox_helpers/path_policy.py` `resolve_outside_default_scope_path`, does
   expand `~` and `~/` and reads `<home>/x` once approved. The permission
   request's `toolCall.locations` carries the resolved path. So a recorded
   location under `<allowed>` does not prove that the file read is under
   `<allowed>`.

## Consequences for the bridge

- Automatic allow/reject selection must use exact optionIds and fail closed
  with `cancelled` when the exact option is absent (Proposed ADR-0044). The one
  exception is an ADR-0014 allowlisted read, which may take
  `allow_once_outside_workspace` (finding 5, controller decision 2027-01-01).
  In AskVibe mode a session grant without `allow_once` on offer shows the
  dialog, and a headless request that cannot be allowed is answered
  `reject_once` when that is offered (owner decision 2027-01-01).
- Request-carried locations must pass the allowlist in addition to the recorded
  ones, and the outside option needs them (finding 6, ADR-0044).
- Request-carried read calls must be tested against ADR-0014's existing
  allowlist: all reported locations absolute, allowed and not denied; missing,
  relative, outside or foreign-name calls fail closed.
- A green characterization of the existing request fallback is evidence that
  no production read-path change is needed; it is not a reason to invent one.
- These are source findings, not runtime verification. The final black-box run
  remains a separate owner-approved step.
