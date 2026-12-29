# Redaction of further credential shapes — plan

## Status

In progress (2026-12-29). The owner asked for these gaps to be closed before a
release 0.6.1.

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

`main` at `5160b8c`: 20 test files, 1229 tests green.

## Tasks

- [ ] Red tests per row, on all three sinks, plus the readable-text and load
      cases.
- [ ] Implementation.
- [ ] README and CHANGELOG wording; remove the closed items from the first
      plan's scope by linking here, not by rewriting its history.
- [ ] Differential run against `main`.
- [ ] Review, PR.
