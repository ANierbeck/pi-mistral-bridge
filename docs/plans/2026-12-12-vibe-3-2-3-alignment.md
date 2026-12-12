# Vibe 3.2.3 alignment round

## Status

done (2026-12-12)

## Problem

The bridge was last verified against `vibe-acp` 3.2.1 (see the README
"Verified against" section). Vibe 3.2.2 and 3.2.3 shipped since
(2026-12-09, 2026-12-11), and AGENTS.md section 10 requires re-running the
owner-approved integration tests after a Vibe upgrade — an unverified ACP
surface is a release risk for the pending 0.3.1 proposal (PR #76).

The 3.2.3 CHANGELOG named two surface-relevant changes: a native
`web_search` (permission `always`) and a hardened `web_fetch`. Neither
tool is Python-catalogue-hidden through `VIBE_ENABLED_TOOLS` the way the
bridge gates; both had to be checked against the gate.

## Solution

Alignment round against the installed `vibe-acp` 3.2.3
(`mistralai-vibe-harness` 0.1.40), no code change:

1. Free ACP surface check (`spikes/acp-surface.ts`, no prompts, costs no
   allowance): `initialize`, `session/new`, MCP wiring
   (`initialize`, `notifications/initialized`, `tools/list`),
   `usage_update` and `available_commands_update` arrive; zero
   unauthorized MCP requests.
2. Paid run (owner-approved 2026-12-12, budget exactly 3 prompts on one
   cheap model, no retries): `MISTRAL_BRIDGE_IT=1 npx tsx
   spikes/verify-vibe-3-2-turns.ts` with `devstral-small` —
   **VERDICT: PASS**: all three turns `end_turn`, one MCP-bridged tool
   call executed, per-step usage fields (ADR-0026) and the thinking-level
   list (`off,low,medium,high,max`) reported.
3. README "Verified against" records 3.2.3; the stale "verified against
   3.1.4" lead sentence now names all verified versions.

The builtin-visibility research
(docs/research/2026-12-12-vibe-builtin-tool-visibility.md) had already
established that the Rust builtin mapping (`RUST_BUILTIN_TOOL_SOURCES`) is
byte-identical between 3.2.1 and 3.2.3, so the provider-mode tool gate
behaviour carries over. `web_search`/`web_fetch` are Python catalogue
tools in 3.2.3 and hide under `VIBE_ENABLED_TOOLS` like the rest of the
gated set; the free surface check confirms nothing new is advertised to the
model that the gate does not cover.

## Open decisions

- Thinking levels other than `off` remain unverified on 3.2.x (would need
  a paid run with a thinking-capable model).
- Dependabot PRs #74 (spikes-only SDK bump) and #75 (bundled ACP SDK
  2.12.1 -> 2.13.2) are verified green locally; merge timing goes with the
  0.3.1 release decision (see PR #76).

## Verified against

- `main` at `ce2a002` (PR #77 merged); worktree
  `.worktrees/docs-323-alignment`.
- `vibe-acp --version` -> `vibe-acp 3.2.3` (`uv tool`:
  `mistralai-vibe-harness` 0.1.40) on the host.
- `pi --version` -> 1.8.0 (the paid run's host; Pi 1.10.0 verified for
  loading, see README).
- Surface check log:
  `spikes/out/2026-12-12T14-01-52-064Z-323-alignment-*.jsonl`.
- Paid run output (content-free): stops `end_turn` x3, 1 `echo_a` call,
  usage totals ~22k tokens (majority cached) — console transcript of the
  run on 2026-12-12, budget 3 prompts consumed.
