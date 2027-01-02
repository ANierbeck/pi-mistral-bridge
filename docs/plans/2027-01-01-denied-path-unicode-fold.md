# Deny matching must follow the filesystem's Unicode folding

**Status:** done (2027-01-01). [ADR-0045](../adr/0045-unicode-folded-deny-matching.md)
is Accepted (2027-01-01).

## Problem

`isUnderDeniedPathPrefix` in `src/acp-client.ts` compared the reported location
and the denied prefix with `toLowerCase()` (ADR-0017). The default macOS APFS
volume resolves more spellings to one file, for example `auth.json` and
`auth.j` + U+017F + `on`. With a `providerAllowedReadPaths` entry that covers a
denied entry (such as Pi's agent directory), such a spelling of `auth.json`,
`sessions` or `settings.json` was answered `allow_once`. The default
configuration is not affected. The `toLowerCase()` comparison shipped in
releases 0.2.0 to 0.6.0 (commit `b0cc57a`).

## Solution

Root cause: the deny comparison used a weaker equivalence than the filesystem.

The denied comparison now folds both sides with
`NFD → lower → upper → lower → NFD` (`foldDeniedPath`). The allowed comparison is
unchanged. Red-first tests in `test/acp-client.test.ts` cover the spellings.

The measurements behind the fold are in
[the probe](../research/2027-01-01-denied-path-unicode-fold-probe.md).

## Open decisions

None. ADR-0045 was accepted by the owner on 2027-01-01.

## Verified against

`ba0b9288453d5e18e8b1892e0728f2cbc2529603`; commit `b0cc57a` and
tags `v0.2.0` to `v0.6.0` for the released code.

## Tasks

- [x] T1 Unicode-fold implementation: `foldDeniedPath` (`NFD → lower → upper → lower → NFD`)
  in `src/acp-client.ts`, denied comparison only; allowed comparison unchanged.
- [x] T2 Red-first spelling tests in `test/acp-client.test.ts` and mutation evidence.
- [x] T3 Probe moved to `docs/research/2027-01-01-denied-path-unicode-fold-probe.md`;
  affected releases corrected (0.2.0 to 0.6.0, commit `b0cc57a`).
- [x] T4 ADR-0045 owner acceptance (2027-01-01).
- [x] T5 PR review documentation corrections: ADR index and this plan aligned with
  the acceptance.
