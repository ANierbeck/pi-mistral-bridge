# Research: Redaction leak fixes (2026-12-31)

- **Plan:** docs/plans/2026-12-31-redaction-leak-fixes.md
- **Verified against:** `fix/redaction-leak-fixes` at 9d795e5 (the last source commit); unfixed behaviour is `main` 1e885a2; Node 26.15.1 and 22.24.0; unit level only, no real `vibe-acp`.
- **Commits:** 5faef1d (plan); dab9f12, ad3fc74, 73d41e3 (first fix per shape); 0f806d4, 70005ea, 530ab4e (the regressions those three introduced); 15c1af9, ef903df, 6f11942, 9d795e5 (review round 1); 38db6da (test pinning); 0a680b5 (assertions in the linear-time tests).

All inputs below are synthetic. The final code is in `src/diagnostic-text.ts`.

## Shape 1: nested quoted assignment

**Original leak (on `main`).** `quotedValueEnd` took the quote behind an inner assignment head as the closing quote of the outer value. For `password="a token="b synthetic1 c"`, `ASSIGNMENT_RE` then ended the value at the first literal space and left `synthetic1 c"` visible. A multi-line variant leaked on the error sink only, because `sanitiseMessage` drops the line feed before redaction.

**First fix and its regression.** dab9f12 let `quotedValueEnd` skip such a quote. That moved the value end to a later quote, and `joinQuotedValues` joined the spaces up to there. In glued text this hid the heads that other rules need: a quoted `Bearer` value behind a tab and a quoted name/value pair value leaked on all three sinks, although `main` redacted them.

**Final mechanism (0f806d4).** `quotedValueEnd` is back to its original form. `joinQuotedValues` asks `endsWithAssignmentHead` about the text in front of the closing quote. If the quote opens a nested value, the end of the outer value is unknown, and everything from the value on is redacted, to the end of the whole string.

**Review round 1.** 0f806d4 tested only the last 50 characters in front of the quote, so long white space or many backslashes around the inner separator pushed the name out of that window and the value stayed visible (as on `main`). ef903df walks the padding back by hand, in linear time, and then matches the name. The separator class also held a full stop, for which no input or reason was found; it redacted everything behind a message such as `password="Reset your password."`. 6f11942 leaves `:` and `=` only.

## Shape 2: announced key whose value ends in a Bearer head

**Original leak (on `main`).** `ANNOUNCED_KEY_RE` runs before the punctuated-`Bearer` pass. For `apikey basicBearer: synthetic0value123` it took `basicBearer` as the announced value, erased the `Bearer` head, and the value behind the colon stayed visible on all three sinks.

**First fix and its regression.** ad3fc74 added a lookahead guard to `ANNOUNCED_KEY_RE`: a value that ends in a credential head word behind a separator was not taken as an announced value. No later pass redacts such a value for every head word, so announced values that `main` redacted became visible: with an assignment name glued to the value or on the next line, with `Bearer:` behind a tab or in front of a pair name, and with glued lines behind a second `Bearer` head (all sinks or the error sink, depending on the input).

**Final mechanism (70005ea).** The guard is removed. `redactSwallowedBearerHead` runs in front of `ANNOUNCED_KEY_RE`: where an announced value that looks like a key ends in the `Bearer` of a punctuated value (`ANNOUNCED_BEARER_HEAD_RE`), everything from the announced value on is redacted. The test that expected the `Bearer` head to survive now expects `apikey <redacted>`.

Swapping the pass order was considered and not used: the punctuated-`Bearer` pass would take `apikey` as the value of `Bearer: apikey x` and leave `x` visible.

## Shape 3: name/value pair split by control sequences (debug sink only)

**Original leak (on `main`).** `redactText` has two candidates for the debug log: the as-it-is text and the control-stripped text. When the as-it-is text had redacted something else (a URL credential in a title sequence), it was selected, although it could not see a pair whose name a control sequence splits. The pair value stayed visible in the debug log.

**First fix and its regression.** 73d41e3 selected the control-stripped pair redaction whenever only that text saw the pair. The as-it-is text could hide a credential that the control-stripped text does not: for an announced key behind a vertical tab, the announced credential became visible in the debug log.

**530ab4e and its regression.** 530ab4e returned the as-it-is pair redaction whenever that text redacted any pair ("sees the pair"). With a visible pair in front of a split one, that text does see *a* pair, and the value of the split pair appeared in the debug log, which `main` hid. Review round 1 found this; 15c1af9 fixes it.

**Final mechanism (15c1af9, 9d795e5).** `redactText` decides in this order. "Stripped" is the text without its terminal controls, "as it is" the text with them.

1. If the established shapes (headers, `Bearer`, assignments, `sk-` keys, header pairs) redact something in the stripped text, the stripped text is redacted and returned, as on `main`.
2. Else, if they redact something in the text as it is (for example a title sequence that holds `token=…`), the as-it-is redaction is returned, unless the input holds a split pair; then the whole string is redacted (9d795e5).
3. Else, if the further shapes redact something in the stripped text, that is returned, as on `main`.
4. Else only name/value pairs are left to decide:
   - no pair shows in the stripped text: the as-it-is redaction;
   - the further shapes redact nothing in the text as it is: the stripped pair redaction;
   - otherwise (for example a URL credential in a title sequence): the as-it-is redaction, unless the input holds a split pair; then the whole string.

A split pair is one that still shows after the visible pairs are redacted and the controls are removed (`holdsSplitPair`). It is asked of the input, not of the redacted text, because the assignment rule can take the head of a pair that is glued to a title sequence.

The two new whole-string cases are the only ways in which the debug output after the review round 1 changes differs from `main` for pairs.

## Red evidence

Each command was run against the source in front of the fix, with only the tests of that commit added.

| Commit | Red result |
|--------|------------|
| dab9f12 | `-t 'nested quoted assignment'`: 3 failed, `synthetic1` visible |
| ad3fc74 | `-t 'Bearer head'`: 2 failed, `synthetic0value123` visible |
| 73d41e3 | `-t 'split by control'`: 2 failed, `pairvalue0123` in the debug line |
| 0f806d4 | `test/diagnostic-text.test.ts`: 2 failed, 767 passed (quoted `Bearer` behind a tab, quoted pair value) |
| 70005ea | 6 failed, 768 passed (the changed shape 2 expectation and the five shape 2 regression tests) |
| 530ab4e | 1 failed, 774 passed (announced key behind a vertical tab in the debug log) |
| 15c1af9 | `-t 'split and visible'`: 2 failed (split pair behind a visible one, also with a title URL), `pairvalue0123` in the debug line |
| ef903df | `-t 'long padding'`: 6 failed, `synthetic1` visible |
| 6f11942 | `-t 'inner separator'`: 2 failed, the text behind the quoted message gone; the inner-colon test turns red when `:` is removed (mutation, not a red-first run) |
| 9d795e5 | `-t 'assigned credential'`: 4 failed, `pairvalue0123` in the debug line |
| 0a680b5 | assertions added to existing linear-time tests; mutation, not a red-first run: with the redaction returning inputs over 100,000 characters unchanged, `-t 'stays linear'` gives 17 failed, 270 passed, while the previous tests all passed. The case with the padding in front of the name quote cannot see the mutation on the error sink, whose 200-character cut ends before the value |

## Fuzz comparison

The final source (9d795e5) was compared with `main` 1e885a2 on 4,000,000 synthetic inputs (seeds 20261231, 424242, 12345 and 999983, 1,000,000 each). The generator builds lists of two or more name/value pairs with only some names split by ANSI, BEL or VT controls, title sequences that hold URL credentials or established shapes in front of split pairs, padding and backslash runs in front of quotes, `.`, `:` and `=` behind assignment names, and multi-line text. Every value carries a unique marker. The error sink was compared untruncated.

| Sink | Newly leaking | Inputs with more redacted than `main`, per 1,000,000 |
|------|---------------|------------------------------------------------------|
| screen | 0 | 12,639 to 12,866 |
| error record | 0 | 13,313 to 13,713 |
| debug log | 0 | 35,286 to 35,619 (24,783 to 24,986 of them a whole string) |

The shares follow from the generator and say nothing about real log text. The generator was checked against an intermediate doc commit of the original branch, where it reports new debug-log leaks.

A comparison with `main` cannot show a leak that `main` has too. As a second measure, the debug outputs that still show the value of a split pair were counted: about 143,000 per 1,000,000 on `main`, about 119,000 on the branch. Sampled cases where the screen hides such a value fall into the limitations below or are artifacts of the generator (mangled names, the textual `values` form that the pair rule does not match). The script is local and not committed.

An independent controller run with its own generator compared the source (identical in code to the final one, differing only by a doc comment) with `main` 1e885a2 on 2,000,000 further synthetic inputs (seeds 7, 70001, 1234577 and 99, 500,000 each): 0 newly leaking inputs on the screen, error and debug sink. The same kind of generator, run against an intermediate version before the review fixes, reported 504 newly leaking debug-sink inputs.

## Deliberate trade-off: fail closed

The final code redacts more than `main` does:

- Where a closing quote opens a nested value, everything from the value on is redacted to the **end of the whole string**, all later lines included: `password="Enter your password: " was shown to the user` becomes `password=<redacted>`, and so does `secret="token=" then the server closed the connection`, followed by any number of lines.
- An announced key whose value ends in a punctuated `Bearer` head redacts everything from the announced value on.
- The whole debug string is redacted when the input holds a split pair **and** the text as it is redacts something else that the stripped text does not: a URL credential in a title sequence is one case; a title sequence with `token=…`, a `Bearer` value or an `sk-` key is another. It is redacted even where the as-it-is redaction happens to hide the pair as well.

## Known limitations, not fixed here

These leak on `main` 1e885a2 (and so in the published 0.6.0), and still do. Items 1 to 6 leak on all three sinks, except as noted. They are to be handled in a separate follow-up. Per the owner decision of 2027-01-01, the mechanisms are described here without concrete working inputs, because this repository is public and every push is a publication.

1. A token behind a colon after an announced key: where an announced key is followed by a colon and then a value, the announced-key rule takes the word in front of the colon as the value and the value behind the colon stays visible on all three sinks.
2. A word glued to the announcer: when the credential head word is glued directly to the announcer word without a separator, it is not recognised as a head. The same class appears when control removal glues the words: for an announced key behind a vertical tab, the screen and error sinks show the announced value (the debug log hides it only if, name/value pairs aside, the control-stripped text redacts nothing else).
3. After a quoted assignment value followed by a tab, an announced `Bearer` value, a punctuated `Bearer:` value or an announced key value keeps its value visible, because the tab after the closing quote hides the head from the rules that would redact it.
4. JSON text that holds the **literal** escape sequence for a control character inside a pair name: the six characters of the written escape are no control character, so the name is not recognised and the pair value stays visible.
5. Padding behind an inner assignment head other than white space followed by backslashes: a non-whitespace padding character, or a written escape sequence in front of the inner quote, hides the inner name from the backward walk that looks for it.
6. An empty or line-broken pair value takes the head of the next pair: the pair rule matches across the line break and the value of the next pair stays visible.

Items 7 to 9 leak in the debug log, item 9 in the error record too:

7. A title sequence with an assignment, glued to a pair without an intervening space: the assignment rule takes the head of the pair and the debug log shows the pair value.
8. A pair inside a title or link sequence, its name split by a control character: the screen drops the sequence, the debug log keeps it as it is and shows the pair value.
9. Control removal glues an `sk-` key to the next pair head: the key rule takes the head, and the error record and debug log show the pair value.

## Gates

At 9d795e5, on Node 26.15.1 and Node 22.24.0: typecheck, lint, format:check and build exit 0; `vitest run` 21 files, 1743 tests passed; `test:coverage` exit 0 with statements 95.44%, branches 89.83%, functions 93.74%, lines 97.04% (thresholds 88/78/86/92 unchanged).
