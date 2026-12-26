# Rebuild cap from the model window Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Status:** done (2026-12-26). Tasks 1 to 3 are done, ADR-0033 is accepted,
the branch is merged with PR #116 (`1c1f2cf`) and the change is released in
0.6.0.

**Problem:** a rebuild cuts Pi's history to fixed caps, so information is lost,
Vibe reports a context far below Pi's and Pi does not compact. See
`docs/research/2026-12-26-truncated-rebuild-context-reading.md`.

**Solution:** ADR-0033: cap from the model's window, shorten only what does not
fit, and count what was cut in `totalTokens`.

**Open decisions:** none for this problem. Frequent rebuilds (messages arriving
while tools run) are a separate problem and get a separate plan.

**Verified against:** `0cb1fe7`, pi 1.11.0, vibe-acp 3.2.3 (claims about the
old behaviour). Progress checked against the git log up to `6ba6bbf` and
`docs/research/2026-12-26-large-rebuild-real-run.md`. A red run is ticked only
where a commit message records it.

Each task is one commit by one worker, red first (§4), with the gates
`npx tsc --noEmit && npm run lint && npm run format:check && npx vitest run`.

---

### Task 1: the renderer shortens only what does not fit

**Files:** `src/transcript.ts`, `test/transcript.test.ts`

**Step 1: failing tests** (done, `4518306`)

1. `transcriptBudgetChars`: 400,000 gives 1,172,500; 128,000 gives 315,700;
   15,000 gives 13,125 (the 25% floor).
2. `renderTranscript(messages)` keeps a 40,000-character tool result whole.
3. With `maxChars` just below the full length, the oldest tool result is cut
   (`TRUNCATED_MARKER`) and the newer one stays whole.
4. With `maxChars` below what shortened tool results give, the first message
   stays, `HEAD_TRUNCATED_MARKER` follows it, the newest message stays and the
   result is at most `maxChars` long.
5. A first message longer than `maxChars`: cut from the head as today.

The two existing truncation tests are adapted: tool results are now cut only
with a `maxChars` that requires it.

**Step 2:** `npx vitest run test/transcript.test.ts` — 1 to 4 FAIL. (Not
recorded for `4518306`; recorded for the tests added in `02482a2`.)

**Step 3: implementation** (done, `4518306`, `02482a2`, `4981e91`)

```ts
const WINDOW_SHARE = 0.9;
const WINDOW_MIN_SHARE = 0.25;
const RESERVED_TOKENS = 25_000;
const MIN_CHARS_PER_TOKEN = 3.5;

export function transcriptBudgetChars(contextWindow: number): number {
  const tokens = Math.max(
    contextWindow * WINDOW_SHARE - RESERVED_TOKENS,
    contextWindow * WINDOW_MIN_SHARE
  );
  return Math.floor(tokens * MIN_CHARS_PER_TOKEN);
}
```

In `renderTranscript`: remove `DEFAULT_MAX_TRANSCRIPT_CHARS` (no `maxChars`
means no limit). Render all parts in full. While the joined length exceeds
`maxChars`, replace the next tool result, oldest first, by its rendering with
`maxToolResultChars`. If it still exceeds, move today's head cut into
`keepTail(text, maxChars)` unchanged and return
`first + '\n\n' + keepTail(rest, maxChars - first.length - 2)`, or
`keepTail(all, maxChars)` when `first + '\n\n'`, the marker and the whole newest
part do not fit `maxChars` together.

**Step 4:** gates (done). **Step 5:** commit
`fix: shorten a rebuild transcript only when it does not fit` (done, `4518306`).

### Task 2: the provider uses the model window and counts what was cut

**Files:** `src/session-map.ts` (`SessionState`), `src/provider.ts` (rebuild
render; `case 'usage'`; the settled-result usage write), `test/provider.test.ts`

**Step 1: failing tests** (done, `40b4909`; `makeProvider`, `textTurnScript`; the fake reports
`totalTokens` 100):

1. `contextWindow: 400_000` and a 300,000-character user message: the prompt
   holds it whole; `totalTokens` is 100.
2. `contextWindow: 15_000`, same message: the prompt's transcript is at most
   13,125 characters; `totalTokens` is `100 + ceil((full - sent) / 4)`;
   `input`, `output`, `cacheRead` unchanged.
3. A following delta turn in that ACP session carries the same addition.
4. A later rebuild with a short history reports 100.
5. A turn with all-zero usage stays all zero.

**Step 2:** 1 to 3 FAIL; 4 and 5 are verification tests. (Red run not recorded.)

**Step 3: implementation** (done, `40b4909`). `SessionState.omittedTokens: number` (initially 0).
At the rebuild render:

```ts
const maxChars = transcriptBudgetChars(model.contextWindow);
const transcript = renderTranscript(context.messages, { maxChars });
const full = renderTranscript(context.messages);
state.omittedTokens = Math.ceil(Math.max(0, full.length - transcript.length) / 4);
```

Both usage writes go through one helper that returns a copy (the client reuses
usage objects):

```ts
function withOmitted(usage: Usage, omitted: number): Usage {
  if (omitted === 0 || usage.totalTokens === 0) return usage;
  return { ...usage, totalTokens: usage.totalTokens + omitted };
}
```

**Step 4:** gates (done). **Step 5:** CHANGELOG entry, commit
`fix: size the rebuild cap by the model window and count what was cut` (done,
`40b4909`).

**Follow-up (owner decision 2026-12-26):** the budget's window is the smaller of
`model.contextWindow` (128,000 when not a positive number) and Pi's registry
window for the API id (`ModelCatalog.registryContextWindowFor`), commit
`fix: limit the rebuild cap by the registry window of the model` (done,
`015c422`).

**Follow-up (owner decision 2026-12-26):** that window is also never more than
400,000 tokens (`VIBE_LARGEST_REPORTED_CONTEXT_SIZE`, `src/vibe-protocol.ts`),
the largest `usage_update.size` observed, commit
`fix: never size the rebuild cap above a 400,000 token window` (done).

### Task 3: real run, review, PR

1. (done, `71d9112`) One rebuild of about one million characters against the real `vibe-acp`,
   cheapest model, one prompt (about 300,000 input tokens). **Needs the owner's
   approval for this run.** Result goes to `docs/research/`. Run on
   `mistral-vibe-cli-latest`; see
   `docs/research/2026-12-26-large-rebuild-real-run.md`. Deviation: not the
   cheapest model. The owner chose the medium model, the case with the small
   window, after the approved free id turned out not to be offered.
2. (done, PR #116) Independent review (`requesting-code-review`), ADR-0033 set to Accepted on
   the owner's word, PR. Release only on explicit approval.
