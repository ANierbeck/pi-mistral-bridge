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

## Why there were so many rebuilds

- Main flash process from 17:00 UTC: 39 prompts, 35 ended `cancelled`.
- In 33 of 38 new sessions the last context entry before it was a custom message
  that arrived while tools ran (subagent notification, supervisor request,
  intercom message, wait subscription).
- Inferred from `decideFlow` (the reason is not logged): a user-role message
  after the tool results is treated as steering, so the prompt is cancelled and
  the history rebuilt (ADR-0003).

## How good an estimate can be

First reading of each session against prompt length, linear fit per log with a
fixed overhead: 3.5 to 4.8 characters per token, overhead 15k to 25k tokens,
median error 3 to 6%, 90th percentile up to 20%. Text that was never sent
cannot be measured by Vibe; only a complete history makes the reading a
measurement.

## Fix candidates

A. Report what Pi holds: at a rebuild, estimate the tokens left out (full
   rendering without caps minus what was sent) and add them to each reading of
   that ACP session. Needs a new ADR, because it changes ADR-0026.
B. Truncate in the middle: keep the start (compaction summary) and the end.
C. Derive the cap from the model's window instead of a constant. Fewer
   truncations, but every rebuild then sends more tokens.

## The caps and the model windows

Vibe 3.2.3 reports its own compaction threshold as `usage_update.size`, not the
model's window (`vibe/app_server/_runtime.py`, `context_window=compaction_threshold`).
The bridge's logs show a size per
model (corrected 2026-12-26): 400,000 for most, 200,000 for
`mistral-medium-latest` and `devstral*`. Vibe's model catalog lists
windows of 1,048,576 tokens for most models and 262,144 for some.

The second cap, 2,000 characters per tool result, removes as much as the first.
Text between two compactions on 2026-12-23, before and after that cap alone:

| Compaction at (UTC) | full | after the per-result cap |
|---|---|---|
| 10:43 | 921k | 524k |
| 11:30 | 754k | 366k |
| 12:09 | 340k | 208k |
| 12:46 | 609k | 374k |
| 13:34 | 1,088k | 418k |
| 15:36 | 885k | 568k |
| 16:37 | 821k | 497k |
| 17:19 | 872k | 451k |
| 19:47 | 842k | 563k |
| 20:13 | 124k | 117k |

The ACP library Vibe ships reads stdio lines up to 50 MiB by default
(`acp/core.py`), so the transport should not limit a large prompt. Not tested.

## Router side

The 10 failed turns stored only "[router] All 5 candidate(s) failed." as
`errorMessage`, so Pi did not compact. The rate-limit fallback itself worked.

Router 2.1.0, released the same evening and loaded on 2026-12-26, fixes this: a
dead end that compaction would help now starts with `prompt is too long`, and
rate-limit wording is no longer quoted into that message (its CHANGELOG; not
exercised here).

Still relevant for the router:

1. The bridge's reading can be far below the real context until this is fixed.
   Pi's threshold then stays silent and only the router's dead end acts.
2. `mistral-bridge` cuts every request at 200,000 characters, including
   compaction summaries.
3. A model switch makes the bridge rebuild, which costs allowance and history.
4. Not tested: whether the compaction after a dead end finds a summarizer when
   quotas are exhausted.
