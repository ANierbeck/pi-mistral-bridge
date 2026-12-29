# Redaction of further credential shapes — plan

## Status

In progress (2026-12-29): implemented including both follow-ups (rows 8–15),
differential runs done; review and PR open. The owner asked for these gaps to be closed before a release 0.6.1.

## Problem

[The first redaction plan](2026-12-29-redaction-gaps.md) left credential shapes
listed that occur in ordinary tool output and error text. The debug log records
raw ACP traffic, so such output reaches it when `debug` is on.

## Solution

Extend the shared core `redactCredentials` (and the structured redaction of the
debug record) in `src/diagnostic-text.ts`. `x` stands for the credential.

| # | Shape | Expected |
|---|-------|----------|
| 1 | Compound names: `secret_key=x`, `client_secret=x`, `apikey=x`, `api-key: x`, `accessToken: x`, `AWS_SECRET_ACCESS_KEY=x` | value redacted |
| 2 | Name without separator: `apikey x`, `api_key x` | redacted when `x` looks like a key |
| 3 | URL-encoded separator: `access_token%3Dx` | value redacted, following `&…` parameters kept |
| 4 | Quoted value with spaces: `password="two words"`, `'two words'`, and the same inside escaped JSON | everything up to the closing quote redacted, not past the line |
| 5 | URL credentials: `https://user:x@host`, `https://x@host` | the part before `@` redacted, scheme and host kept |
| 6 | `Basic x` outside a header, `Bearer: x`, `Bearer "x"` | redacted; for `Basic` only when `x` looks like a key |
| 7 | Structured debug record properties `{ api_key: "x" }`, `{ password: "x" }` and the names of row 1 | string value redacted |
| 8 | `'` inside an encoded value: `password%3Dab'x` | redacted with what follows the `'`; a `'` at the end stays |
| 9 | U+FFFF in the input (the placeholder for joined spaces) | replaced by U+FFFD first, so it never becomes a space |
| 10 | `progressToken`, `nextToken`, `pageToken` (exactly these) | string value kept in debug records |
| 11 | `access_key`, `access-key`, `accessKey`, `private_key`, `privateKey`, `AWS_ACCESS_KEY_ID` | as row 1, in assignments and properties |
| 12 | Name/value pairs in debug records named `x-api-key`, `MISTRAL_API_KEY`, `GITHUB_TOKEN`, `CLIENT_SECRET`, `DB_PASSWORD` | string or array value redacted |
| 13 | PEM `-----BEGIN … PRIVATE KEY-----` block, line breaks kept, dropped or escaped | redacted to the matching END line, else to the end of the text; `CERTIFICATE` and `PUBLIC KEY` stay |
| 14 | `-----BEGIN PGP PRIVATE KEY BLOCK-----` | as row 13, ` BLOCK` repeated in the END line; `PGP PUBLIC KEY BLOCK` and `PGP MESSAGE` stay |
| 15 | Name/value pairs written as text: `{"name":"MISTRAL_API_KEY","value":"x"}` (also JSON-escaped), YAML `- name: DB_PASSWORD` + `value: x` | value redacted, see below |

Row 15 is narrow on purpose. The name (property `name`, `key` or `header`) is an
upper-case environment variable name ending in `API_KEY`, `TOKEN`, `SECRET`,
`SECRET_KEY`, `ACCESS_KEY` (so `SECRET_ACCESS_KEY` too), `PRIVATE_KEY` or
`PASSWORD`, or the header `x-api-key` in any case, and the `value` field follows
directly. A quoted value is redacted up to its closing quote, an unquoted one to
the end of its line. `"name":"token"`, JSON schemas, `TOKEN_URL` and
`MAX_TOKENS` stay.
authorization and cookie pairs still redact the whole string.

Row 8 keeps closing punctuation: a `'` followed only by `)]}>,;.:!?` up to a
space, `&`, `"`, `\`, `<` or the end closes a quoted URL, so `'…%3Dx', then`
and `('…%3Dx');` keep their punctuation. A password that ends in `'` and such
punctuation keeps those punctuation characters.

"Looks like a key": at least 8 characters and more than a plain word (a digit,
a base64 sign, or an upper-case letter behind a lower-case one). This keeps
`apikey missing` and `Basic usage` readable.

Constraints:

- Every pattern stays linear: 500,000 characters in under 2 s.
- Redaction stays idempotent.
- No input that `main` redacts may leak afterwards.
- Ordinary text stays readable: `token count: 1234`, `tokens used 500`,
  `max_tokens: 4096`, `password policy`, `https://host/path?q=a@b`,
  `git@github.com:owner/repo.git`, `name@example.org`.
- Occasional over-redaction is accepted, as in the first plan.

Not covered: `Bearer token is x`, ANSI-split `sk-` tails, the adversarial
terminal-sequence cases of the first plan, a secret with no name or scheme.

## Open decisions

None.

## Verified against

`main` at `5160b8c`: 20 test files, 1229 tests green. Follow-up: on top of
`26385fc`, 20 test files, 1527 tests green. Rows 14–15: on top of `a4ab9a2`,
20 test files, 1630 tests green.

## Tasks

- [x] Red tests per row, on all three sinks, plus the readable-text and load
      cases.
- [x] Implementation.
- [x] README and CHANGELOG wording; remove the closed items from the first
      plan's scope by linking here, not by rewriting its history.
- [x] Differential run against `main`.
- [ ] Review, PR.
- [x] Follow-up rows 8–13: red tests (57 failing against `26385fc`),
      implementation, README and CHANGELOG, differential run against `main` and
      `26385fc`.
- [x] Rows 14–15 and the punctuation of row 8: red tests (48 failing against
      `a4ab9a2`), implementation, README and CHANGELOG, differential run against
      `main` and `a4ab9a2`.

## Behaviour beyond the table

- A quoted value without a closing quote is redacted to the end of its line.
- `secret` takes the suffixes `_key` and `_access_key` only, so that
  `max_tokens` or `password_policy` do not become names.
- The new shapes of rows 2, 3, 5 and 6 are applied behind the established ones.
  In the debug log only the established ones decide whether a string is
  redacted with its terminal controls removed.

Follow-up:

- A block that holds a header or assignment name is not key data: what the name
  redacts may lie behind the END line, so everything behind BEGIN is redacted.
- A string with a textual header pair is redacted as a whole before key blocks
  are looked at, so that replacing a block cannot break the pair up.
- A new name can take an announcing word as its value
  (`private_key: apikey x`, `private_key: Bearer: x`). The value behind that
  word is therefore redacted in front of the assignment rules. This also covers
  `token: apikey x`, which leaked before.
- Name/value pairs use the property rule, the three marker names included.

## Left open

- In an error record a tab or line break between `apikey` and its value is
  dropped, so the value is joined to the name and stays. Writing a space there
  instead is not safe: a credential that is wrapped across lines
  (`password=abcapikey` + line break + rest) is joined and redacted today, and
  the rest would then stay.
- A URL password with a raw `#`, `?` or `/` is not recognised
  (`https://user:a#b@host`, `…a?b@…`, `…a/b@…`); encoded it is. The pattern is
  unchanged: these characters end the authority of a URL.
- `Bearer: token x` keeps `x`; `apikey "x"` and `token x` are not shapes.
- A textual name/value pair outside row 15 stays: `value` in front of the name,
  another field between them, `values`, a name in lower or mixed case, `APIKEY`,
  an unquoted value on the line below `value:`, and the lines of a YAML block
  scalar (`value: |`; only the `|` is redacted).
- Diff or line-numbered output such as `+- name: DB_PASSWORD\n+  value: synthetic0`
  is not matched, because the marker stands between name and `value`.
- An unquoted value of row 15 takes the rest of its line, so a flow mapping
  (`{ name: DB_PASSWORD, value: x, a: 1 }`) loses what follows `x`; in an error
  record, which drops line breaks, the rest of the message goes.
- A key block split over an array of lines or over several records (stderr
  chunks, streamed chunks) is redacted only where the BEGIN line is, because
  each string is redacted on its own.
- A value that takes the `@` of URL credentials keeps what is in front of the
  name: `https://x&access_key:y@host` keeps `x` (as `token` did before).
- An announced key that itself ends in a name with a value behind it, behind a
  name that takes the announcing word, stays:
  `privateKey: apikey abc0token: y` keeps `abc0token` (`y` is redacted).
- Debug log: a new name makes the log redact a string without its terminal
  controls, which can cut the head of an `sk-` key: `U+009B sk-… private_key=x`
  logs `k-…` (`secret_key` already does this).
- Debug log, strings with terminal controls only: one of the new shapes split by
  a control can be missed when the string also holds a credential visible only
  inside a sequence, and redacting such a string a second time can redact more.

## Differential run

`main` (`5160b8c`) against the branch, random fragment strings, synthetic value.
"Leak" means: `main` removed the value, the branch does not.

| Run | Screen | Error record | Debug log | Not idempotent (branch / `main`) |
|-----|--------|--------------|-----------|----------------------------------|
| 1,000,000, seed 20261229 | 0 | 0 | 1 | 13 / 1, debug log only |
| 1,000,000, seed 7 | 0 | 0 | 0 | 13 / 0, debug log only |
| 1,000,000, seed 20261229, no terminal controls | 0 | 0 | 0 | 0 / 0 |

The one leak: `ESC [Cookiesecret_key:Cookietwo words ESC [sk-…`. The compound
name makes the debug log redact the string without its controls, and removing
`ESC [s` cuts the first letter of the `sk-` key. `main` does the same when
another established shape is in the string (`token=a ESC [sk-…`).

### Follow-up run

Base `main` and base `26385fc`, 1,000,000 strings per run, seeds `20261229` and
`7`, each with and without terminal controls. The fragments were extended by the
new names, `'`, `%3D` and PEM markers; the sinks by a property record and a
name/value pair. "Leak" means: the branch writes the value more often than the
base. Counts are summed over the four runs.

| Base | Screen | Error record | Debug log | Debug property / pair |
|------|--------|--------------|-----------|-----------------------|
| `main` | 0 | 0 | 70 | 5 / 5 |
| `26385fc` | 4 | 8 | 85 | 312 / 6 |

Causes:

- Against `main`, all with terminal controls. 74 samples (64 debug log, 5
  property, 5 pair) are no redaction by `main`: it only cut the first letter of
  a value without a name or scheme. Of the other 6 debug-log samples, 4 are cut
  `sk-` heads (described above) and 2 are a bare value in a terminal title that
  the branch no longer strips; neither has a name or scheme either.
- Against `26385fc`: 306 property samples are the three marker names (row 10);
  4 screen, 7 error-record and 6 debug-log samples are the URL `@` case; the
  remaining ones are the announced key that ends in a name, and the same
  terminal-control causes as against `main`.

Not idempotent (branch / base), debug log only, all with terminal controls:
13 / 0 and 8 / 1 against `main`, 13 / 10 and 8 / 6 against `26385fc`.

With U+FFFF among the fragments (seed `20261229`): against `main` no leak on
screen or in error records. Against `26385fc` the raw comparison shows the
space it made out of U+FFFF; with the base fed U+FFFD only the causes above
remain.

### Run for rows 14–15

Base `main` and base `a4ab9a2`, 1,000,000 strings per run, seeds `20261229` and
`7`, each with and without terminal controls. The fragments were extended by PGP
markers, name/value heads (plain and escaped), credential variable names and
closing quotes with punctuation. Counts are summed over the two seeds.

| Base | Controls | Screen | Error record | Debug log | Debug property / pair |
|------|----------|--------|--------------|-----------|-----------------------|
| `main` | with | 0 | 0 | 52 | 5 / 5 |
| `main` | without | 0 | 0 | 0 | 0 / 0 |
| `a4ab9a2` | with | 4 | 4 | 31 | 3 / 3 |
| `a4ab9a2` | without | 7 | 7 | 7 | 0 / 0 |

Every leak was attributed by switching off one change at a time:

- None is caused by the name/value rule or by the punctuation change.
- All that are new against `a4ab9a2` come from recognising PGP blocks. In the
  generated strings a PGP block holds a second `BEGIN … PRIVATE KEY` line
  without its END line. `a4ab9a2` did not know the PGP block and redacted from
  that inner line to the end of the text; now the block ends at its own END
  line and the text behind it is written. No value inside a whole PGP block is
  written. In part of the debug-log samples the value sits in a terminal title,
  where the base only cut its first letter.
- Against `main`, the others are the terminal-control causes listed above,
  already present in `a4ab9a2`.

Not idempotent: debug log only, with terminal controls, 4 and 3; all are not
idempotent in `a4ab9a2` either.


## Quadratic look-behind on Node 22

CI (Node 22) cancelled the coverage run after 9 minutes; Node 26 passed the
same tests in seconds. The cause was the `apikey =` exception in
`ASSIGNED_VALUE_RE`, added in `a4ab9a2`: `(?<=api[_-]?key\s+)=` ran the
look-behind before the `=` test, at every position the announcer's white space
backtracks through, and each run read that white space back. On Node 22.24.0,
80,000 spaces took 1.7 s behind `apikey` and 3.6 s behind `Basic` or
`Bearer:` per redaction; on Node 26.15.1 under 2 ms, so only Node 22 shows it.
Coverage instrumentation makes no difference.

The `=` is now tested first: `=(?<=api[_-]?key\s+=)`. Old and new output were
identical on 1,000,000 random strings on Node 26 and 300,000 on Node 22. A
load test must run on the oldest supported Node to count.
