# Vibe compacting on its own

## Status

Done (2026-12-26): merged into `main` with PR #121 (`b961a8c`). The owner
accepted ADR-0035 and ADR-0036; all tasks are done, their reviews and mutation
spot-checks too, and the findings closed. Tested against the in-process fake agent
only: no real `vibe-acp` compaction has been exercised (see "Open decisions").

Deviation from task 4: there is no `compaction` event and no
`SessionState.vibeCompacted`. The flag is `AcpSession.compacted`, set when the
notification arrives: an event between two prompts is dropped and one behind a
parked tool batch is consumed after that message was delivered. An `AcpSession`
lives exactly until the rebuild.

## Problem

When a prompt exceeds Vibe's compaction threshold, Vibe summarises its history.
Pi does not notice and keeps the full one. Blocks release 0.6.0 (owner decision
2026-12-26).

## Solution

ADR-0035: size the rebuild budget by the session's threshold; on a compaction,
raise the context reading so that Pi compacts. ADR-0036: not in the first prompt
of a session that replaced a compacted one.
Facts:
`docs/research/2026-12-26-vibe-compaction.md`.

## Open decisions

- Whether a real `vibe-acp` run provokes a compaction (needs an approved
  budget; about 291,000 tokens in the one observed case). The early size is
  measured without a prompt (research note).

## Verified against

Bridge `4187629`, vibe-acp 3.2.3, Pi 1.11.0.

## Tasks

Each task: failing test first, then the smallest change, gates, one commit.
Branch from `main` after `release/0.6.0` is merged.

1. (done) **Protocol.** `src/vibe-protocol.ts`: one predicate for a compaction
   `tool_call`. Test: `test/vibe-protocol.test.ts`.
2. (done) **Early size.** `src/acp-client.ts`: keep the latest `usage_update.size` of a
   session id that is not registered yet and hand it to the `AcpSession`; keep
   it current from later updates. `test/helpers/fake-acp-agent.ts`: option to
   send `usage_update` before the `session/new` response.
3. (done) **Budget.** `src/provider.ts` `runRebuild`: render the full transcript
   before `pool.get` as now, cut it after `newSession` inside the guarded block;
   report the early size through `onUsageContextSize`. Tests: size 200,000 with
   model window 400,000 cuts to the 200,000 budget; size 400,000 with model
   window 128,000 cuts nothing; no size behaves as today.
4. (done) **Catching.** `AcpSession` emits a `compaction` event; `SessionState` keeps
   `vibeCompacted` until a rebuild; all places that set `message.usage` raise
   `totalTokens`; warning and diagnostic field. Tests: final answer, tool
   steps, a zero usage stays zero, a rebuild clears it, a second Pi session is
   unaffected, a summariser call with the same Pi session id behaves like any
   rebuild.
5. (done) **Docs.** README "Limitations", CHANGELOG, release plan 0.6.0.
6. (done) **Review** of the whole branch, then the mutation spot-check by a
   non-author.
7. (done) **Brake** (ADR-0036). `src/provider.ts` / `src/acp-client.ts`: a session that
   replaces a compacted one does not raise for a compaction during its first
   prompt; a warning says so. Tests: rebuild compacted again stays measured;
   also with Pi compacting between tool steps; a later prompt raises; a rebuild
   after an uncompacted session raises. Then review and mutation spot-check of
   this task by a non-author.
