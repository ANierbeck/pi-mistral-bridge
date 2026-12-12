# Vibe builtin tool visibility in provider mode

**Date:** 2026-12-12 - **Verified against:** vibe-acp 3.2.1 (installed wheel), mistral-vibe v3.2.3 (GitHub source), bridge commit f3438c9.

## Findings

1. The model-facing tool list has three classes on the unified harness:
   - **Rust-mapped builtins** (`bash`, `edit`, `write_file`, `read_file`, `skill`, `process.*`): definitions are ALWAYS registered with the model. `_rust_tool_modes` (`vibe/app_server/_runtime.py:3920`) maps the Python catalogue onto approval modes (`allow`/`ask`/`deny`); a catalogue gap only sets `deny` - it never removes the definition.
   - **Python catalogue tools** (`ask_user_question`, `web_search`, `web_fetch`, `grep`, `todo`, `task`): filtered out of the catalogue by `VIBE_ENABLED_TOOLS` and therefore NOT visible to the model (same mechanism as `NON_INTERACTIVE_DISABLED_TOOLS`, `vibe/acp/agent.py:220`).
   - **Agent/subagent/self builtins**: outside `RUST_BUILTIN_TOOL_SOURCES` (`vibe/app_server/_unified_permissions.py:144`); calls arrive as `session/request_permission` and are rejected by the bridge (AGENTS.md section 15).
2. `RUST_BUILTIN_TOOL_SOURCES` is byte-identical between the installed 3.2.1 and the v3.2.3 GitHub source; the 3.2.3 additions (native `web_search`, hardened `web_fetch`) are Python catalogue tools and stay hidden by the existing `VIBE_ENABLED_TOOLS` gate.
3. Conclusion: there is no sanctioned mechanism to hide Rust builtin DEFINITIONS from the model - the visibility of `bash` etc. is an upstream property of the unified harness. The bridge-side levers are the prompt guidance (`PROVIDER_TOOL_GUIDANCE`) and the immediate rejection + anomaly log; a hide mechanism would be a Mistral-side feature request.

## Not checked
- The Rust core's own tool registration (no Rust source in the wheel; behaviour inferred from the Python mode layer and the paid-run evidence in ADR-0006/0011).
