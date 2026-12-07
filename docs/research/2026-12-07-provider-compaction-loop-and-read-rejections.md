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
- The `session/prompt` response `usage` is cumulative as well (e.g.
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

## Not checked

- Which context window Pi used for the compaction decision (the session model
  was `router/dynamic`); the compactions fired at `tokensBefore` 235k–341k.
- Whether the short ACP sessions at each compaction are Pi's summary calls.
- Why two reads under `~/.pi/agent/npm` were rejected.
