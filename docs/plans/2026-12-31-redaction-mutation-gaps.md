# Close the test gaps the redaction mutants show

**Status:** done (2026-12-31; owner approved the triage on 2026-12-31). Results and corrections to the rows below: [triage](../research/2026-12-31-redaction-mutant-triage.md)

**Problem.** The nightly mutation run leaves mutants alive in
`src/diagnostic-text.ts` and `src/error-log.ts`, the two modules that redact
credentials (AGENTS.md §15). Its `ignoreStatic: true` setting also skips 169
mutants of `src/diagnostic-text.ts` entirely. Several surviving mutants would
let a credential through without any test turning red.

**Solution.** Add tests that each fail under one surviving mutant and pass on
the unchanged source. Test-only: no change under `src/`. Mutants that cannot
change observable behaviour are documented, not tested.

**Open decisions.** Whether `stryker.config.json` should stop ignoring static
mutants (owner; it changes the nightly runtime). Not part of this plan.

**Verified against:** `e86561f`; isolated Stryker run with
`ignoreStatic: false` over the two modules and their two test files
(2026-12-31). The classification below was a reading of the source when the
plan was written; the tasks have since checked it, with the corrections recorded
in the triage.

## Classification

Line numbers refer to `e86561f`.

### A. Credential can leak under the mutant (`src/diagnostic-text.ts`)

| Line | Mutant | Behaviour a test must pin |
|------|--------|---------------------------|
| 57 | `REDACTED_VALUE_RE` without `$` | A first header line that only *starts* with `<redacted>` still takes the next line. |
| 134 | `LABELLED_BEARER_RE` flags `''` | Every labelled `Bearer` value in a string is redacted, in any case. |
| 167 | lookahead behind `ASSIGNED_VALUE_RE` removed | An announced word that heads an assignment is not taken as the value. |
| 205 | `ESCAPED_LINE_REST_RE`: `*` removed; `[nr]` → `[^nr]` | An unquoted pair value in an escaped string is redacted whole, up to the written `\n`/`\r`. |
| 242 | `ANSI_IN_RUN_RE` without `g` | Two ANSI sequences in one run are both removed, so a split name is still found. |
| 330 | line-break test in `quotedValueEnd` | An unterminated quoted value ends at `\n` and at `\r`; the text behind it stays. |
| 331 | `2 * escapes` → `2 / escapes` | A quoted value that ends in an escaped backslash closes at its quote. |
| 416 | header-pair check in `redactKeyBlocks` removed | A key block cannot cut a header pair off from a value in front of it. |
| 457 | closing-quote check always true | An unterminated quoted pair value keeps no trailing characters. |
| 536 | `asItIs === hidden` always true | Removing controls does not cut the head of an encoded assignment next to a pair. |

### B. Over-redaction or wrong output under the mutant

| Line | Behaviour a test must pin |
|------|---------------------------|
| `diagnostic-text.ts` 6 | A property that only *contains* `cookie`/`authorization` keeps its value. |
| `diagnostic-text.ts` 28, 29 | Only the exact pair keys `name`/`key`/`header` and `value`/`values` count. |
| `diagnostic-text.ts` 59 (4) | `Bearer` stays named for one token, also with two spaces or a trailing space; not for a value with more in front of or behind the token. |
| `diagnostic-text.ts` 251 (2) | A tab stays on screen. |
| `diagnostic-text.ts` 274 | A space behind `basic` is not doubled. |
| `diagnostic-text.ts` 311 | An empty header value stays empty. |
| `diagnostic-text.ts` 450 (2) | Covered by the line 205 test: the text behind the written line end stays. |
| `diagnostic-text.ts` 508 | An empty registered secret changes nothing. |
| `diagnostic-text.ts` 555 (2) | A property that is no pair key does not make the value a credential. |
| `diagnostic-text.ts` 609 | An omitted credential property stays omitted when another name is redacted. |
| `error-log.ts` 139 | An error name that does not start with an identifier is recorded as `Error`. |
| `error-log.ts` 140 | An error name is cut to 40 characters. |
| `error-log.ts` 180 | A category notifies again once the interval has passed. |

### C. No test (equivalent, or nothing worth pinning)

- `diagnostic-text.ts` 266, 310, 328, 346 (2), 383, 386 (`end > 0`), 403,
  449 (2), 453, 584, 587 (3): a default or branch that no input reaches, or a
  change without observable effect.
- `diagnostic-text.ts` 361 and 404: check by differential fuzzing (result in
  the triage).
- `diagnostic-text.ts` 556: differs only for a non-string pair name (for example
  an array or a boxed String), where the mutant writes no more than the original.
- `error-log.ts` 44, 45: the chmod runs once per path for speed; pinning it
  would pin that a later permission change is not repaired.
- `error-log.ts` 180 (`last !== undefined` → `true`), 205 (2): same result for
  every input.

Also alive in the isolated run only: `diagnostic-text.ts` 386 (`text.slice`),
`error-log.ts` 246 and 247 (results in the triage).

## Tasks

1. [x] **Tests for A and B**, red-first against each mutant (apply the mutant by
   hand or script, run the test, see it fail, restore the source, see it
   pass). Inputs are synthetic. If the unchanged source itself leaks, or a
   row turns out wrong, stop and report it; do not change `src/`.
2. [x] **Differential fuzz** (scratch script in `/tmp`, not committed) for the
   mutants at 361, 404 and any other section C row in doubt: original against
   mutated module over generated inputs. A difference moves the row to A or B.
3. [x] **Record** the confirmed classification in
   `docs/research/2026-12-31-redaction-mutant-triage.md`, with the red
   evidence per test.
4. [x] **Measure** with the isolated Stryker run again, then run the gates on
   Node 22 and Node 26.

## Gate results

Run on 2026-12-31. `typecheck`, `lint`, `format:check`, `vitest run` (1691 tests)
and `test:coverage` (thresholds unchanged) passed on Node 26.15.1 and on Node
22.24.0. Coverage on Node 22: 95.39 % statements, 89.77 % branches, 93.7 %
functions, 97.01 % lines.
