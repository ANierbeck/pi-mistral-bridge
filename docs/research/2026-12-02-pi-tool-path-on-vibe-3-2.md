# On Vibe 3.2.0 the model reaches Pi's tools only from `run_typescript`

Date: 2026-12-02 · Base `2b13a0a` · Feeds ADR-0016 and
`docs/plans/2026-12-02-pi-tool-guide.md`.

## Verified against

`vibe-acp` 3.2.0 (uv tool, Python 3.12, Linux), Pi 1.7.0, bridge 0.1.4.

## Findings

1. **MCP tools are programmatic only.** The local runtime builds every MCP
   tool group with `exposure="programmatic"`
   (`mistralai_vibe_local_harness/vibe/_host.py`, `_integration_tool_groups`).
   A request captured against a local fake completion endpoint listed these
   direct tools: `todo`, `unified_harness_scratchpad`, `cron`, `get_goal`,
   `create_goal`, `update_goal`, `search_tool_functions`, `run_typescript`,
   `wait`, `read_file`, `write_file`, `edit`, `bash`, `skill`. No `pi__` tool
   is among them; they are `tools.mcp_pi.pi__<name>` inside `run_typescript`.
2. **The model reaches for Vibe's `bash` first.** One real turn on
   `deepseek-v4-1-flash-1017`, prompt "How many lines does notes.txt have, and
   what is its second line?": `bash` → `tool_denied`, `search_tool_functions`
   (`best_match`), `search_tool_functions` (`details`), then
   `mcp_pi.pi__bash`. First assistant message: 43,738 input tokens.
3. **A section with the exact paths removes the detour.** The same prompt with
   a section naming `tools.mcp_pi.pi__bash({ command: string, timeout?:
   number })` and saying the builtins are denied: one call,
   `mcp_pi.pi__bash`. First assistant message: 10,163 input tokens.
4. **The rendered guide works across tools and models.** Prompt "create
   hello.txt containing hi, change it to hello, count the lines of
   notes.txt": `deepseek-v4-1-flash-1017` called `pi__write`, `pi__read`,
   `pi__edit` (nested `edits[]` argument), `pi__read`, `pi__bash`;
   `zai-glm-5-3` called `pi__write`, `pi__edit`, `pi__bash`. Neither called a
   builtin or `search_tool_functions`, and the file ended as `hello`.
