# 0048 — Inherited `VIBE_*` env keys are sanitized case-insensitively; `VIBE_HOME` passes through in every casing, is never set by the bridge, and is denied in every casing for provider reads

## Status

Proposed (2027-01-02).

## Context

The bridge spawns every `vibe-acp` child through `VibeAcpProcess.start`
(src/acp-client.ts), which layers the bridge's own provider env
(`buildProviderProcessEnv`, ADR-0006) over the sanitized inherited
environment (`sanitizeInheritedEnv`, src/vibe-protocol.ts). AGENTS.md §15
requires that Vibe's own tools stay gated off in provider mode and that
auto-approve is never used (`VIBE_ENABLE_AUTO_APPROVE=false`); AGENTS.md §14
forbids the bridge to set or hide the user's own `VIBE_HOME`, where Vibe's
auth lives.

Research (docs/research/2027-01-01-inherited-env-case-sensitivity.md) found
that `sanitizeInheritedEnv` dropped only exact-uppercase `VIBE_` keys, so an
inherited differently-cased `vibe_*` key survived and could override the
bridge-set uppercase key in the child — e.g. an inherited lowercase
`vibe_enable_auto_approve=true` winning over the bridge-set
`VIBE_ENABLE_AUTO_APPROVE=false`. The override works because Vibe's env
config layer parses its `VIBE_*` config keys case-insensitively
(vibe-acp 3.2.10, `vibe/core/config/layers/environment.py`:
`case_sensitive=False`, `env_prefix="VIBE_"`, filter
`name.upper().startswith("VIBE_")`, dict keyed by `name.lower()` in which
later entries win; the layer feeds the session config fields
`default_approval_policy` and `enable_auto_approve` in
`vibe/core/config/vibe_schema.py`). The hole existed since commit
`ff367c3` (2026-11-24) and in every release v0.1.0 through v0.6.0.

A review correction on 2027-01-02 narrowed an earlier, unqualified claim:
`VIBE_HOME` itself is NOT read case-insensitively on POSIX. vibe-acp 3.2.10
reads it with `os.getenv("VIBE_HOME")` (`vibe/utils/vibe_home.py`,
`get_vibe_home`); `os.environ` matches names exactly on POSIX, so only the
uppercase key relocates the Vibe home there, while on Windows `os.environ`
ignores case and any casing counts. The case-insensitive env config layer
does not change this: it maps `VIBE_*` names to config fields, and no
`home` field exists under `vibe/core/config`. Every casing of
`VIBE_HOME` still reaches the child, because `sanitizeInheritedEnv` passes
it through in any casing — so the provider read deny list must deny every
casing's directory.

## Decision Drivers

- AGENTS.md §15: provider-mode tool gating and the no-auto-approve invariant
  must not be bypassable through inherited environment variables.
- AGENTS.md §14: the bridge never sets `VIBE_HOME` and never hides an
  inherited one (Vibe's auth lives there).
- Fail-closed matching, as established for path deny lists in ADR-0017.
- AGENTS.md §16: Vibe-side behaviour is recorded from read-only source
  reading with exact version and file references, not from assumptions.

## Options Considered

1. **Match the `VIBE_` prefix case-insensitively; pass `VIBE_HOME` through
   in every casing** (implemented) — pros: closes the override hole for every
   casing Vibe's config layer honors; keeps the user's own `VIBE_HOME`
   visible to the child on every platform. Cons: on POSIX, casings Vibe
   ignores still reach the child (harmless) and their directories must be
   denied for provider reads (over-deny, fail closed).
2. **Drop every casing of `VIBE_HOME` as well** — pros: smaller child env.
   Cons: violates AGENTS.md §14 — on Windows any casing relocates the Vibe
   home, and on POSIX the uppercase key is the user's own setting; hiding it
   would hide Vibe's auth from the child.
3. **Set `VIBE_HOME` to a bridge-controlled location** — pros: none.
   Cons: explicitly forbidden (AGENTS.md §14, `NEVER_SET_ENV_KEYS`): it
   would relocate the user's Vibe installation and hide its auth from the
   child.

## Decision

1. `sanitizeInheritedEnv` (src/vibe-protocol.ts) drops every inherited key
   whose upper-cased name starts with `VIBE_` — any casing — except
   `VIBE_HOME` in any casing, which passes through unchanged.
2. The bridge never overlays `VIBE_HOME`: `buildProviderProcessEnv` emits
   no such key in any casing, and `VibeAcpProcess.start` (src/acp-client.ts)
   rejects a merged child env in which a `NEVER_SET_ENV_KEYS` key (matched
   case-insensitively) carries a value different from the inherited one.
3. `providerDeniedReadPaths` (src/config.ts, ADR-0014/ADR-0015) denies the
   directory of every casing of `VIBE_HOME` present in the inherited env,
   deduplicated by path in first-occurrence order — every casing reaches the
   child, so every casing is denied; on POSIX this over-denies, which is the
   fail-closed side (ADR-0017).
4. Platform precision, stated so a reviewer can check code against it:
   Vibe's env config layer parses `VIBE_*` config keys case-insensitively on
   all platforms (vibe-acp 3.2.10,
   `vibe/core/config/layers/environment.py`), but `VIBE_HOME` itself is
   read via `os.getenv("VIBE_HOME")` (`vibe/utils/vibe_home.py`) —
   case-sensitive on POSIX, case-insensitive on Windows. No broader claim is
   made.

## Consequences

- The inherited-env override hole (`vibe_enable_auto_approve`,
  `vibe_enabled_tools`, `vibe_default_approval_policy` in any casing) is
  closed; regression tests pin it (test/vibe-protocol.test.ts,
  test/acp-client.test.ts, test/config.test.ts), with red evidence recorded
  in the research note and the implementation commit messages (`d0abcd4`,
  `c4cc731`, `29a11f1`).
- On POSIX, directories of differently-cased `VIBE_HOME` keys are denied for
  provider reads even though Vibe ignores those keys there — an accepted
  over-deny (fail closed, ADR-0017).
- If the inherited env carries two casings of `VIBE_HOME` with different
  values, both pass through; which one Vibe uses is platform-dependent
  (POSIX: the uppercase key; Windows: the platform decides). That is the
  user's own environment conflict, not one the bridge introduces.
- Verified at unit level only: no run against the real `vibe-acp` was
  authorized (AGENTS.md §4). The Vibe-side claims come from read-only source
  reading of vibe-acp 3.2.10 (files named above) and are recorded in
  docs/research/2027-01-01-inherited-env-case-sensitivity.md; an
  owner-approved integration run remains an open verification step.
- This ADR stays **Proposed** until the owner accepts it (AGENTS.md §12).
