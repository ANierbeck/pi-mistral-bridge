# 2026-12-07 — Provider sessions become unusable: compaction loop and rejected builtin reads

Status: done (read-only log forensics, 2026-12-07). Follow-up plans:
`docs/plans/2026-12-07-provider-usage-per-step.md` (finding A) and
`docs/plans/2026-12-07-provider-read-rejections.md` (finding B).

## Question

The owner reported two symptoms when working with Mistral models through the
bridge (typically after the Claude allowance is used up and the session
continues on `mistral-bridge/*`):

1. Workers (subagents on bridge models) "had no tool access".
2. The Pi session itself becomes unusable after a short while: it does not
   progress any more (the owner called it a "deadlock"; it is not a timing
   deadlock but a session that no longer gets work done).

## Evidence basis

Content-free analysis: only timestamps, counters, method names, option ids,
tool names and path *categories* were extracted. No prompt, answer or tool
payload text was read into this note.

- Bridge debug logs `vibe-acp-<model>-<pid>-<n>.jsonl` and error records
  `errors-<pid>.jsonl` under `~/.pi/agent/logs/mistral-bridge/`, 2026-11-25 to
  2026-12-07 (all files for the permission statistics; PIDs 17890, 59314 and
  61492 for the turn sequences).
- Pi session files of this repo's sessions (assistant-message `provider`,
  `stopReason`, `usage.input`; `compaction` entries with `tokensBefore`).
- Code at `f5fd86f` (`src/acp-client.ts`, `src/provider.ts`,
  `src/session-map.ts`, `src/config.ts`), `vibe-acp` 3.1.4.
- For comparison: `pi-claude-bridge` 0.13.2 as installed (`src/usage.ts`,
  `src/index.ts`).

## Finding A — phantom context growth drives an auto-compaction loop (the "deadlock")

### What the bridge reports

`mapUsageUpdate` (`src/acp-client.ts`) maps `usage_update._meta.promptTokens /
completionTokens / cachedTokens / totalTokens` onto Pi's `Usage`, and
`src/provider.ts` writes it to the turn's assistant message
(`case 'usage'`, and `finishTurn` with the prompt response `usage`).

These `_meta` counters are **cumulative per ACP session**, not per model call.
Excerpt from one session (PID 61492, values copied from `usage_update`):

| step | `used` (context occupancy) | `_meta.promptTokens` |
|------|---------------------------:|---------------------:|
| 2 | 38 660 | 37 535 |
| 3 | 39 216 | 76 257 |
| 4 | 40 663 | 115 695 |
| 4 | 41 179 | 156 799 |
| 5 | 41 975 | 198 574 |
| 6 | 45 644 | 243 596 |

`size` is 400 000 throughout. The real context grows by ~0.5–4k per step; the
reported prompt tokens grow by ~40k (one full context) per step. Further
observations on the same counters:

- `promptTokens` **includes** `cachedTokens` (`cached < prompt`,
  `total = prompt + completion`). Mapping `input = promptTokens` and
  `cacheRead = cachedTokens` therefore also double-counts cached tokens for
  any consumer that sums `input + cacheRead`.
- The `session/prompt` response `usage` is cumulative as well (across the
  prompts of one ACP session: 37 of 42 consecutive responses increase; its
  `inputTokens` includes the cached tokens in all 1 287 responses with cache,
  `input + output = total`) (e.g.
  `totalTokens` 917 569 on a cancelled turn whose context never exceeded
  ~60k).
- Identical `usage_update`s are often repeated; the counters reset to 0 on
  every `session/new`.

### What Pi does with it

In provider mode one Vibe prompt stays open across many Pi turns (each `pi__`
tool call ends a Pi turn with `toolUse`, ADR-0002), so every Pi assistant
message carries the cumulative sum of all model calls so far. Pi reads that
as the context size and auto-compacts. Session started 2026-12-06 23:51 UTC,
all on `mistral-bridge/zai-glm-5-3`, one tool call per message:

```
usage.input per message: 198k 243k | compaction (tokensBefore 249k)
161k 203k 245k 287k 334k | compaction (341k)
185k 232k | compaction (235k)
141k 189k 240k | compaction (244k)
 91k 138k 186k 237k | compaction (242k)
178k 225k 276k | compaction (281k)
```

Six compactions in five minutes, while Vibe's own `used` stayed at 38–53k of
a 400k window.

Systemic, not a one-off — the long main session of this repo (started
2026-11-24):

| provider | assistant messages | compactions after a message of that provider |
|----------|------------------:|----------------------------------------------:|
| `mistral-bridge` | 707 | 186 (one per ~3.8 messages) |
| `claude-bridge` | 1 148 | 6 |

### Why that makes the session unusable

Every compaction (a) runs extra summarisation calls through the bridge (the
short fresh ACP sessions of 14–18k tokens that appear right at each
compaction are consistent with Pi's summary calls; not proven), (b) changes
the history, so `decideFlow` (`src/session-map.ts`) returns
`history diverged … — rebuild`, and the next turn cancels the parked prompt
and replays the compacted transcript into a new ACP session, and (c) replaces
the working context with a summary. With a compaction every 2–5 tool calls
the agent keeps losing its working state and restarting — the observed
"nothing works any more" state. The ACP side shows exactly this rhythm:
`session/new` → 2–5 bridge tool calls → `session/cancel` → `session/new`, for
hours (PIDs 17890, 59314, 61492).

### How pi-claude-bridge avoids it

`pi-claude-bridge` (`src/usage.ts` `updateUsage`) takes usage from the SDK's
per-API-message usage frames, i.e. one model call each, and maps
`input` / `cacheRead` / `cacheWrite` separately (Anthropic semantics: `input`
excludes cached tokens). Pi therefore sees the real context size.

## Finding B — "workers without tool access" are rejected `read_file` builtin reads

Permission decisions across all bridge logs (2026-11-25 to 2026-12-07), tool
identified via the preceding `tool_call._meta.tool_name`:

| decision | tool | count |
|----------|------|------:|
| `allow_once` | bridge `pi__*` MCP tools | 4 040 |
| `allow_once` | `read_file` (Vibe builtin, ADR-0011) | 10 |
| `reject_once` | `read_file` | 53 |
| `reject_once` | unmapped toolCallId | 1 |

Every `reject_once` matches one `permission-anomaly` error record (47 records
in the error files that still exist). No request was left pending, no
`allow_always*` was answered, auto-approve was never used — the bridge
behaved per ADR-0006/0014/§15.

Rejected `read_file` paths by category:

| category | rejected | note |
|----------|---------:|------|
| `/tmp`, `/var/folders` | 19 | e.g. subagent output files |
| `~/.pi/agent/sessions` | 12 | deny list (ADR-0014) — intended |
| `~/.pi/agent/logs` | 6 | deny list — intended |
| `~/.pi/agent/git` | 6 | git-installed Pi packages and their skills; not in the default allowlist |
| other repos / other paths under `~` | 6 | outside cwd |
| `~/.pi/agent/npm` | 2 | default-allowed prefix; reason not determined |
| other `~/.pi/agent/*` files | 2 | |

Mechanism: Vibe keeps the `read_file` definition visible and the models use
it for absolute paths outside cwd. Outside the allowlist the bridge answers
`reject_once`; the model only sees a denial, not that `pi__read` would work.
Workers then report "no tool access" or spend turns finding the `pi__` route.
The skills listed in Pi's system prompt live partly under
`~/.pi/agent/git/` (default allowlist: `~/.pi/agent/skills`,
`~/.pi/agent/npm` only — `defaultProviderAllowedReadPaths`,
`src/config.ts`), so reading a skill as instructed is rejected.

`pi-claude-bridge` runs Claude Code with `tools: []` (`src/index.ts`), so the
model never sees builtins at all. Vibe 3.1.4 has no known equivalent: the
`VIBE_ENABLED_TOOLS` gate denies but does not hide builtin definitions
(`src/vibe-protocol.ts`, `VIBE_ENV.ENABLED_TOOLS` comment). Not checked: whether
Vibe offers another switch that removes definitions.

## Correction 2026-12-07: finding B was incomplete — gated builtins are the main cause

The permission statistics above count only `session/request_permission`.
A builtin outside `VIBE_ENABLED_TOOLS` never reaches that path: Vibe denies it
itself (`tool_denied`, `approvalSource: "never"`, ADR-0006/0011), so the bridge
never sees a request. Counting those denials in all debug logs
(`tool_call_update` with `approvalSource: "never"`, tool from
`_meta.tool_name`, content-free):

| tool | denied by policy |
|------|-----------------:|
| `bash` | 450 |
| `read_file` | 149 |
| `edit` | 32 |
| `write_file` | 27 |
| `process.start` | 25 |
| `process.list` | 8 |
| `skill` | 3 |

2026-12-06 alone: `bash` 178, `edit` 26, `process.start` 11, `write_file` 8.

The models see these builtins as direct tools, but not Pi's tools: in the
sessions of 2026-12-06 a model calls `search_tool_functions` 21–32 times per
session to find `pi__*` and `bash` 12–16 times (all denied). That is why work
that needs a shell, editing or writing — building this extension — stalls
in this project, while read-only work hardly notices. The "workers without
tool access" were this, not the 53 `read_file` rejections. Not intended by
the design (ADR-0011 only expected friction, not a stall), and the bridge
gives the model no hint.

## Addendum 2026-12-07: does a newer vibe-acp fix finding B?

Checked: PyPI `mistral-vibe` 3.1.5 (2026-11-24), 3.2.0 (2026-12-01) and 3.2.1
(2026-12-03). Wheel sources of 3.1.4 and 3.2.1 diffed (read only), release notes
of 3.1.5 to 3.2.1 read, and `vibe-acp` 3.2.1 started in a separate venv for an
ACP handshake (no prompt, no model call; the globally installed 3.1.4 is
unchanged).

Source comparison (3.1.4 -> 3.2.1):

- The builtin gate is unchanged in logic: `_rust_tool_modes`
  (`vibe/app_server/_runtime.py`), `RUST_BUILTIN_TOOL_SOURCES`
  (`vibe/app_server/_unified_permissions.py`), the `enabled_tools` filter
  (`vibe/core/tools/manager.py`) and the `tool_denied` path.
- Which builtin definitions are sent to the model is decided by the compiled
  Rust runtime (`_native.abi3.so`). It cannot be read from the Python source.
  Whether a denied builtin is still advertised to the model is therefore not
  settled for 3.2.1. The 3.1.4 observation (`src/vibe-protocol.ts`, comment at
  `VIBE_ENV.ENABLED_TOOLS`) is not re-checked.
- No release note from 3.1.5 to 3.2.1 says that denied builtins leave the
  model's tool list. Related entries: 3.2.0 stops offering MCP tools that only
  their app may call (MCP, not builtins); `outside_workdir = "deny"` (3.0.3,
  already in 3.1.4) refuses out-of-workdir access with a tool error instead of
  a prompt.
- The ACP permission request is now self-describing (`permission_tool_call`:
  title, kind, raw input, `_meta.tool_name`). The `toolCallId` semantics are
  unchanged. The names the bridge depends on (`_meta.tool_name`,
  `effect_kind`, `usage_update._meta`, `VIBE_ENABLED_TOOLS`,
  `VIBE_ENABLE_AUTO_APPROVE`) still exist.

The rejections are the bridge's own decision, not Vibe's: `providerPermissionRequest`
(`src/acp-client.ts`) applies the ADR-0014 allowlist. A Vibe upgrade cannot
change those decisions. It can only change whether the model calls a builtin
at all. Plan 2 steps 1 and 2 remain the fix for the rejections.

Handshake (`initialize` and `session/new`; no prompt):

- 3.2.1 with the owner's `~/.vibe/config.toml`: `session/new` fails with code
  -31002, "Cannot load the Vibe config. tools: tools.task: permission 'allow'
  is not one of 'always', 'never', 'ask'." The cause is the line
  `permission = "allow"` under `[tools.task]`.
- 3.1.4 accepts the same file. It ignores the invalid value and falls back to
  the tool's default (`_declared_permission`, `vibe/app_server/_runtime.py`,
  3.1.4).
- 3.2.1 with an empty `VIBE_HOME`: `session/new` succeeds. The modes are
  `ask`, `accept-edits`, `auto-approve`. `smart-approve` is no longer listed.
  `plan` and `edit` are listed in neither version; the bridge already falls
  back for them.

Consequence: on this machine, upgrading to 3.2.1 breaks every provider and
AskVibe session until the invalid `[tools.task]` line is removed from the
Vibe-owned config. Removing it matches what 3.1.4 effectively did. The bridge
does not write Vibe config (AGENTS.md section 14); the owner decides.

Open, and needs owner approval because it calls a model:

- One prompt on 3.2.1 that asks for a file outside the allowlist, to see
  whether the denied builtin is still in the model's tool list.
- A bridge integration run against 3.2.1 (`vibeAcpPath` in `mistral-bridge.json`
  points at a separate binary).

Other ACP clients: the same `vibe-acp` process sends the same
`session/request_permission` for builtins to every client. A client with a UI
(IntelliJ, Zed) can show the request to a person. The automatic `reject_once`
is specific to the bridge's provider mode and to headless AskVibe runs. IntelliJ
was not tested; this is read from the code.

## Not checked

- Which context window Pi used for the compaction decision (the session model
  was `router/dynamic`); the compactions fired at `tokensBefore` 235k–341k.
- Whether the short ACP sessions at each compaction are Pi's summary calls.
- Why two reads under `~/.pi/agent/npm` were rejected.
