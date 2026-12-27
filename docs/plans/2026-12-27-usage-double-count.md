# Repeated token counters are counted twice

## Status

Done (2026-12-27). The owner accepted ADR-0038 and this plan; the tasks below are
implemented.

## Problem

A message that receives no new token counters carries the previous message's
`usage.input`, `usage.output` and `usage.cacheRead`
(`repeatLastStep`, `src/acp-client.ts`). Pi sums these over assistant messages,
so the session totals count the same model call twice.

## Solution

Zero these three fields when the message's accumulated `billed` is all zero;
keep `totalTokens`
([ADR-0038](../adr/0038-no-usage-parts-without-new-counters.md)).

## Open decisions

None.

## Verified against

Commit `27e4cf8` (`main`, 0.6.0) for `src/`; pi 1.12.0, vibe-acp 3.2.3.
Checked in code: `stepUsage`, `repeatLastStep`, `stepFromResponse`, `takeBilled`
(`src/acp-client.ts`), `sealTurn` and `finishTurn` (`src/provider.ts`),
`sealCost` (`src/request-diagnostics.ts`). Not checked: a real run that
reproduces the double count after the fix.

## Tasks

One `worker` subagent, red-first (AGENTS.md §4, §13). Files:
`src/request-diagnostics.ts`, `src/provider.ts`, `test/provider.test.ts`,
`README.md`, `CHANGELOG.md`.

### 1. Driving tests (must be red before task 2)

In `test/provider.test.ts`, using the existing `makeProvider`, `collectStream`,
`sendUpdate`, `textTurnScript` and `details` helpers:

- [x] Repeated counters: extend the test "reports an all-zero billed next to a
      non-zero usage when the counters repeat (ADR-0034)": the second message has
      `input`, `output`, `cacheRead` equal to `0` and `totalTokens` above `0`.
      Rename it to match.
- [x] Tool batch: a message delivered as `toolUse` that only saw repeated
      counters has zero parts.
- [x] Failure: a message that saw only repeated counters and then ends in
      `error` has zero parts.
- [x] 2nd prompt without any `usage_update`, with usage in the response: zero
      parts (pins the ADR-0038 consequence).

### 2. Implementation

- [x] `src/request-diagnostics.ts`: export a predicate that is true only when the
      message has a request diagnostic and its `billed` is all zero.
- [x] `src/provider.ts`: one helper that zeroes the three fields when the
      predicate holds. Call it in `sealTurn` after `sealCost`, and in
      `finishTurn` after `turn.message.usage = piUsage(result.usage, live)`,
      which overwrites the sealed value.

### 3. Verification tests (expected to pass at once)

- [x] Dead turn: new counters in the dead response, only repeats in the
      corrective one: the parts are kept.
- [x] First prompt of a session without `usage_update`: the response-derived
      parts are kept.

Existing tests that now fail are reported with their assertion, not rewritten to
pass without a reason.

### 4. Documentation

- [x] `README.md`, Diagnostics: the paragraph about a non-zero `totalTokens` next
      to an all-zero `billed` says that `input`, `output` and `cacheRead` are `0`
      there.
- [x] `CHANGELOG.md`: `## Unreleased`, `### Fixed`.

### 5. Gates

`npm run typecheck`, `npm run lint`, `npm run format:check`,
`npm run test:coverage` (floors unchanged), `npm run build`, with
`NODE_OPTIONS=` cleared. One commit, `fix:` prefix, `Assisted-by` trailer.
