# ADR-0017: Case-insensitive deny matching for the provider read allowlist

## Status

Accepted (2026-12-04). Amends
[0015](0015-normalized-allowlist-matching-and-deny-list-hardening.md).

## Context

ADR-0015 made the provider read allowlist compare normalized paths and
recorded a case-sensitive comparison as an accepted limitation. Its
consequence states that a widened allowlist still keeps `models.json` and
`VIBE_HOME` unreadable. On macOS the default APFS volume is case-insensitive:
`<piAgentDir>/Models.json` or `~/.VIBE/...` resolve to the same files as their
lower-case spellings, but byte comparison does not match the deny prefix. The
guarantee was therefore overstated on the platform the bridge is primarily used
on (release review of 0.2.0, finding Important 3).

The review also found that `posix.normalize('/x/vibe/')` keeps the trailing
slash, so a denied prefix `/x/vibe/` did not match the directory `/x/vibe`
itself (minor finding 1).

## Decision

1. The denied-prefix comparison is case-folded: the normalized location and the
   normalized denied prefix are both lower-cased before comparing. On a
   case-sensitive filesystem this can only over-deny.
2. The allowed-prefix comparison stays case-sensitive, so a case variant of an
   allowed prefix is not allowed (fail closed on both sides).
3. Trailing slashes on a prefix are ignored for both lists (a lone `/` stays);
   `/x/vibe/` matches `/x/vibe` and its children.
4. A relative `VIBE_HOME` stays undenied: the bridge cannot resolve it reliably.
   This is documented in the README; an absolute or `~`-relative `VIBE_HOME`
   is required for the deny entry to take effect.
5. All other ADR-0014/0015/0016 rules are unchanged.

## Consequences

- On case-insensitive filesystems the fixed deny list can no longer be
  bypassed by changing the case of a path segment.
- On case-sensitive filesystems a path that differs from a denied prefix only
  by case is also rejected; the cost is a rare unnecessary `reject_once`.
- Symlinks are still not resolved (ADR-0015 limitation unchanged).
- The allowlist remains a limit on Vibe's own `read_file` builtin only; it is
  not a credential boundary against the model, because Pi's own tools stay
  unrestricted in provider mode (ADR-0002).
