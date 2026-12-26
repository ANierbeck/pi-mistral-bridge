# Vibe compacting on its own

## Status

Proposed (2026-12-26). Waits for the owner's approval of ADR-0035.

## Problem

When a prompt exceeds Vibe's compaction threshold, Vibe summarises its history.
Pi does not notice and keeps the full one. Blocks release 0.6.0 (owner decision
2026-12-26).

## Solution

ADR-0035: size the rebuild budget by the session's threshold; on a compaction,
raise the context reading so that Pi compacts. Facts:
`docs/research/2026-12-26-vibe-compaction.md`.

## Open decisions

- ADR-0035 approval.
- Whether a real `vibe-acp` run follows (needs an approved budget). Provoking a
  compaction cost about 291,000 tokens in the one observed case; a small run can
  check the early size without it.

## Verified against

Bridge `4187629`, vibe-acp 3.2.3, Pi 1.11.0.

## Tasks

Each task: failing test first, then the smallest change, gates, one commit.
Branch from `main` after `release/0.6.0` is merged.

1. **Protocol.** `src/vibe-protocol.ts`: one predicate for a compaction
   `tool_call`. Test: `test/vibe-protocol.test.ts`.
2. **Early size.** `src/acp-client.ts`: keep the latest `usage_update.size` of a
   session id that is not registered yet and hand it to the `AcpSession`; keep
   it current from later updates. `test/helpers/fake-acp-agent.ts`: option to
   send `usage_update` before the `session/new` response.
3. **Budget.** `src/provider.ts` `runRebuild`: render the full transcript
   before `pool.get` as now, cut it after `newSession` inside the guarded block;
   report the early size through `onUsageContextSize`. Tests: size 200,000 with
   model window 400,000 cuts to the 200,000 budget; size 400,000 with model
   window 128,000 cuts nothing; no size behaves as today.
4. **Catching.** `AcpSession` emits a `compaction` event; `SessionState` keeps
   `vibeCompacted` until a rebuild; all places that set `message.usage` raise
   `totalTokens`; warning and diagnostic field. Tests: final answer, tool
   steps, a zero usage stays zero, a rebuild clears it, a second Pi session is
   unaffected, a summariser call with the same Pi session id behaves like any
   rebuild.
5. **Docs.** README "Limitations", CHANGELOG, release plan 0.6.0.
6. **Review** of the whole branch, then the mutation spot-check by a non-author.
