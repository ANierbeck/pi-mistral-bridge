# Inherited env case sensitivity: a lowercase vibe_* key overrode the bridge-set VIBE_* key

Date: 2027-01-01. Branch `fix/inherited-env-case`. Unit-level evidence only;
no run against the real `vibe-acp` (that would consume the owner's Mistral
allowance, AGENTS.md §4).

## Finding

`sanitizeInheritedEnv` (src/vibe-protocol.ts) dropped an inherited env key
only when it started with the exact uppercase prefix `VIBE_`
(`key.startsWith(VIBE_ENV_PREFIX)`), except the exact key `VIBE_HOME`.
Vibe however parses its environment case-insensitively, so an inherited
differently-cased `vibe_*` variable survived sanitization and could override
the bridge-set uppercase key in the child — e.g. an inherited lowercase
`vibe_enable_auto_approve=true` winning over the bridge-set
`VIBE_ENABLE_AUTO_APPROVE=false`, which violates AGENTS.md §15 (auto-approve
is never used in provider mode). The same override worked for
`vibe_enabled_tools` (the ADR-0006 tool gate) and
`vibe_default_approval_policy`.

Introduced in commit `ff367c3` (2026-11-24); present in every release from
v0.1.0 through v0.6.0 (`git tag --contains ff367c3`). Exploit precondition: a
differently-cased `vibe_*` variable in the Pi process environment (for example
a project-local env loader) — it needs local environment control, it is not
remote.

## Verified from source (vibe-acp 3.2.10, read-only research per AGENTS.md §16)

In `vibe/core/config/layers/environment.py`:

- `_VariablesSource.__init__` builds pydantic-settings' env source with
  `case_sensitive=False` and `env_prefix="VIBE_"`.
- `_vibe_variables` filters with `name.upper().startswith("VIBE_")` and
  returns a name-sorted tuple (uppercase names sort before lowercase ones).
- `_parse` builds `dict(variables)` in that sorted order.
- `_load_env_vars` returns `{name.lower(): value for ...}`, in which later
  entries overwrite earlier ones.

Net effect: an inherited lowercase `vibe_enable_auto_approve=true` sorts
after the bridge-set `VIBE_ENABLE_AUTO_APPROVE=false` and wins in the
lowercased dict. The env layer feeds the session config fields
`default_approval_policy` and `enable_auto_approve`
(`vibe/core/config/vibe_schema.py`), so the winning key takes effect as
session config.

All of the above was re-checked against the installed vibe-acp 3.2.10 source
for this note. NOT verified: no live run against the real `vibe-acp`; the
case-insensitive parse mechanism is from source reading, not from an
integration run.

## Fix

`sanitizeInheritedEnv` now matches the prefix case-insensitively
(`key.toUpperCase()`). Any casing of `VIBE_HOME` passes through unchanged:
Vibe honors `VIBE_HOME` case-insensitively too, AGENTS.md §14 says the bridge
must not hide the user's own `VIBE_HOME`, and the bridge never sets it, so
there is no bridge value to protect. Regression tests in
test/vibe-protocol.test.ts (red first: 2 failed, 47 passed against the
unfixed implementation) cover lowercase/mixed-case `vibe_*` keys, `VIBE_HOME`
in any casing, and the merged child env (sanitize + `buildProviderProcessEnv`,
mirroring `VibeAcpProcess.start`).

Call sites: `sanitizeInheritedEnv` has exactly one call site,
`VibeAcpProcess.start` (src/acp-client.ts). Provider-mode pools, model
discovery (src/models.ts) and the AskVibe pool (src/ask-vibe.ts, its own
`VibeProcessPool`) all spawn through `VibeAcpProcess.start`, so the fix
covers both modes.

## Observations (not changed here)

- The `NEVER_SET_ENV_KEYS` guard in `VibeAcpProcess.start` (src/acp-client.ts)
  checks only the exact key `VIBE_HOME`; a differently-cased bridge-set
  `vibe_home` would not trip it. `buildProviderProcessEnv` never sets any
  casing of `VIBE_HOME` (pinned by test for the exact key), so this is a
  hardening opportunity, not a live defect. Widening the guard is left to a
  separate decision.
- If the inherited env carries two casings of `VIBE_HOME` with different
  values, both pass through and Vibe's sorted-then-lowercased last-wins decides
  between them. That is the user's own environment conflict, not one the bridge
  introduces.
