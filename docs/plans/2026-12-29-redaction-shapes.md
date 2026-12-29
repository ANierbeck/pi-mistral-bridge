# Redaction of further credential shapes — plan

## Status

In progress (2026-12-29): implemented including the follow-up (rows 8–13),
differential run done; review and PR open. The owner asked for these gaps to be closed before a release 0.6.1.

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
`26385fc`, 20 test files, 1527 tests green.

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
- A name/value pair written as text inside a string is redacted only for
  authorization and cookie: `{"name":"MISTRAL_API_KEY","value":"x"}` stays.
- A private key block spread over several strings of a record (an array of its
  lines) is redacted in the BEGIN string only. `PGP PRIVATE KEY BLOCK` is not a
  shape.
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

