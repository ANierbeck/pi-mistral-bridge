# Bracketed run_typescript dead-turn detection — plan

## Status

Done (2026-12-29). The owner approved this plan and ADR-0043 on 2026-12-29.
Tasks 1-5 are complete: documentation in `c2608e0`, red-first tests and fix in
`bc1c17f` (red evidence in its body), gates green on Node 26.15.1 and Node
22.24.0 with 20 files / 1653 tests and unchanged coverage. Task 6 (review and
pull request) is tracked on the pull request. Not released.

## Problem

On 2026-12-29 a response with a line-initial `[run_typescript]` header and no
real `toolCall` was delivered as a normal stop. The dead-turn detector only
recognises the dash header `--- run_typescript ---`, so no corrective prompt,
no dead-text replacement and no dead-turn diagnostic ran. Evidence and limits:
[the incident research](../research/2026-12-29-run-typescript-bracket-imitation.md).

## Solution

Extend the existing run-typescript header pattern with one exact alternative,
`[run_typescript]`, using the same line boundaries as the dash form. Keep the
corrective flow unchanged and prove it with detector and provider regression
tests. Record the detector semantics in ADR-0043.

## Open decisions

None for this narrow shape. Generic bracketed headers, `HISTORY_PREAMBLE`
changes, model/router measures and the separate aborted turns at 15:42 UTC are
out of scope and need their own plans. The pending ADR-0042 context correction
is independent.

## Verified against

`main` at `f35aa98`; Pi 1.12.0; vibe-acp 3.2.3; Node 26.15.1 for the baseline.
Baseline gates exited 0 in the controller run; the worker protocol recorded 20
files / 1648 tests and coverage 95.36 / 89.67 / 93.7 / 97.01 with unchanged
thresholds. Node 22.24.0 is required for the final gates. No real `vibe-acp`
run was made.

## Test list (predictive-checks)

Driving tests — every one must be observed RED against the unfixed implementation:

- D1: an exact `[run_typescript]` line with synthetic code and a closing tag is
  detected.
- D2: indented, blockquoted, trailing-whitespace and CRLF bracketed headers are
  detected.
- D3: two bracketed dead responses produce exactly one corrective prompt and
  then the explicit ADR-0010 error, with both dead texts replaced and a
  dead-turn diagnostic recorded.

Verification tests — expected to pass before and after the fix:

- V1: inline mentions, mid-line mentions and a bracketed header with trailing
  prose stay undetected.
- V2: plain `tools.mcp_…` code lines stay undetected (existing test).
- V3: any real `toolCall` suppresses detection (existing dash control plus a
  bracketed variant).
- V4: all existing dash-header tests remain green unchanged.

Before every check, record a falsifiable prediction. D1/D2 are predicted to
fail with an assertion expected true but received false. D3 is predicted to
fail because the turn stops normally after one prompt instead of ending as an
error after two. A compile error, import error or any other failure reason is
Incorrect: stop and diagnose, do not change production behavior to hide it.
Record the actual red output in the implementation commit body (AGENTS.md §4).

## Tasks

### Task 1: Document the incident and the decision

Files:
- Create: `docs/research/2026-12-29-run-typescript-bracket-imitation.md`
- Create: `docs/adr/0043-dead-turn-detector-recognises-bracketed-run-typescript.md`
- Create: `docs/plans/2026-12-29-run-typescript-bracket-detector.md`
- Modify: `docs/adr/README.md` (add the Proposed 0043 row)

After owner approval, commit these documents before any production edit. On
ADR acceptance, change its Status line to Accepted (2026-12-29), update the
index row, and add the amendment references to the ADR-0010 and ADR-0039 index
rows. Never edit an already accepted ADR file.

### Task 2: Add and activate the driving tests, observe RED

Files:
- Modify: `test/transcript.test.ts` (run_typescript header describe block)
- Modify: `test/provider.test.ts` (dead-turn corrective retry describe block)

Add the tests as `it.todo` first. Activate D1 and run:

```bash
npx vitest run test/transcript.test.ts
```

Prediction: D1 fails because `findImitatedToolCallText` returns false. Activate
D2 and repeat; prediction: the same assertion failure for the bracketed
variants, while every dash control stays green. Activate D3 and run:

```bash
npx vitest run test/provider.test.ts
```

Prediction: the message has `stopReason: stop` and only one prompt, not error
and two prompts. Save the exact red summaries for the commit body.

D1/D2 fixture (synthetic):

```ts
const text =
  '[run_typescript]\nawait tools.mcp_pi_27.pi__bash({ command: "echo ok" });\n[/run_typescript]';
expect(findImitatedToolCallText([{ type: 'text', text }])).toBe(true);
```

D2 also covers exactly these lines:

```ts
'   [run_typescript]'
'> [run_typescript]'
'> > [run_typescript]'
'[run_typescript] \t'
'[run_typescript]\r\ncode\r\n'
```

D3 uses the existing `makeProvider`, `collectStream`, `sendUpdate`,
`PromptScript`, `PROMPT_RESPONSE_USAGE`, `CORRECTIVE_PROMPT`,
`DEAD_TEXT_NOTICE`, `DEAD_AGAIN_FAILURE_TEXT` and `deadTurnDetails` helpers.
Its prompt script emits the synthetic D1 text and returns stop reason
`end_turn` with the same usage shape as `deadTurnScript`. Its assertions are:

```ts
expect(first.message.stopReason).toBe('error');
expect(h.prompts()).toHaveLength(2);
expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
expect(first.message.content).toEqual([
  { type: 'text', text: DEAD_TEXT_NOTICE },
  { type: 'text', text: DEAD_TEXT_NOTICE },
  { type: 'text', text: DEAD_AGAIN_FAILURE_TEXT },
]);
expect(deadTurnDetails(first.message)).toBeTruthy();
```

Dispose the provider in `finally`, as the neighboring tests do.

### Task 3: Activate verification tests

Add V1 and the bracketed V3 variant. V1 asserts false for:

```ts
'Use [run_typescript] for this.'
'[run_typescript] is a tool.'
'see [run_typescript] above'
```

V3 combines a text block containing exactly `[run_typescript]` with a real
`toolCall` block and asserts false. Prediction: all verification tests and all
existing controls pass even before the production edit. If one fails, stop and
reclassify it through a full red-green cycle.

### Task 4: Minimal implementation

Files:
- Modify: `src/transcript.ts` only (pattern and its comments)

Replace the run-typescript header pattern with:

```ts
const IMITATED_RUN_TYPESCRIPT_HEADER_PATTERN =
  /^[ \t]*(?:>[ \t]*)*(?:--- run_typescript ---|\[run_typescript\])[ \t\r]*$/m;
```

Update the pattern comment and `findImitatedToolCallText` doc to name both
exact header forms and cite ADR-0039 and ADR-0043. Do not change `provider.ts`,
the `HISTORY_PREAMBLE`, the tool guide, configuration, model lists or any other
detector pattern.

Prediction: D1-D3 and V1-V4 pass; no other test changes behavior.

### Task 5: Green focused tests and full gates

Run the two focused files, then on Node 26.15.1:

```bash
npm run typecheck
npm run lint
npm run format:check
npx vitest run
npm run test:coverage
npm run build
```

Repeat the same six gates on Node 22.24.0 using the verified local Node-22
PATH from the execution brief. The absolute cache path is deliberately kept
out of this public document (AGENTS.md §8). Confirm `vitest.config.ts` is
unchanged and never lower a coverage floor. Record test counts and coverage.

### Task 6: Review and PR

Read `requesting-code-review` and `verification-before-completion` before
claiming completion. Dispatch the builtin reviewer with the filled template,
resolve all findings, push through the pre-push hook, open one PR for this one
problem, read all three review endpoints and require green `test` and
`secret-scan` checks. Fill the AI-assistance section. No tag, GitHub release or
npm publish.
