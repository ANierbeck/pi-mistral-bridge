# Plan: `usage.totalTokens` carries the context reading (partial merge of PR #28)

- **Status**: done via PR #51 on 2026-12-07 — approved 2026-12-07 (owner
  decision in session: take over the parts of external PR #28 that are missing
  on `main`, then close #28 as partially merged with a documentation comment).
  External PR #28 was closed on 2026-12-07 after the partial take-over.
  ADR-0026 accepted 2026-12-22.
- **Problem**: after PR #45/#46, `main` reports per-step *deltas* of Vibe's
  cumulative `_meta` counters (`stepUsage` in `src/acp-client.ts:789`).
  `totalTokens` is the delta of the session counter, which only approximates
  the real context reading. External PR #28 (its ADR-0014, wiechapeter) shows
  that Pi's compaction check reads `usage.totalTokens` as the context size, and
  that the exact reading is `usage_update.used` (Vibe 3.2.0+ additionally sends
  `_meta.lastTurnTotalTokens`, a second copy of the reading). Not on `main`:
  (1) `totalTokens` = reading, (2) input capped at the reading, (3) the
  prompt-response path using the reading, (4) `lastTurnTotalTokens`.
- **Solution**: adopt the reading semantics on top of `stepUsage`:
  `mapUsageUpdate` already maps `contextUsed: update.used`; use it (fallback
  `_meta.lastTurnTotalTokens` on 3.2.0+) as the step's `totalTokens` when
  positive, cap the prompt spend at the reading; the prompt-response path
  (no `usage_update` seen) uses the last reading likewise. New ADR-0026
  (renumbered from PR #28's ADR-0014; 0014 and 0023–0025 are taken on `main`), CHANGELOG
  entry, red-first tests (§4). After this PR merges, close PR #28 with a
  comment documenting what was taken over and what stays open.
- **Open decisions**: none blocking. `lastTurnTotalTokens` is inert on the
  installed vibe-acp 3.1.4 and activates in the Vibe 3.2.x round (owner
  decision: 3.2.0-dependent code goes in now).
- **Verified against**: `origin/main` 6a71b43 (`src/vibe-protocol.ts`
  USAGE_UPDATE_META block, `src/acp-client.ts` `mapUsageUpdate`:296-313,
  `stepUsage`:789-812, usage_update handler:889-896 — `contextUsed` is
  captured but unused for `totalTokens`), `refs/remotes/pr/28` (ADR-0014,
  `docs/research/2026-12-02-usage-update-context-reading.md` — research done
  on vibe-acp 3.2.0; that research file exists only on PR #28's ref, not on
  `main`; `used` was also observed on installed 3.1.4 in
  `docs/research/2026-12-07-provider-compaction-loop-and-read-rejections.md`).

## Tasks

1. Red-first tests (`test/acp-client.test.ts`, fake ACP agent, in-memory
   streams, no network, no real `vibe-acp`): assert a step's `totalTokens`
   equals `usage_update.used` (not the counter delta), input is capped at the
   reading, the prompt-response path uses the last reading, and
   `_meta.lastTurnTotalTokens` is used when `used` is absent/0. Must be
   observed RED against 6a71b43; quote the failing assertions in the report.
2. Implement: `src/vibe-protocol.ts` (add `lastTurnTotalTokens` to
   `USAGE_UPDATE_META`, update the comment block), `src/acp-client.ts`
   (`mapUsageUpdate` reading fallback, `stepUsage` signature + reading/cap
   logic, usage_update handler, prompt-response path).
3. Docs: new `docs/adr/0026-usage-total-tokens-is-the-context-reading.md`
   (Accepted 2026-12-22; content adapted from PR #28's ADR-0014, citing PR #28
   as the source of the partial merge), index entry in `docs/adr/README.md`,
   CHANGELOG 0.3.0 entry. All in English (§3).
4. Gates before commit: `npx tsc --noEmit`, `npm run lint`,
   `npm run format:check`, `npx vitest run` — all clean.
5. Commit (`feat:` prefix, §5 body with why + gates), push
   `fix/usage-total-tokens-context-reading`, `gh pr create` base `main`.
   Do NOT touch `package.json` version, the main checkout, or any release
   action (§1).
