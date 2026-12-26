# Request diagnostics implementation plan

> **REQUIRED SUB-SKILL:** Use subagent-driven-development (AGENTS.md §13, §17)
> to implement this plan task by task.

## Status

In progress (2026-12-26). The owner approved the plan, the ADR-0034 field list,
writing the diagnostic always (open decision 1) and the implementation.
ADR-0034 was accepted on 2026-12-26 (open decision 2).
Step 1 is implemented, including the review fixes, and merged with PR #117.
Step 2 is implemented; open decision 3 no longer holds back its pull request.

## Problem

The cost of model switches and rebuilds on this provider cannot be measured.
Pi's session file holds neither the flow of a turn nor the rebuild cause, and
`message.usage` cannot be summed: it holds only the last model call of a message
and can repeat the previous one. Details and sources:
[ADR-0034](../adr/0034-request-diagnostics-on-the-assistant-message.md).

## Solution

One content-free diagnostic `mistral-bridge.request` on every assistant message
of a started prompt. Two steps, one pull request each:

1. **Rebuild data:** `flow`, `rebuildReason`, `sentChars`, `omittedChars`.
2. **Cost data:** `billed`, `contextReading`, `omittedTokens`.

No `usageRepeated` flag (asked for by the router): an all-zero `billed` next to
a non-zero `usage.totalTokens` says the same.

## Open decisions

| # | Question | State |
|---|---|---|
| 1 | Written always, or only behind a config flag? | Decided 2026-12-26: always, numbers and categories only. |
| 2 | Accept ADR-0034? | Yes, accepted on 2026-12-26. |
| 3 | Does the diagnostic survive the router's stream proxy? | Yes, reported by the router session on 2026-12-26: proxy checked by reading and with a fake provider; persistence into the session file by reading Pi's code only. No entry from a real session has been seen yet. |

Out of scope: the router logging why it switched models (router repo), and
reducing the number of rebuilds (separate plan).

## Verified against

`main` at `1c1f2cf`; Pi 1.11.0 (`session-manager.js`, `bug-report.js`);
`@earendil-works/pi-ai` types in `node_modules`. Not verified: the router
proxy, and whether Vibe sends a `usage_update` before a tool call parks.

## Rules for every task

- Worktree with `npm install` done; baseline gates green before the first test.
- Red first. Write the prediction next to each red run (predictive-checks).
- Gates before each commit: `npx tsc --noEmit`, `npm run lint`,
  `npm run format:check`, `npx vitest run`; before the PR also
  `npm run typecheck`, `npm run test:coverage`, `npm run build`.
- Trailer: `Assisted-by: pi coding agent (router/dynamic)`.
- No real `vibe-acp`.

---

## Step 1 — rebuild data (PR 1)

- [x] Task 1: rebuild categories in `decideFlow`
- [x] Task 2: attach the diagnostic
- [x] Review fixes: label hint for `history-diverged`, tests for the dirty
      causes
- [ ] Pull request, review, merge
- [ ] Pointer message to the router session

### Task 1: rebuild categories in `decideFlow`

**Files:** `src/session-map.ts`, `test/session-map.test.ts`

**Red.** In each existing rebuild test (lines ~90-357) add the category, for
example:

```ts
expect(decision).toMatchObject({ flow: 'rebuild', category: 'new-session' });
```

Order of the existing tests: `new-session`, `after-failure` (dirty without a
cause), `model-switch`, `system-prompt-changed`, `tool-batch-unanswered`,
`history-diverged`, `tools-changed`, `thinking-switch`. Add:

```ts
it.each([
  ['abort', 'after-abort'],
  ['dead-turn', 'after-dead-turn'],
  ['failure', 'after-failure'],
] as const)('names the cause of a dirty session: %s', (cause, category) => {
  const state = createSessionState('m');
  markDirty(state, cause);
  expect(
    decideFlow(state, { messages: [], modelAlias: 'm', systemPrompt: '' })
  ).toMatchObject({ flow: 'rebuild', category });
});
```

Prediction: red, `category` missing and `markDirty` not exported.

**Green.** New module `src/request-diagnostics.ts`:

```ts
import type { AssistantMessage } from '@earendil-works/pi-ai';

/** Diagnostic type the bridge puts on its assistant messages (ADR-0034). */
export const REQUEST_DIAGNOSTIC = 'mistral-bridge.request';

export type RebuildReason =
  | 'new-session'
  | 'model-switch'
  | 'tools-changed'
  | 'thinking-switch'
  | 'system-prompt-changed'
  | 'tool-batch-unanswered'
  | 'history-diverged'
  | 'after-abort'
  | 'after-dead-turn'
  | 'after-failure'
  | 'tool-run-ended'
  | 'session-unusable';

/** What the bridge sent for one assistant message. Numbers and categories only. */
export interface RequestInfo {
  flow: 'delta' | 'tool-results' | 'rebuild';
  rebuildReason?: RebuildReason;
  sentChars: number;
  omittedChars: number;
}

export function attachRequest(message: AssistantMessage, info: RequestInfo): void {
  (message.diagnostics ??= []).push({
    type: REQUEST_DIAGNOSTIC,
    timestamp: Date.now(),
    details: { v: 1, ...info },
  });
}
```

In `src/session-map.ts`:

```ts
export type DirtyCause = 'abort' | 'dead-turn' | 'failure';

// SessionState
  /** Why the session is dirty; null while it is clean (ADR-0034). */
  dirtyCause: DirtyCause | null;

// createSessionState
    dirtyCause: null,

export function markDirty(state: SessionState, cause: DirtyCause): void {
  state.dirty = true;
  state.dirtyCause = cause;
}

// FlowDecision
  | { flow: 'rebuild'; reason: string; category: RebuildReason };

// decideFlow
  const rebuild = (category: RebuildReason, reason: string): FlowDecision => ({
    flow: 'rebuild',
    reason,
    category,
  });
  if (state.dirty) {
    return rebuild(
      `after-${state.dirtyCause ?? 'failure'}`,
      'session is dirty (abort/crash/steering) — rebuild (ADR-0003)'
    );
  }
```

Every other `rebuild(...)` call gets its category as first argument, in the
order listed above.

In `src/provider.ts` replace every `….dirty = true` with `markDirty`:

| Site | Cause |
|---|---|
| `runTurn`, signal already aborted | `abort`, through `endAborted` |
| consumeLoop catch (`consume-failed`) | `failure` |
| `attachAbort` | `abort` |
| `finishTurn`, failure path | `error.kind === 'aborted' \|\| live.aborted ? 'abort' : 'failure'` |
| `finishTurn`, `cancelled` | `abort` |
| `handleDeadTurn` | `dead-turn` |
| `endAborted` | `abort` |
| `endWithError` | `failure` |

`runRebuild` sets `state.dirtyCause = null` next to `state.dirty = false`.

Added after the review: two differences that the previous turn explains would
otherwise read as `history-diverged`. A label hint names them; it is read only
by the final fall-through of `decideFlow` and never changes the flow.

```ts
export type DivergenceHint = 'tool-run-ended' | 'after-failure';

// SessionState (createSessionState: null)
  divergenceHint: DivergenceHint | null;

// decideFlow, final fall-through
  return rebuild(state.divergenceHint ?? 'history-diverged', ...);

// finishTurn, before state.pendingToolBatch is cleared
if (turn.ended && state.pendingToolBatch !== null) state.divergenceHint = 'tool-run-ended';
else state.divergenceHint = failure !== null ? 'after-failure' : null;
```

`runRebuild` sets `state.divergenceHint = null` too.

Commit: `refactor: name the cause of every rebuild`

### Task 2: attach the diagnostic

**Files:** `src/provider.ts`, `test/provider.test.ts`, `CHANGELOG.md`,
`README.md`

**Red.** New describe block `request diagnostics (ADR-0034)`:

```ts
const details = (m: AssistantMessage) =>
  m.diagnostics?.find((d) => d.type === REQUEST_DIAGNOSTIC)?.details;

it('marks the first turn as a rebuild and the next one as a delta', async () => {
  const h = makeProvider({ promptScript: textTurnScript });
  try {
    const messages = [user('hello')];
    const first = await collectStream(
      h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
    );
    expect(details(first.message)).toMatchObject({
      v: 1,
      flow: 'rebuild',
      rebuildReason: 'new-session',
      sentChars: h.prompts()[0].params.prompt[0].text.length,
      omittedChars: 0,
    });

    const second = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([...messages, first.message, user('again')]), {
        sessionId: 'pi-1',
      })
    );
    expect(h.sessionNews()).toBe(1); // the diagnostic does not change the digest
    expect(details(second.message)).toMatchObject({ flow: 'delta', sentChars: 5 });
    expect(details(second.message)).not.toHaveProperty('rebuildReason');
  } finally {
    await h.provider.dispose();
  }
});
```

Add two more tests:

- Cut rebuild, in the ADR-0033 describe block with `SMALL_WINDOW` and
  `LONG_TEXT`: `omittedChars` equals
  `renderTranscript(messages).length - sentTranscript(h).length`.
- Tool turn, following `counts the cut in the reading of a turn that parks on a
  tool batch`: the parked message has `flow: 'rebuild'`; the message after the
  tool result has `flow: 'tool-results'`, `sentChars` equal to the length of the
  result text, `omittedChars: 0`.

Prediction: three tests red, `details(...)` is `undefined`.

**Green.** `startTurn` takes a last parameter `info: RequestInfo` and calls
`attachRequest(turnStream.message, info)` after `newTurnStream`.

Delta branch of `runTurn`:

```ts
const sentChars =
  typeof input === 'string'
    ? input.length
    : input.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0);
// startTurn(..., { flow: 'delta', sentChars, omittedChars: 0 })
```

Tool-results branch, directly after `newTurnStream`:

```ts
attachRequest(turnStream.message, {
  flow: 'tool-results',
  // only still-pending calls: deliverResults ignores a result whose call the
  // pre-emptive timeout already answered
  sentChars: results
    .filter((r) => live.scope.isPending(r.callId))
    .flatMap((r) => r.content)
    .reduce((n, c) => n + (c.type === 'text' ? c.text.length : 0), 0),
  omittedChars: 0,
});
```

Dead-turn retry (ADR-0010): the corrective prompt belongs to the same message,
so `consumeLoop` adds its length with `addSentChars` after `prompt()`
succeeded:

```ts
export function addSentChars(message: AssistantMessage, chars: number): void {
  const details = message.diagnostics?.find((d) => d.type === REQUEST_DIAGNOSTIC)?.details;
  if (details) details['sentChars'] = (details['sentChars'] as number) + chars;
}
```

`runRebuild`: declare `let sentChars = 0;` before the `try`, set
`sentChars = promptText.length;` before `session.prompt(promptText)`, and pass:

```ts
{
  flow: 'rebuild',
  rebuildReason:
    args.decision.flow === 'rebuild'
      ? args.decision.category
      : args.decision.flow === 'delta'
        ? 'session-unusable'
        : 'tool-run-ended',
  sentChars,
  omittedChars: Math.max(0, fullTranscript.length - transcript.length),
}
```

CHANGELOG "Unreleased": one `Added` line. README: the field table from
ADR-0034 under a "Diagnostics" heading.

Commit: `feat: record flow and rebuild cause on each assistant message`

**After merge:** pointer message to the router session (AGENTS.md §18) with the
commit, this plan's path and open decision 3.

---

## Step 2 — cost data (PR 2, after open decision 3)

- [x] Task 3: billed tokens per message
- [x] Review fixes: own counter baseline for `billed`, seal on dispose and
      consume failure
- [ ] Pull request (waits for open decision 3), review, merge

### Task 3: billed tokens per message

**Files:** `src/acp-client.ts`, `src/request-diagnostics.ts`,
`src/provider.ts`, `test/provider.test.ts`, `CHANGELOG.md`, `README.md`

**Red.** In the same describe block:

```ts
/** Two model calls in one prompt: counters grow twice. */
const twoStepScript: PromptScript = async (params, agent) => {
  for (const [promptTokens, completionTokens, cachedTokens, used] of [
    [80, 20, 5, 100],
    [200, 50, 15, 130],
  ]) {
    await sendUpdate(agent, params.sessionId, {
      sessionUpdate: 'usage_update',
      used,
      size: 200_000,
      _meta: {
        promptTokens,
        completionTokens,
        cachedTokens,
        totalTokens: promptTokens + completionTokens,
        steps: 1,
      },
    });
  }
  return { stopReason: 'end_turn' };
};

it('reports every call of a message in billed', async () => {
  const h = makeProvider({ promptScript: twoStepScript });
  try {
    const { message } = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(details(message)).toMatchObject({
      billed: { input: 185, output: 50, cacheRead: 15 },
      contextReading: 130,
      omittedTokens: 0,
    });
    expect(message.usage.output).toBe(30); // the last call only
  } finally {
    await h.provider.dispose();
  }
});
```

Add:

- Two turns with `textTurnScript` (same counters twice): the second message has
  `billed: { input: 0, output: 0, cacheRead: 0 }` and
  `usage.totalTokens > 0`.
- Cut rebuild: `contextReading: 100`, `omittedTokens` equals the value of the
  `omittedTokens(h, messages)` helper.
- Tool turn: `billed` of the parked message plus `billed` of the following
  message equals the script's final counters.

Prediction: red, `billed` missing.

**Green.** `AcpSession` in `src/acp-client.ts` accumulates the uncapped growth
per counter snapshot, so a counter reset between two takes loses nothing.
`billed` keeps its own cumulative baseline, apart from the one behind
`message.usage`:

```ts
private feedBilled(cumulative: Usage): void {
  const growth = counterGrowth(this.billedBaseline ?? toUsage(0, 0, 0, 0), cumulative);
  this.billedPrompt += growth.input;
  this.billedCompletion += growth.output;
  this.billedCached += growth.cacheRead;
  this.billedBaseline = cumulative;
}

/** Counter growth since the previous call; clears the accumulators. */
takeBilled(): { input: number; output: number; cacheRead: number }

/** Vibe's last context reading; 0 while unknown. */
get contextReading(): number
```

`counterGrowth(base, cumulative)` returns the per-counter difference, or
`cumulative` after a reset; `stepUsage` uses it too. Every `usage_update` with
counters feeds `billed`. A prompt that streamed none feeds its response usage
only if it is the session's first prompt and nothing has been counted
(research note section 5). A response without a `usage` object no longer zeroes
the `message.usage` baseline.

`src/request-diagnostics.ts`, additive because the dead-turn retry (ADR-0010)
finishes one message twice:

```ts
export function sealCost(message: AssistantMessage, cost: RequestCost): void {
  const details = message.diagnostics?.find((d) => d.type === REQUEST_DIAGNOSTIC)?.details;
  if (!details) return;
  const before = details['billed'] as RequestCost['billed'] | undefined;
  details['billed'] = {
    input: (before?.input ?? 0) + cost.billed.input,
    output: (before?.output ?? 0) + cost.billed.output,
    cacheRead: (before?.cacheRead ?? 0) + cost.billed.cacheRead,
  };
  if (cost.contextReading > 0) details['contextReading'] = cost.contextReading;
  details['omittedTokens'] = cost.omittedTokens;
}
```

`src/provider.ts`:

```ts
private sealTurnCost(live: LiveTurn): void {
  if (live.current.ended) return; // a delivered message stays as it is
  sealCost(live.current.message, {
    billed: live.session.takeBilled(),
    contextReading: live.session.contextReading,
    omittedTokens: live.state.omittedTokens,
  });
}
```

Called at the top of `finishTurn`, in `emitBatch` before the `done` event, in
`dispose` before `endAborted` and in the last-resort catch of the consume loop.

CHANGELOG and README: add the three fields.

Commit: `feat: record billed tokens and the context reading per message`
