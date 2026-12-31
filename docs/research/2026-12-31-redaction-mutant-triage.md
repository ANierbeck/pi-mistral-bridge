# Triage of the redaction mutants (2026-12-31)

Plan: [redaction mutation gaps](../plans/2026-12-31-redaction-mutation-gaps.md).
Source measured: commit `e86561f` (`src/` unchanged by this work), Stryker 10.2.0,
Node 26.

## How it was measured

An isolated Stryker run with a temporary, uncommitted config: `mutate` limited to
`src/diagnostic-text.ts` and `src/error-log.ts`, the vitest run limited to their two
test files, `ignoreStatic: false`, `coverageAnalysis: perTest`, no incremental file.

Before:

| File | Survived | No coverage |
|---|---|---|
| `diagnostic-text.ts` | 35 + 15 static | 4 |
| `error-log.ts` | 12 | 1 |

Red-first: every one of the 67 mutants was applied to the source by a script (text
replacement at the location of the Stryker report, restored with `git checkout`),
then both test files were run. The one replacement of a compound condition inside a
larger one (line 555, `||`) is applied in parentheses, as in Stryker's syntax tree.
On the unchanged source all tests pass; 39 mutants turn at least one new test red,
listed below.

## Red evidence

| Line | Mutant | Failing test (first one) | Red evidence |
|---|---|---|---|
| `diagnostic-text.ts:6` | `` /(?:authorization\|cookie)$/i `` → `` /(?:authorization\|cookie)/i `` | keeps properties that only contain cookie or authorization in their name | output differs from the expected text |
| `diagnostic-text.ts:28` | `` /^(?:name\|key\|header)$/i `` → `` /(?:name\|key\|header)$/i `` | keeps {"hostname":"Authorization","value":"plain"}, which is no name/value pair | output differs from the expected text |
| `diagnostic-text.ts:28` | `` /^(?:name\|key\|header)$/i `` → `` /^(?:name\|key\|header)/i `` | keeps {"nameSpace":"Authorization","value":"plain"}, which is no name/value pair | output differs from the expected text |
| `diagnostic-text.ts:29` | `` /^values?$/i `` → `` /values?$/i `` | keeps {"name":"Authorization","defaultValue":"plain"}, which is no name/value pair | output differs from the expected text |
| `diagnostic-text.ts:29` | `` /^values?$/i `` → `` /^values?/i `` | keeps {"name":"Authorization","valueType":"plain"}, which is no name/value pair | output differs from the expected text |
| `diagnostic-text.ts:57` | `` /^(?:\\*["'])?<redacted>(?:\\*["'])?,?$/ `` → `` /^(?:\\*["'])?<redacted>(?:\\*["'])?,?/ `` | takes the next line behind a header value that only starts with <redacted> | a synthetic value is in the output |
| `diagnostic-text.ts:59` | `` /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+\|<re... `` → `` /Bearer\s+(?:[A-Za-z0-9._~+/=-]+\|<red... `` | names the Bearer scheme only for a value of that one token: "Authorization: x Bearer <token>" | output differs from the expected text |
| `diagnostic-text.ts:59` | `` /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+\|<re... `` → `` /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+\|<re... `` | names the Bearer scheme only for a value of that one token: "Authorization: Bearer <token>, x" | output differs from the expected text |
| `diagnostic-text.ts:59` | `` /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+\|<re... `` → `` /^Bearer\s(?:[A-Za-z0-9._~+/=-]+\|<red... `` | names the Bearer scheme only for a value of that one token: "Authorization: Bearer  <token>" | output differs from the expected text |
| `diagnostic-text.ts:59` | `` /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+\|<re... `` → `` /^Bearer\s+(?:[A-Za-z0-9._~+/=-]+\|<re... `` | names the Bearer scheme only for a value of that one token: "Authorization: Bearer <token>  " | output differs from the expected text |
| `diagnostic-text.ts:134` | `` 'gi' `` → `` "" `` | redacts every quoted rest of an encoded value in any case: "?TOKEN%3D'synthetic0token0123" | output differs from the expected text |
| `diagnostic-text.ts:167` | `` `(?!(?<=${HEAD_WORD})(?:\\*["'])?\s*(... `` → `` `` `` | does not take an announced word that heads an encoded assignment as a value: "password: apikey clientSecret%3Dsynthetic0token0123" | a synthetic value is in the output |
| `diagnostic-text.ts:205` | `` /(?:(?!\\[nr])[^\r\n])*/y `` → `` /(?:(?!\\[nr])[^\r\n])/y `` | redacts an unquoted value of an escaped pair up to the end of its line, a written \n | output differs from the expected text |
| `diagnostic-text.ts:205` | `` /(?:(?!\\[nr])[^\r\n])*/y `` → `` /(?:(?!\\[^nr])[^\r\n])*/y `` | redacts an unquoted value of an escaped pair up to the end of its line, a written \n | output differs from the expected text |
| `diagnostic-text.ts:242` | `` 'g' `` → `` "" `` | removes every ANSI sequence of one run | output differs from the expected text |
| `diagnostic-text.ts:251` | `` char === '\t' `` → `` false `` | keeps a tab on screen | output differs from the expected text |
| `diagnostic-text.ts:251` | `` '\t' `` → `` "" `` | keeps a tab on screen | output differs from the expected text |
| `diagnostic-text.ts:274` | `` /(?:bearer\|basic)$/i `` → `` /(?:bearer\|basic)/i `` | adds no space behind basic when a space is there already | output differs from the expected text |
| `diagnostic-text.ts:311` | `` end === start `` → `` false `` | keeps the empty header value of "Authorization:" empty | output differs from the expected text |
| `diagnostic-text.ts:330` | `` char === '\n' \|\| char === '\r' `` → `` false `` | ends an unterminated quoted pair value at a line feed and keeps the text behind it | output differs from the expected text |
| `diagnostic-text.ts:330` | `` char === '\n' \|\| char === '\r' `` → `` char === '\n' && char === '\r' `` | ends an unterminated quoted pair value at a line feed and keeps the text behind it | output differs from the expected text |
| `diagnostic-text.ts:330` | `` char === '\n' `` → `` false `` | ends an unterminated quoted pair value at a line feed and keeps the text behind it | output differs from the expected text |
| `diagnostic-text.ts:330` | `` '\n' `` → `` "" `` | ends an unterminated quoted pair value at a line feed and keeps the text behind it | output differs from the expected text |
| `diagnostic-text.ts:330` | `` char === '\r' `` → `` false `` | ends an unterminated quoted pair value at a carriage return and keeps the text behind it | output differs from the expected text |
| `diagnostic-text.ts:330` | `` '\r' `` → `` "" `` | ends an unterminated quoted pair value at a carriage return and keeps the text behind it | output differs from the expected text |
| `diagnostic-text.ts:331` | `` 2 * escapes `` → `` 2 / escapes `` | closes a quoted value that ends in an escaped backslash at its quote | a synthetic value is in the output |
| `diagnostic-text.ts:386` | `` text.slice(bodyStart, end) `` → `` text `` | keeps the text behind a key block when a name stands only outside it | output differs from the expected text |
| `diagnostic-text.ts:416` | `` HEADER_PAIR_TEXT_RE.test(text) `` → `` false `` | hides the whole string when a replaced key block completes a header pair | output differs from the expected text |
| `diagnostic-text.ts:450` | `` quote === undefined `` → `` false `` | redacts an unquoted value of an escaped pair up to the end of its line, a written \n | output differs from the expected text |
| `diagnostic-text.ts:450` | `` { const lineRest = between.includes('... `` → `` {} `` | redacts an unquoted value of an escaped pair up to the end of its line, a written \n | output differs from the expected text |
| `diagnostic-text.ts:457` | `` text.slice(end - closing.length, end)... `` → `` true `` | ends an unterminated quoted pair value at a line feed and keeps the text behind it | output differs from the expected text |
| `diagnostic-text.ts:508` | `` secret `` → `` true `` | changes nothing for an empty registered secret | output differs from the expected text |
| `diagnostic-text.ts:536` | `` asItIs === hidden `` → `` true `` | keeps the head of an assignment that removing controls would cut, next to a pair | a synthetic value is in the output |
| `diagnostic-text.ts:555` | `` PAIR_NAME_KEY_RE.test(property) && ty... `` → `` true `` | keeps {"hostname":"Authorization","value":"plain"}, which is no name/value pair | output differs from the expected text |
| `diagnostic-text.ts:555` | `` PAIR_NAME_KEY_RE.test(property) && ty... `` → `` PAIR_NAME_KEY_RE.test(property) \|\| ty... `` | keeps {"hostname":"Authorization","value":"plain"}, which is no name/value pair | output differs from the expected text |
| `diagnostic-text.ts:609` | `` entry !== undefined `` → `` true `` | keeps an omitted credential property omitted when another name is redacted | output differs from the expected text |
| `error-log.ts:139` | `` /^[A-Za-z_$][A-Za-z0-9_$]*/ `` → `` /[A-Za-z_$][A-Za-z0-9_$]*/ `` | records a name that does not start with an identifier as Error | output differs from the expected text |
| `error-log.ts:140` | `` identifier.slice(0, MAX_ERROR_NAME_LE... `` → `` identifier `` | cuts a name to 40 characters | output differs from the expected text |
| `error-log.ts:180` | `` at - last `` → `` at + last `` | rate-limits by the time since the last notification, not by the clock value | notified 2 times instead of 1 |

## Corrections to the plan's rows

- Line 134 is the flags of `ENCODED_QUOTED_REST_RE`, not of `LABELLED_BEARER_RE`. The
  behaviour pinned is: every quoted rest of an encoded value is redacted, in any case.
- Line 416 is the header-pair check of `redactEstablishedShapes`, not of
  `redactKeyBlocks`. It matters when the replacement of a key block completes a pair.
- Line 330 is pinned on a quoted pair value: the text behind the line end stays.
- Line 386 (`text.slice(bodyStart, end)` → `text`) was listed as killed by the full
  suite. Only the 2 s linearity budgets killed it there, which is a timing kill. The
  difference is real (a name anywhere in the text hid everything behind a key block),
  so it moved to group B and has a behaviour test, which fails under the mutant (the
  three timing budgets fail under it too).
- Line 536 is pinned by its credential-bearing case: with the mutant, removing controls
  cuts the head of an encoded assignment and its value is written.
- Line 247 (`dir === undefined` → `false`) is not killed by the full suite, see below.

## Mutants without a test

| Line | Mutant | Reason |
|---|---|---|
| `diagnostic-text.ts:266` | initial `before` | No prefix of the placeholder can complete `bearer`/`basic`. Fuzz: no difference. |
| `diagnostic-text.ts:310` | `head[1]?.` | The group always takes part in a match. Fuzz: no difference. |
| `diagnostic-text.ts:328` | `<` → `<=` | The extra turn reads `undefined`, which matches nothing. Fuzz: no difference. |
| `diagnostic-text.ts:346` (2) | destructuring defaults | Both groups always take part. |
| `diagnostic-text.ts:361` | `' '` → `''` | The assignment rule consumes every joined value. Fuzz: no difference. |
| `diagnostic-text.ts:383` | default of `begin[1]` | The group always takes part (it may be empty). Fuzz: no difference. |
| `diagnostic-text.ts:386` | `>= 0` → `> 0` | A found END line is behind the BEGIN line, so never at 0. Fuzz: no difference. |
| `diagnostic-text.ts:403` | `/^bearer/` → `/bearer/` | No other announcer contains `bearer`. Fuzz: no difference. |
| `diagnostic-text.ts:404` | `'bearer'` → `''` | **Not equivalent**, see below. |
| `diagnostic-text.ts:449` (2) | destructuring defaults | The defaults are unused: `escapes` is read only for a quoted value. Fuzz: no difference. |
| `diagnostic-text.ts:453` | `?.` | Both line patterns match the empty string. Fuzz: no difference. |
| `diagnostic-text.ts:556` | `typeof name === 'string'` → `true` | Differs only for a pair whose name is not a string. A name that converts to a credential name (an array, a boxed String) makes the mutant redact more; one that cannot be converted (a Symbol, a null-prototype object) makes it throw instead of writing the record. Neither writes more. |
| `diagnostic-text.ts:584` | `typeof value !== 'object'` → `false` | A primitive has no entries, so it is returned as before. Equivalent for plain records; a function value with own properties would differ. Fuzz over JSON-like records: no difference. |
| `diagnostic-text.ts:587` (3) | always copy the object | The copy serialises the same. Equivalent for plain records; boxed primitives and cyclic records would differ. Fuzz over JSON-like records: no difference. |
| `error-log.ts:44`, `45` | chmod once per path | Deliberately unpinned: only repeats a harmless chmod. |
| `error-log.ts:180` | `last !== undefined` → `true` | `at - undefined` is `NaN`, and `NaN < interval` is false. |
| `error-log.ts:205` (2) | truncation condition | `slice` to a length the message does not exceed returns the whole message. |
| `error-log.ts:246`, `247` (`true`, `!==`, `{}`) | sink resolution | Alive only in the isolated run; the full suite kills them (`test/acp-client.test.ts`, and many tests for `246`). Checked by applying each. |
| `error-log.ts:247` (`false`) | sink resolution | Alive in the full suite too. A new sink for the default directory writes the same records as `defaultErrorSink` and never notifies; only the identity of the function differs. |

## Fuzz method and result

The original module against a mutated copy, in a scratch script (not committed):
random strings joined from the words, separators, quotes, controls and PEM lines the
patterns know, and random records, compared over the screen, error-record and debug-log
output. About 1.9 to 2 million inputs per mutant group for lines 266, 310, 328, 343
to 361, 383 to 404, 449, 453, 584 and 587.

Line 361: no difference. Line 404: not equivalent, 1453 differences in 2 million
inputs. No test was added.

## Open limitations of the unchanged source

While triaging, places were found where the unchanged source keeps a synthetic value.
This change is test-only and no test asserts that output. The reproductions were
reported to the owner and are left out here because the repository is public.

## After

The same isolated run, repeated with the new tests (5 min 52 s):

| File | Survived | No coverage |
|---|---|---|
| `diagnostic-text.ts` | 14, no static one | 4 |
| `error-log.ts` | 9 | 1 |

The 28 mutants still alive are exactly the ones of the table "Mutants without a test".

