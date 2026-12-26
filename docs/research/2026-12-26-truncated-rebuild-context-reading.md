# Truncated rebuilds make Pi's context grow without compaction

Date: 2026-12-26. Code at `0cb1fe7` (0.5.1), pi 1.11.0, vibe-acp 3.2.3.
Sources: source code and the bridge's debug logs of 2026-12-23. No paid run.

## Symptom

On 2026-12-23 a long router session reached about 379k estimated input tokens
(router estimate) while the bridge reported 86k to 103k. Pi did not compact.
When the Claude quota ran out, no model could take the request (see
`2026-12-23-router-findings-read-guard-and-fallback.md`).

## Cause

1. `renderTranscript` caps a rebuilt history at `DEFAULT_MAX_TRANSCRIPT_CHARS`
   = 200,000 characters (`src/transcript.ts`), for every model and window.
2. Vibe therefore holds only the capped history, and its
   `usage_update.used` describes that.
3. The bridge reports this reading as `usage.totalTokens` (ADR-0026). Pi takes
   it as the size of its own context, so the threshold is never reached while
   Pi's history keeps growing.
4. Pi compacted only when another provider answered and reported the real size.

ADR-0026 is right while Vibe holds the same history as Pi. After a capped
rebuild it does not.

## Measurements

- Rebuild prompts from 17:00 UTC in the main process of one flash model: 37,
  of which 33 were head-truncated. First readings after a full-cap rebuild:
  about 80k to 89k tokens.
- Pi's compaction summary is the first message of the context. It was present
  in 4 of those 37 prompts, the untruncated ones. In the other 33 the model
  worked without the goal, constraints and decisions.
- Summarization requests pass the same cap: 62 of 746 logged ones were
  head-truncated, so those summaries never saw the start of their input.
- `router/dynamic` advertises a 250k window.

Not checked: why nearly every turn on that day was a rebuild.

## Fix candidates

A. Report what Pi holds: at a rebuild, estimate the tokens left out (full
   rendering without caps minus what was sent) and add them to each reading of
   that ACP session. Needs a new ADR, because it changes ADR-0026.
B. Truncate in the middle: keep the start (compaction summary) and the end.
C. Derive the cap from the model's window instead of a constant. Fewer
   truncations, but every rebuild then sends more tokens.

Outside this repo: the router's final error carries no overflow pattern. Pi
also ignores overflow patterns in a message that matches `rate limit`
(`pi-ai` `utils/overflow.js`), so an added pattern is not enough while the
same message lists rate-limit failures.
