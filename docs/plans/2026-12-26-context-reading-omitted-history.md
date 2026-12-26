# Context reading after a capped rebuild Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Status:** proposed (2026-12-26).

**Problem:** after a capped rebuild the bridge reports a context size far below
Pi's, so Pi does not compact. See
`docs/research/2026-12-26-truncated-rebuild-context-reading.md`.

**Solution:** ADR-0033: add the omitted tokens, estimated at rebuild, to
`totalTokens`.

**Open decisions:**

1. Also lift the cap to the model's window, so that Vibe holds the whole history
   and its reading is a measurement? Costs more allowance per rebuild. Needs its
   own ADR; ADR-0033 stays as the fallback for histories above the window.
2. Rebuilds caused by messages arriving while tools run are a separate problem
   and get a separate plan.

**Verified against:** `0cb1fe7`, pi 1.11.0, vibe-acp 3.2.3.

---

### Task 1: omitted tokens in the reading (one worker, red first)

**Files:**
- Modify: `src/session-map.ts` (`SessionState`), `src/provider.ts` (rebuild
  render; `case 'usage'`; the settled-result usage write)
- Test: `test/provider.test.ts`

**Step 1: failing tests** (`makeProvider`, `textTurnScript`, `contextOf`,
`collectStream`; the fake reports `totalTokens` 100):

1. A first turn whose user message is 300,000 characters reports
   `totalTokens = 100 + ceil((full - sent) / 4)`, where
   `full = renderTranscript(messages, { maxChars: Infinity, maxToolResultChars: Infinity }).length`
   and `sent = renderTranscript(messages).length`. `input`, `output` and
   `cacheRead` are unchanged.
2. A tool result of 40,000 characters counts its omitted part the same way.
3. A following delta turn in the same ACP session carries the same addition.
4. A later rebuild with a short history reports `totalTokens` 100.
5. A turn with all-zero usage stays all zero.

**Step 2:** `npx vitest run test/provider.test.ts` — tests 1 to 3 FAIL with
`totalTokens` 100. Tests 4 and 5 are verification tests and pass at once.

**Step 3: implementation.** Add `omittedTokens: number` to `SessionState`
(initially 0). At the rebuild render:

```ts
const transcript = renderTranscript(context.messages);
const uncapped = renderTranscript(context.messages, {
  maxChars: Number.POSITIVE_INFINITY,
  maxToolResultChars: Number.POSITIVE_INFINITY,
});
state.omittedTokens = Math.ceil(Math.max(0, uncapped.length - transcript.length) / 4);
```

Both usage writes go through one helper that returns a copy (the client reuses
usage objects) and leaves a zero `totalTokens` alone:

```ts
function withOmitted(usage: Usage, omitted: number): Usage {
  if (omitted === 0 || usage.totalTokens === 0) return usage;
  return { ...usage, totalTokens: usage.totalTokens + omitted };
}
```

**Step 4:** `npx tsc --noEmit && npm run lint && npm run format:check && npx vitest run`.

**Step 5:** CHANGELOG entry, commit
`fix: count history omitted by the rebuild cap in the context reading`.

### Task 2: review and PR

Independent review (`requesting-code-review`), ADR-0033 set to Accepted on the
owner's word, PR. Release only on explicit approval.
