# 2026-12-06 — Two concurrent ACP sessions in one real vibe-acp process: spike result

Status: done — result FAIL (owner-approved paid run, 2026-12-06, budget 4 prompts, all used)

## Question

ADR-0018 gives every ACP session its own MCP scope and loopback listener
(own port, own token). With two CONCURRENT sessions in ONE vibe-acp process,
does each session see and call only its own tool, and do its calls reach its
own scope?

## Run setup

- Script: `spikes/verify-two-sessions.ts` (throwaway, AGENTS.md §4/§17), run
  with `npx tsx` at the head of `feat/listener-per-scope`.
- vibe-acp 3.1.4, Vibe's default model, no `VIBE_MCP_SERVERS` env entry.
- One bridge, two scopes (distinct ports), tools `echo_a` (scope A) and
  `echo_b` (scope B); two sessions created in one process with the same MCP
  server name `pi` but different URL and token; the two prompts run
  concurrently. Output is content-free (tool names, counts, stop reasons).
- Run 1: no bridge diagnostics. Run 2: bridge event names added.

## Results (identical in both runs)

- Both turns ended with `end_turn`. Each session saw its own tool
  (`tool_call` events `pi__echo_a` / `pi__echo_b`): tool-list isolation holds.
- Session B's call reached scope B's batch handler exactly once (`echo_b`).
- Session A's call never reached scope A's handler. In run 2 the bridge saw
  no `parked` / `batch` event for A, no `unknown_tool`, and
  `unauthorizedRequests=0`: A's MCP request never arrived at any listener
  (so it was not misrouted to B's port and not rejected with 401). Vibe
  emitted the `tool_call` for A (twice in run 1) without a request reaching
  the bridge.
- Tokens: run 1 83,736 total, run 2 73,124 total (4 prompts, whole budget).

## Conclusion

- Per-session tool visibility works with two sessions in one process; the
  bridge-side isolation is unit-tested.
- Calls of the first session do not reach the bridge when a second session
  with the SAME MCP server name but another URL exists in the process. The
  asymmetry (second session works, first does not) fits a registry keyed by
  server name — Vibe's `MCPRegistry` keeps `_servers_by_alias` and
  `_cache_keys_by_alias` by `server.name` (vibe 3.1.4,
  `core/tools/mcp/registry.py`) — but the cause is NOT proven: the failing
  call's error text was not captured and the budget is spent.
- Consequence for provider mode: concurrent sessions on one process
  (e.g. parallel Pi sessions or subagents on the same model) can lose their
  tool calls. Hypothesis to test next: a unique MCP server name per session
  (needs a name-gating glob that matches all of them, ADR-0006/0015).

## Run 3 — unique server name per session (inconclusive)

Owner go: test unique MCP server names (2 prompts). The script variant spawns
with name `pi*` (gating glob `pi*_pi__*`) and names the sessions `pi1` / `pi2`.

- Neither session called any tool: no `tool_call` event at all, both turns
  ended with `end_turn`, `A received=[] B received=[]`,
  `unauthorizedRequests=0` (84,041 tokens total).
- The glob itself is fine: Vibe matches `VIBE_ENABLED_TOOLS` with `fnmatch`
  (`core/utils/matching.py`), and `pi*_pi__*` matches `pi1_pi__echo_a`.
- The bridge does not log `initialize` / `tools/list`, so it is unknown
  whether Vibe connected to either listener or whether the tools were
  filtered elsewhere. The run says nothing about the name hypothesis.
- Budget used for this topic: 6 prompts (4 + 2). Any further real run needs a
  new owner go. Next cheap step: log MCP request events (content-free)
  in the bridge, then one more run.

## Verified against

- Repo at `9b36e66` (branch `feat/listener-per-scope`), vibe-acp 3.1.4.
- Not verified: the root cause inside Vibe; behaviour with unique server
  names per session.
