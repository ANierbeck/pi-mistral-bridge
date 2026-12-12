# vibe-acp 3.2.3 config surface check (env keys, auto-approve, tool settings)

Triggered by the startup warnings Vibe 3.2.3 prints for the owner's
`~/.vibe/config.toml` (retired keys: `auto_approve`, `mcp_servers[*].lifespan`,
`tools.task.*`, `tools.grep.allowlist`, `tools.web_fetch.max_content_bytes`).
The question for the bridge: does anything the bridge sets or relies on still
reach Vibe 3.2.3, or did the 3.1.4-era research (`2026-11-24-vibe-acp-surface.md`,
`2026-12-07-provider-compaction-loop-and-read-rejections.md`) silently rot?

## Verified against

- `mistral-vibe` 3.2.3 (`vibe-acp --version`), installed as a uv tool; findings
  cite the package's `vibe` top-level module (site-packages of the tool venv).
- Bridge at `main` `5f60314`; the keys the bridge sets are enumerated in
  `src/vibe-protocol.ts` (`buildProviderProcessEnv`, lines 315-325).
- The owner's `~/.vibe/config.toml` was cleaned of the retired keys (backup
  `config.toml.bak-20261212-vibe-cleanup`); re-checked with Vibe's own
  `find_unused_keys`/`notice` (`core/config/_setting_keys.py`): 0 warnings.

## Findings

1. **The env layer is generic — a literal grep for the env names proves
   nothing.** `core/config/layers/environment.py` reads every `VIBE_*`
   variable and maps `VIBE_{FIELD_NAME.upper()}` onto the declared settings
   field (`_parse_environment`, line 166; the name is constructed at line 189).
   So `VIBE_ENABLE_AUTO_APPROVE` appears nowhere in the source and still maps
   to the declared field `enable_auto_approve`. Future version checks must
   grep for the *field*, not the env name.

2. **Every bridge env key still maps to a declared 3.2.3 field.**
   `VIBE_ENABLE_AUTO_APPROVE` -> `enable_auto_approve`
   (`core/config/vibe_schema.py:1220`), `VIBE_ENABLED_TOOLS` -> `enabled_tools`
   (validated by the schema, blank entries dropped), `VIBE_DEFAULT_APPROVAL_POLICY`
   -> `default_approval_policy` (`vibe_schema.py:1160`), `VIBE_MODELS` ->
   `models`, `VIBE_ACTIVE_MODEL` -> `active_model`. The ADR-0006 provider
   env surface is intact.

3. **`enable_auto_approve` changed meaning (in the bridge's favour).** In 3.2.3
   it is not the old bypass switch but the *permit* for auto-approve overall
   (field description, `vibe_schema.py:1220`): when `false`, no yolo policy is
   available and `--auto-approve`/`--yolo` and `bypass_tool_permissions` are
   ignored. The bridge's `VIBE_ENABLE_AUTO_APPROVE=false` (AGENTS.md §15) is
   therefore stronger than before: the child cannot reach an auto-approve mode
   at all.

4. **Auto-approval in 3.2.3 needs a session grant.** The approval executor
   (`harness/runtime/session/actions/approvals.py`) auto-approves only when
   `_has_session_grant(...)` hits; everything else goes through the approval
   callback (ACP `session/request_permission`). The bridge never answers
   `allow_always*` to Vibe, so no grant accumulates on Vibe's side: a
   persisting pick in AskVibe mode is held as a bridge-side in-memory session
   grant (ADR-0028) that answers later matching requests with `allow_once`.

5. **The tool gate foundation is unchanged.** `RUST_BUILTIN_TOOL_SOURCES`
   still exists (`app_server/_unified_permissions.py:183`) and the unified
   harness gates builtins against it (`app_server/approvals/_tools.py:43`).
   ADR-0011's gate scope (agent / subagent / self builtins outside it) is
   unaffected.

6. **Retired config keys are Vibe's own housekeeping, not bridge-relevant.**
   `auto_approve` is listed in `core/config/_setting_keys.py`
   `_FORMER_DEFAULTS` (line 114) and reported as "no longer used"; the
   replacement is the `default_approval_policy` setting or the per-run
   `--auto-approve` flag, not a renamed key. `tools.task` is gone (subagents
   run via the built-in `agents.spawn`), `tools.grep` is gone (searches run
   through the shell tool). `TOOLS_WITHOUT_EFFECT` also lists keys the schema
   still accepts but nothing reads (`read_file.max_read_bytes`,
   `write_file.max_write_bytes`/`create_parent_dirs`,
   `web_fetch.max_timeout`/`max_content_bytes`/`user_agent`) — the bridge sets
   none of them.

## Open

- 3.2.3 runtime coverage so far (README "Verified against"): a free ACP
  surface check (handshake, `session/new`, MCP wiring, no unauthorized
  requests) and a paid run of 3 prompts (plain turns, one MCP-bridged tool
  call, per-step usage, the thinking-level list). Still open on 3.2.x: a
  thinking level other than `off`, aborts/cancel, parallel sessions and
  `_meta.lastTurnTotalTokens` - plus the heartbeat integration rerun (plan
  `2026-12-12-provider-stream-heartbeat.md`, task list).
- Findings 2 and 3 are load-bearing for the AGENTS.md §15 invariant, and the
  Vibe-side effect (no yolo policy reachable, builtin catalogue hidden) rests
  on this source read plus the free surface check, not on a test. AGENTS.md
  §16 turns load-bearing findings into an integration test: the pending
  owner-approved integration round should assert them (auto-approve
  unreachable with `VIBE_ENABLE_AUTO_APPROVE=false`; the Python catalogue
  still hidden by `VIBE_ENABLED_TOOLS`).
- The startup warnings themselves are produced by the same Python check this
  note used (`find_unused_keys` -> `notice`), so the cleanup could be verified
  without starting an interactive Vibe session.
