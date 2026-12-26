# One large rebuild prompt against the real vibe-acp

Date: 2026-12-26. Code at `3a2d221`, vibe-acp 3.2.3. Script:
`spikes/large-rebuild-run.ts`. Owner-approved run: one `session/prompt` on
`mistral-vibe-cli-latest` (alias `mistral-medium-3.5`). One prompt was sent,
none retried.

## Question

What happens to a rebuild prompt that fills the budget for a 400,000-token
window on a model reported to have a 262,144-token window: accepted, rejected,
or compacted by Vibe?

## Result

**Accepted, after Vibe compacted the context.** The turn ended with `end_turn`
and the reply was `ZORVALTINE PELMARIQUE`: both markers, nothing else. Vibe sent
a tool call `Compacting context` / `Context compacted`
(`_meta.checkpoint_kind: "compaction"`). No error reached the bridge.

## Setup

- Driven through `MistralProvider`, `src/` unchanged, no Pi tools, debug off,
  no thinking level requested.
- The model object's `contextWindow` was set to 400,000 by the script. Pi's
  registry has no window for this id, so no registry limit applied.
- Synthetic history: 13 messages of log-like, code-like and note-like text with
  random hex ids. One marker word in the first message, one at the end of the
  newest message, which asks for both and nothing else.
- A guard on the child's stdin forwards at most one `session/prompt`, and only
  if the ACP session reports the expected model. Both rules were checked with a
  fake agent first.

## Size

| Item | Value |
|---|---|
| Budget | 1,172,500 chars |
| Full transcript | 1,202,247 chars |
| Sent transcript | 1,172,500 chars |
| Whole prompt | 1,174,152 chars (1,174,168 bytes) |
| `omittedTokens` (bridge) | 7,437 |
| Rough offline estimate of the sent transcript | 338,992 tokens (3.46 chars/token) |

The estimate is a heuristic (digits and symbols one token each, letter runs one
per started 7 letters), not a tokenizer.

## `usage_update`

`atMs` is counted from the prompt; the first two arrived before it was sent.

| atMs | used | size | steps | promptTokens | completionTokens | cachedTokens | totalTokens | lastTurnTotalTokens |
|---|---|---|---|---|---|---|---|---|
| before | 0 | 400,000 | 0 | 0 | 0 | 0 | 0 | 0 |
| before | 0 | 200,000 | 0 | 0 | 0 | 0 | 0 | 0 |
| 572 | 0 | 200,000 | 1 | 0 | 0 | 0 | 0 | 0 |
| 60,574 to 240,577 (four ticks) | 0 | 200,000 | 1 | 0 | 0 | 0 | 0 | 0 |
| 286,841 and 287,218 | 0 | 200,000 | 1 | 262,071 | 73 | 131,328 | 262,144 | 262,144 |
| 293,522 | 0 | 200,000 | 2 | 262,071 | 73 | 131,328 | 262,144 | 262,144 |
| 293,598 and 293,609 | 29,355 | 200,000 | 2 | 291,415 | 84 | 131,328 | 291,499 | 29,355 |

- Prompt response: `stopReason` `end_turn`, `inputTokens` 291,415,
  `cachedReadTokens` 131,328, `outputTokens` 84, `totalTokens` 291,499.
- Pi's message: `stopReason` `stop`, `input` 29,344, `cacheRead` 0, `output` 11,
  `totalTokens` 36,792 (29,355 + 7,437 omitted), cost 0.

## Timing

| Item | Value |
|---|---|
| Prompt sent to first chunk from Vibe (reply text) | 293.5 s |
| Prompt sent to prompt response | 293.6 s |
| `streamSimple` call to first Pi delta (the bridge's keep-alive line) | 61.9 s |
| `streamSimple` call to end | 295.5 s |

## Other observations

- The bridge logged the anomaly `usage-implausible` (262,144 total against a
  reported size of 200,000).
- No permission request. The only tool call was Vibe's compaction. Nothing
  matching errors or compaction appeared on the child's stderr.
- Vibe replaced the session title during the turn (`session_info_update`).
  Whether that cost a model call is not visible.
- No `vibe-acp` child of the run stayed alive.

## Models offered, with the bridge's window before any usage report

| Model id | Alias | contextWindow | Source |
|---|---|---|---|
| `mistral-large-4-0` | same | 128,000 | bridge fallback |
| `mistral-5-0-flash` | same | 128,000 | bridge fallback |
| `mistral-5-0-nano` | same | 128,000 | bridge fallback |
| `mistral-vibe-cli-latest` | `mistral-medium-3.5` | 128,000 | bridge fallback |
| `devstral-small-latest` | `devstral-small` | 128,000 | bridge fallback |
| `devstral` | `local` | 128,000 | bridge fallback |
| `zai-glm-5-3` | same | 1,048,576 | Pi's registry |
| `zai-glm-5-3-flash` | same | 1,048,576 | Pi's registry |
| `deepseek-v4-1-flash-1017` | same | 1,048,576 | Pi's registry |

The free id `zai-glm-5-3-flash-vibe-free` was not offered.

## What can be concluded

- A prompt of this size does not fail on this setup: Vibe compacts and answers.
- Vibe's reported size for this model ended at **200,000**, not 400,000. The
  session first reported 400,000, then 200,000, both before the prompt. By the
  code (`onUsageContextSize` to `noteContextSize`), the bridge would hold
  200,000 after this turn, which gives a budget of 542,500 chars. The 400,000
  premise of this run therefore does not describe what the bridge does for this
  model after a turn. That budget was not exercised.
- Input plus output of the first reported model call is exactly 262,144
  (262,071 + 73), consistent with a 262,144-token limit that the call ran into.
- Vibe did not work on the history as sent: the context after the turn was
  29,355 tokens. The turn spent 291,499 tokens in total for one
  `session/prompt`.
- After such a compaction the reading the bridge passes to Pi (36,792) is far
  below what Pi holds. The omitted-token correction covers only the bridge's own
  cut, not Vibe's compaction.

## What cannot be concluded from one run

- The real token count of the prompt. No reading states it; the first reported
  input sits at the limit, so the request was probably shortened or bounded
  somewhere, but not whether by Vibe or by the API.
- Which of the two calls did what. That the 262,144 call produced the summary
  and the 29,344 call the answer is an inference from the order of the readings.
- What the summary kept. Both markers survived once, with markers placed at the
  two ends; this says nothing about the content between them.
- Why 131,328 tokens were a cache read in a run with one prompt. An earlier
  internal attempt on the same prefix would explain it; nothing on the wire
  shows one.
- Which model served the compaction call. The session reported
  `mistral-medium-3.5` when the prompt was sent.
- Whether the outcome is stable, or how long compaction usually takes.

## Correction (2026-12-26): two sessions, not one

The statements above that the session first reported 400,000 and then 200,000
are most likely wrong. The script's stdout tap watched both `vibe-acp`
processes and stored no session id: the 400,000 fits the model discovery
session, the 200,000 the pinned one. A later measurement saw a pinned session
report 200,000 once and a discovery session 400,000
(`2026-12-26-vibe-compaction.md`). The attribution for this run is an
inference.

## Sizes reported in normal use

Added by counting `usage_update.size` per session model in the bridge's debug
logs from 2026-11-27 on (346 files, this run not separated out):

| Model | size |
|---|---|
| `mistral-large-4-0`, `mistral-5-0-flash`, `mistral-5-0-nano` | 400,000 |
| `zai-glm-5-3`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` | 400,000 |
| `mistral-medium-latest`, `devstral-small`, `local` | 200,000 |

So in normal use the budget for the medium model is 128,000-based (315,700
chars) before the first reading and 200,000-based (542,500 chars) after it.
What the table does not cover: before the first reading, the models Pi's
registry lists with 1,048,576 tokens get a budget of about 3.2 million chars,
although Vibe reports 400,000 for them once a turn runs. That case was
calculated, not exercised.

Note (2026-12-26, after the run): ADR-0033 now limits the budget to that of a
400,000-token window, so the 1,048,576 case gives 1,172,500 chars, not about
3.2 million. The 128,000-based figure above holds for `mistral-vibe-cli-latest`;
for `mistral-medium-latest` Pi's registry lists 262,144, which gives about
738,000 chars before the first reading.
