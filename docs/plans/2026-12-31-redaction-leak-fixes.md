# Plan: Fix the confirmed credential-leak shapes in the redaction chain

- **Status:** in progress (2026-12-31)
- **Problem:** On `main` at `1e885a2` (and in published 0.6.0) the credential redaction leaves synthetic secret values visible for three contrived input shapes. Repro on current main (local script, synthetic inputs, EXIT 0): shape 1a (multi-line nested quoted assignment) leaks on the error sink only; shape 1b (one-line nested quoted assignment) leaks on screen, debug and error; shape 2 (an announced key whose value word ends in a Bearer head, followed by a colon value) leaks on all three sinks; shape 3 (a name/value pair split by ANSI/title control sequences) leaks on the debug sink only.
- **Solution:** Red-first fixes in `src/diagnostic-text.ts` (`src/error-log.ts` only if shape 1a needs its own change), one commit per shape, regression tests with the synthetic repro inputs, all existing suites green, a fuzz comparison against the unfixed behaviour, and the full gates on Node 22.24.0 and 26.15.1.
- **Open decisions:** (1) The exact minimal implementation per shape — the scout names two to three options each with trade-offs; the worker proposes, the controller reviews. (2) Scope framing: one plan and one PR for all three shapes (found in one analysis round, one module, one release) with three separate commits for revertability; the owner can request a split into three PRs. (3) Push timing per the owner answer of 2026-12-31: push the fix PR now through the normal flow and propose release 0.6.1 immediately after the merge; the synthetic repro inputs in the committed tests are accepted as public.
- **Verified against:** `main` `1e885a2f4893a97b3febef5dca0ae18064007e7c`; repro run 2026-12-31 (EXIT 0, leaks as listed above); scout run `b7f29083` of 2026-12-31 (root-cause report in the session subagent artifacts); Node 26.15.1 and 22.24.0; no real `vibe-acp` involved (unit level only).

## Root causes (scout analysis, 2026-12-31)

- **1a/1b, nested quoted assignment.** `quotedValueEnd` (src/diagnostic-text.ts:326-335) treats the quote after an inner assignment head as the outer closing quote; `joinQuotedValues` (src/diagnostic-text.ts:341-354) then skips the inner head, and `ASSIGNMENT_RE` (src/diagnostic-text.ts:97-100) ends the value at the first literal space, leaving the secret and the rest outside the redacted span. Shape 1a reaches the same parser only because the error sink drops the line feed before redaction (`sanitiseMessage`, src/error-log.ts:152-155), converting 1a into 1b.
- **2, erased Bearer head.** `redactFurtherShapes` applies `ANNOUNCED_KEY_RE` before `PUNCTUATED_BEARER_RE` (src/diagnostic-text.ts:433-444); the announced-key match consumes the whole value word (camelCase passes `looksLikeKey`, src/diagnostic-text.ts:364-366), erasing the Bearer head, so the colon value keeps no recognized head and survives.
- **3, debug candidate selection.** After control removal the readable candidate redacts the pair correctly, but the final selection (src/diagnostic-text.ts:524-538) picks the as-it-is candidate because it changed for an independent reason (a title URL credential); the as-it-is text still contains a control sequence inside the credential name, so `NAMED_VALUE_HEAD_RE` (src/diagnostic-text.ts:195-200) finds no contiguous name and the value survives. Screen and error always use the control-stripped chain and hide it.

## Fix approach per shape

Preferred direction; the worker may choose a documented scout alternative with reasons.

- **1a/1b:** make the quoted-value parsing nested-assignment-aware so an inner credential head inside a quoted value is redacted instead of swallowed. Fixing the 1b root is expected to fix 1a on the error sink as well; verify empirically before considering a separate error-sink change. Acceptance: repro hidden on all sinks; the escaped-quote and closing-quote tests (test/diagnostic-text.test.ts:824-852, 1537-1542) and the ordinary-prose and idempotence tests (test/diagnostic-text.test.ts:934-970) stay green.
- **2:** run the punctuated-Bearer pass before the announced-key pass, or an equivalent narrow change, so the Bearer head survives long enough to redact its value. Acceptance: repro hidden on all sinks; tests test/diagnostic-text.test.ts:866-886, 1291-1329 and 1498-1508 green; camelCase key detection unchanged (test/diagnostic-text.test.ts:796-811).
- **3:** change the debug candidate selection so a pair redacted in the control-stripped candidate is not lost when the as-it-is candidate changed for an independent reason, while keeping title-only credential redaction. Acceptance: repro hidden on the debug sink; tests test/diagnostic-text.test.ts:548-560, 1051-1068 and 1554-1559 green.

## Tasks

1. Baseline gates in the worktree (typecheck, lint, format:check, vitest run) green before the first fix commit.
2. Per shape (1a/1b, 2, 3): write the failing regression test with the synthetic repro input on every affected sink, observe it RED against the unfixed `src/`, implement the minimal fix, observe GREEN, commit with a `fix:` prefix, one commit per shape.
3. Re-run the repro script: every shape hidden on every sink.
4. Fuzz comparison of unfixed versus fixed behaviour on about 2M synthetic inputs (script local, not committed): report any newly leaking input and any newly over-redacted input.
5. Full gates on Node 26.15.1 and Node 22.24.0 (typecheck, lint, format:check, build, vitest run, test:coverage with unchanged thresholds), the manual pre-push secret scan, a research doc `docs/research/2026-12-31-redaction-leak-fixes.md` with the mechanisms and the red evidence, and a status update of this plan.
