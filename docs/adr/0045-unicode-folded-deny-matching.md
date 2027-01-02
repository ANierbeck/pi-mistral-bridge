# 0045 — Unicode-folded deny matching for the provider read allowlist (amends ADR-0017)

## Status

Accepted (2027-01-01).

## Context

ADR-0017 Decision 1 lower-cases the location and the denied prefix before
comparing them. The default macOS APFS volume treats more spellings as one name
than `String.prototype.toLowerCase` does. Measured on 2027-01-01 (macOS 27.3.1,
Node 26.15.1): a file `auth.json` also opens as `auth.j` + U+017F + `on`, and
the same holds for U+00DF and U+1E9E against `ss`, the ligatures U+FB00–U+FB06
against their letters, and composed against decomposed (NFC/NFD) spellings.
With an allowed prefix that covers a denied entry (for example Pi's agent
directory), such a spelling was answered `allow_once`. The default allowed
prefixes do not cover a denied entry. The measurements are in
[the probe](../research/2027-01-01-denied-path-unicode-fold-probe.md).

## Decision Drivers

- The deny list must hold against every spelling the filesystem resolves to a
  denied entry.
- A change must not let the deny comparison match less than before, and must not
  widen the allowed comparison.

## Options Considered

1. **`normalize('NFC').toUpperCase().toLowerCase()`** — misses U+1E9E, which
   upper-casing leaves unexpanded, and no longer matches U+1E9E against U+00DF,
   which `toLowerCase` did.
2. **`NFD` → lower → upper → lower → `NFD`** — matched every full-case-folding,
   canonical and `toLowerCase` pair of single code points that was checked.
3. **Ask the filesystem (inode comparison)** — exact per volume, but needs I/O in
   a synchronous permission decision and does not cover entries that do not
   exist yet.

## Decision

1. The denied comparison applies
   `normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFD')`
   to both the normalized location and the normalized denied prefix. This
   replaces the lower-casing of ADR-0017 Decision 1.
2. The allowed comparison is unchanged: exact, without case or normalisation
   folding.

## Consequences

- The measured spellings of a denied entry are rejected.
- The fold matches more than APFS does (for example U+0131 against `i`), and on a
  case-sensitive volume it over-denies. The cost is a rare unnecessary
  `reject_once`.
- The equivalence table of the fold comes from Node's Unicode version and that of
  APFS from macOS. Only the versions above were measured.
- Only APFS was considered; HFS+ was not checked.
- Symlinks are still not resolved (ADR-0015 limitation unchanged).
