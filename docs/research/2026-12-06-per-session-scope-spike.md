# 2026-12-06 — Per-session session/new MCP scope against real vibe-acp: spike verification

Status: done (owner-approved paid run, 2026-12-06)

## Question

ADR-0018 removes the spawn-time `VIBE_MCP_SERVERS` entry and reaches the
bridge only through the per-session `session/new` `mcpServers` entry. Does
the real `vibe-acp` honour that entry — i.e. does the model see and call a
bridge tool served exclusively through a per-session scope?

## Run setup

- Owner go for this specific run (chat, 2026-12-06): budget one prompt on
  Vibe's default model.
- Script: `spikes/verify-per-session-scope.ts` (throwaway, AGENTS.md §4/§17),
  run with `npx tsx` in the `fix-per-session-mcp-scope` worktree (commit
  `4d22cbc`).
- vibe-acp 3.1.4 (matched `VIBE_VERSION_VERIFIED` at the time of this
  2026-12-06 run).
- Spawn: `VibeAcpProcess.start` without `modelAlias` (Vibe default model) and
  with `mcpServer { name: "pi" }`. The spawn env carries no
  `VIBE_MCP_SERVERS` entry (ADR-0018 decision 3); the only Vibe env set is
  the `VIBE_ENABLED_TOOLS` name gate.
- Bridge: `createMcpBridge({ serverName: "pi" })`, `scope = bridge.openScope()`,
  one synthetic tool `pi__echo`, registered through `scope.setTools` only.
  `session/new` carried the scope's url + token in its `mcpServers` entry.
- One prompt instructing the model to call `pi__echo` with a fixed string;
  the batch handler answered through `scope.deliverResults`.

## Results

- The model saw the tool: `tool_call` event, name `pi__pi__echo`, title
  `mcp_pi.pi__pi__echo` (Vibe composes `<server>__<tool name>`; the
  `VIBE_ENABLED_TOOLS` glob `pi_pi__*` matches).
- The model called it: the per-session scope's batch handler received
  `pi__echo` with `{"text":"scope-check-ok"}` exactly once; the result was
  delivered and the turn finished normally (`stopReason=end_turn`).
- Turn size: 30551 total tokens; one prompt consumed (budget kept).
- Cleanup: `session.close()`, `proc.terminate("spike done")` and
  `bridge.close()` all ran; the script exited by itself; no `vibe-acp`
  process from the run remained (the two older `vibe-acp` processes on the
  machine belong to other sessions and predate the run).

## Conclusion

- Real vibe-acp 3.1.4 honours the per-session `session/new` `mcpServers`
  entry when no env-level entry exists: the model sees and calls the
  bridge's tool through the scope. The env-entry removal (ADR-0018
  decision 3) does not leave provider mode tool-less. The core risk of the
  fix is disproven.
- Not verified in this run (budget: one prompt): Vibe's behaviour with two
  concurrent ACP sessions in one process, each with its own scope. The
  bridge-side isolation is covered by unit tests (T1–T4); the single-session
  honouring is the Vibe-side precondition and is now verified.

## Cost

One prompt, ~30.5k total tokens, owner-approved.

## Verified against

- Run log `/tmp/spike-scope.log` (2026-12-06, script PID 59214); the
  evidence lines above are quoted from it. The log is transient; this note
  is the record.
- Worktree `fix/per-session-mcp-scope` at `4d22cbc`; vibe-acp 3.1.4.
- Spike script `spikes/verify-per-session-scope.ts` (committed with this
  note; not shipped, not covered, not imported by `src/`).
