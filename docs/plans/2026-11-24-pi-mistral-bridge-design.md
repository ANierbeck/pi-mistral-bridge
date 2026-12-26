# pi-mistral-bridge — Design

## Status

Done (approved 2026-11-24; steps 1-7 implemented in 0.1.0; follow-up work
through 0.6.0). ADRs 0001–0007 accepted by the owner (2026-11-24).
Spike done: `docs/research/2026-11-24-vibe-acp-surface.md`; open decisions 1–5
answered, ADR-0006/0007 record the two design changes the evidence forced
(permission bridge + 60 s effect budget; one process per model, env config).
Next step: implementation plan `2026-11-24-implementation.md`.

## Problem

From 2026-12-01 Mistral bills usage from third-party harnesses (such as Pi
calling the Mistral API with a Vibe key) against the small API allowance
instead of the Vibe allowance. Mistral explicitly accepts "Mistral harnesses
via ACP with third-party tools". The owner wants to keep working in Pi with
Mistral models without moving to the Vibe UI.

## Solution

A Pi extension that drives the user's installed `vibe-acp` over ACP
(ADR-0001), modelled on `pi-claude-bridge`, with two modes:

- **Provider mode** (ADR-0002): Mistral models in Pi's model picker; Pi owns
  the loop; Pi's tools are served to Vibe through a loopback MCP server;
  Vibe's own tools are disabled except the read-only `read_file` builtin
  (ADR-0011); tool calls are parked and resumed across `streamSimple` calls.
  History via delta prompts with rebuild fallback (ADR-0003).
- **AskVibe** (ADR-0004): the `ask_vibe` tool delegating a task to Vibe as a
  full agent with its own tools; permissions bridged to Pi's UI, rejected when
  headless. On vibe-acp >= 3.0 `plan` mode no longer exists and falls back to
  `ask` (likewise `edit` → `accept-edits` → `ask`).

Models and auth come from Vibe (ADR-0005).

### Components

```
 pi (agent loop, tools, UI)
   │  registerProvider("mistral-bridge", streamSimple) · registerTool("ask_vibe")
   ▼
 ┌──────────────────── pi-mistral-bridge ─────────────────────┐
 │ src/index.ts         extension entry, lifecycle, config    │
 │ src/provider.ts      streamSimple → turn orchestration     │
 │ src/acp-client.ts    vibe-acp child process, ACP client    │
 │                      (@agentclientprotocol/sdk, stdio)     │
 │ src/vibe-protocol.ts every Vibe-specific ext method/_meta  │
 │ src/mcp-bridge.ts    loopback MCP server, bearer token,    │
 │                      pi__ tool prefix, park/resume         │
 │ src/session-map.ts   Pi session ↔ ACP session, digests,    │
 │                      delta/rebuild decision                │
 │ src/transcript.ts    compact rebuild transcript (pure)     │
 │ src/tool-guide.ts    Pi tool paths for the rebuild prompt  │
 │ src/models.ts        model list from Vibe config options   │
 │ src/ask-vibe.ts      ask_vibe tool, permission bridge      │
 │ src/config.ts        mistral-bridge.json (global/project)  │
 │ src/pi-paths.ts      Pi agent dir resolution (ADR-0029)    │
 │ src/error-log.ts     content-free error records            │
 │ src/commands.ts      /mistral-bridge.doctor/.models        │
 │ src/command-output.ts  headless stdout writer              │
 │ src/diagnostic-text.ts  sanitised diagnostic text          │
 │ src/request-diagnostics.ts  per-message request diagnostic │
 └────────────────────────────────────────────────────────────┘
   │ ACP: initialize → session/new{mcpServers:[bridge]} → session/prompt
   ▼
 vibe-acp ──► Mistral (accepted ACP path)
```

### Lifecycle

One `vibe-acp` child per model alias (provider mode), started lazily and
reaped after `processIdleTimeoutMs`, plus a separate AskVibe pool with its own
idle reaping. On crash: restart, mark all sessions dirty (next turn rebuilds).
On Pi `session_shutdown`: `close_session`; on extension unload: terminate
the children. No orphaned processes (AGENTS.md §15).

### Turn flow (`streamSimple`)

1. Trailing `toolResult`s match parked calls → resolve them, keep reading the
   open `session/prompt`.
2. History prefix matches the recorded digest → send only the new user
   message (text + image blocks).
3. Otherwise → rebuild: fresh ACP session, Pi system prompt + tool guide +
   HISTORY_PREAMBLE + window-sized transcript + current message (ADR-0003,
   ADR-0023, ADR-0033).

Streaming map: `agent_message_chunk` → `text_delta`, `agent_thought_chunk`
→ `thinking_delta`, MCP call on `pi__<tool>` → `toolCall` and
`stopReason: "toolUse"`. `usage.totalTokens` is the context reading
(ADR-0026/0035), cost 0. Abort → `session/cancel`. Quota/429 →
`Mistral Vibe quota exceeded…`. Steering while calls are parked → abort open
prompt, mark dirty.

### Configuration

`~/.pi/agent/mistral-bridge.json` (or wherever `PI_CODING_AGENT_DIR` moves
Pi's agent dir, ADR-0029), optional project override `.pi/mistral-bridge.json`
read from Pi's working directory when the extension loads (no upward search). The full key set is the
`BridgeConfig` of `src/config.ts`; the original keys:

| Key | Default | Meaning |
|-----|---------|---------|
| `vibeAcpPath` | `vibe-acp` (PATH) | executable to spawn |
| `providerName` | `mistral-bridge` | Pi provider id |
| `askVibe.enabled` | `true` | register the `ask_vibe` tool |
| `askVibe.defaultMode` | `ask` | `ask` / `plan` / `edit`; project file may only tighten (ADR-0022) |
| `askVibe.autoApprove` | `false` | headless-only: answer permissions `allow_once` |
| `debug` | `false` | JSON-RPC log under the agent dir's `logs/mistral-bridge/` (files `0600`, new directories `0700`) |

Update (2026-12-06, extended 2026-12-07): the project file cannot set
security-sensitive keys (`vibeAcpPath`, `providerAllowedReadPaths`,
`askVibe.autoApprove`, `debug`); they are honoured only from the global
file — [ADR-0020](../adr/0020-project-config-cannot-set-sensitive-keys.md),
[ADR-0021](../adr/0021-debug-is-a-global-only-config-key.md).

### Out of scope (YAGNI)

Vibe slash commands, voice, loops, review, connectors; writing Vibe's native
session files; any direct Mistral API access.

### Testing

- Unit (vitest, no network): in-process fake ACP agent over in-memory
  streams (handshake, streaming map, park/resume, parallel calls, abort,
  crash/rebuild); digest logic and transcript as pure functions (snapshot
  tests); MCP bridge against a real MCP client (token, unknown tool,
  timeout); permission bridge with mocked `ctx.ui`, with and without UI.
- Integration against real `vibe-acp`: opt-in `MISTRAL_BRIDGE_IT=1`, never
  in CI, owner approval per run (AGENTS.md §4).
- Coverage floors set from the first green measurement, never lowered.
- CI: `test` (tsc, lint, format, vitest, coverage) and `secret-scan`
  required.

## Steps

- [x] 1. Spike in `spikes/` (one owner-approved real run). Answers the open
      decisions below; results to `docs/research/`, load-bearing results to
      a new ADR.
- [x] 2. Scaffold: package.json (pi manifest), tsconfig strict, esbuild,
      vitest + coverage, eslint/prettier gates, secret-scan + pre-push hook,
      CI, README skeleton, LICENSE (MIT, crediting `pi-claude-bridge`).
- [x] 3. ACP client + provider, text only.
- [x] 4. MCP bridge + tool round-trip.
- [x] 5. History: delta and rebuild.
- [x] 6. AskVibe + permission bridge.
- [x] 7. README, review (AGENTS.md §1), owner decision on publishing.

## Open decisions — resolved by the spike (docs/research/2026-11-24-vibe-acp-surface.md)

1. Builtin tools: no per-session switch; process env `VIBE_ENABLED_TOOLS` gates execution, definitions stay visible → ADR-0006.
2. HTTP MCP works (bearer, stateless per-call sessions) → confirmed.
3. Model list comes from the ACP `model` config option; aliases volatile, API id in `description` is the stable key → ADR-0007.
4. Tool calls in one step arrive in parallel within ~15 ms → batch with a ~100 ms quiet window.
5. System prompt is only extendable (prompt text), Vibe's own stays → as designed in ADR-0003.
6. **Owner (resolved):** repository name/visibility on GitHub and npm publishing — resolved; the public repository and PR flow (§8) exist and npm publishing is active (`@anierbeck/pi-mistral-bridge` latest 0.6.0).

New from the spike: hard 60 s per-turn effect budget (ADR-0006), cancel during pending approval hangs (bridge must always answer), duplicate execution on retry must be tolerated.

## Verified against

- `vibe` / `vibe-acp` 2.25.8 (installed via uv): `--help` of both;
  `vibe/acp/agent.py` — `new_session` / `load_session` / `resume_session` /
  `fork_session`, `mcp_servers` accepting stdio/HTTP/SSE,
  `set_session_mode`, `set_config_option`, `_send_config_options`,
  `_answer_user_input`.
- `pi` 1.6.0.
- `pi-claude-bridge` 0.13.0 source (`src/index.ts`, MCP tool round-trip,
  session sync) and README.
- Mistral announcement (r/MistralAI official post "[Vibe Update] Vibe
  Allowance Changes") and Mistral docs "Use Vibe in other IDEs".
- Verified against vibe-acp 2.25.8 and 3.1.4 (see research doc); remaining paid-run gaps are listed there under "still unproven".
