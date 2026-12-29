# Redaction misses credentials Implementation Plan

- **Status:** in progress (2026-12-29): design agreed by the owner, implemented;
  mutation check, review and PR open. Blocks release 0.6.1.
- **Problem:** Best-effort redaction misses 11 reproducible credential shapes
  (screen text, error records, debug log), and the `token=` pattern is
  quadratic: 40,000 characters without a space take 1.5 s.
- **Solution:** One linear `redactCredentials` core for all three sinks, with
  the missed shapes covered.
- **Open decisions:** none.
- **Verified against:** `main` `5dd1d7f`, Node 26.15.1; synthetic probe of 13 shapes.

**Goal:** The 11 shapes are redacted and redaction stays linear.

**Architecture:** `src/diagnostic-text.ts` gets the shared core.
`safeDiagnosticText` (screen; error records through `sanitiseMessage`) and
`redactText` (debug log) call it. Registered secrets and the property/pair
rules stay with the debug log.

**Tech Stack:** TypeScript, vitest.

## Behaviour

1. Shared patterns, case-insensitive: header values, `Bearer <token>`,
   `token`/`secret`/`password`/`api_key` assignments, `sk-` keys, textual
   header pairs. An assignment is also found inside escaped JSON, with its
   quotes behind any number of backslashes, as for headers.
2. An ANSI sequence or control characters directly behind `Bearer`/`Basic` or
   directly before `sk-` separate words, also when a sequence splits `Bearer`
   or `Basic`; elsewhere they are removed as before. ANSI sequences end in at
   least the characters `stripVTControlCharacters` accepts. The debug log
   changes a string only when something in it is redacted; a credential inside
   a title or link sequence is redacted in the string as it is.
3. An authorization or cookie value also takes the next non-blank line when the
   line ends in `Bearer`, `Basic`, `Digest`, `Token`, `ApiKey`, an assignment
   name, `=` or `:`, so that a later head on a redacted line does not leave its
   credential behind. An authorization value does so too when the value on the
   first line is a single word (not `<redacted>`, quoted or not).
4. A `token=` value ends at a space or line end, not at a tab; one that ends in
   the head of the next assignment takes that value too. Only a value that is
   exactly `<redacted>` is left as it is. Header pairs are found without quotes
   around the header name. `Cookie` and `Set-Cookie` are treated like
   `Authorization`, also as property and pair names.
5. Every pattern is linear on large input.
6. `Bearer` also takes the value behind label words (`Bearer Bearer x`,
   `Bearer token x`, `Bearer password "x"`): `bearer`, `token`, `secret`,
   `password`, `api_key`. A name followed by `=` or `:`, also a prefixed one
   such as `access_token:`, is kept and left to the assignment rule. Not
   covered: other words between `Bearer` and the value (`Bearer token is x`,
   `Bearer access token x`), `Bearer: x`, `Bearer "x"`, and `Basic x` outside
   an authorization or cookie header.

Over-redaction is accepted. A secret without a recognisable name or prefix
stays unrecognised.

## Tasks

### Task 1: red tests

- [x] `test/diagnostic-text.test.ts`: one case per missed shape, on all three
      sinks: `Basic` and `Token` on the next line; `x token=` with the token on
      the next line; `token=` on the next line without a header; a tab inside a
      `token=` value; BEL before `sk-`; ANSI as the only separator behind
      `Bearer`; an unquoted header pair; lower-case `bearer`; `Cookie`;
      `Set-Cookie`; cookie properties in a debug record.
- [x] Load tests (under 2 s, 500,000 characters): one long word, `a-` and
      `token` repeated, `cookie` repeated, on screen and in a record.
- [x] Keep tests: lines after a redacted header survive (also on a second
      pass); a debug string with ANSI but no credential is unchanged.
- [x] Run `npx vitest run test/diagnostic-text.test.ts`, record the failures.

### Task 2: shared core

- [x] Implement behaviour 1-5 in `src/diagnostic-text.ts`; move the separator
      handling of `sanitiseMessage` (`src/error-log.ts`) into it if needed.
- [x] Existing tests stay unchanged; report any that would have to change.

### Task 3: documentation and gates

- [x] README security notes and `debug` row; `CHANGELOG.md` under Unreleased.
- [x] `npm run typecheck`, `npm run lint`, `npm run format:check`,
      `npm run test:coverage`, `npm run build`.
- [x] Commit `fix:`.
- [ ] Mutation check by someone else than the test author, review, PR.
