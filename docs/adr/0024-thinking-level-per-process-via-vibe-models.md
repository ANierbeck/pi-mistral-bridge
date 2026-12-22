# 0024 — Thinking level per process via `VIBE_MODELS`

## Status

Accepted (2026-12-22, owner decision; proposed 2026-12-02).

## Context

Pi passes the user's thinking level as `options.reasoning`, and offers a
model's levels from `reasoning` and `thinkingLevelMap`. Vibe 3.2.0 reports each
model's levels as `_meta.thinking_levels` on the `model` option, and they
differ per model (`low/high/max` for GLM 5.3, `off/low/high/max` for DeepSeek
V4.1 Flash). The bridge used neither side.

ACP's `session/set_config_option {configId:"thinking"}` writes the user's
`~/.vibe/config.toml`. ADR-0007 already rejected the same path for the model
and set the model per process through the env instead. Evidence:
`docs/research/2026-12-02-thinking-levels.md`.

## Decision Drivers

- The bridge never writes Vibe's files (AGENTS §14).
- Only documented surfaces: ACP plus Vibe's `VIBE_*` config layer (AGENTS §16).
- Pi must offer exactly the levels the model has, no invented ones.

## Options Considered

1. **`session/set_config_option thinking`.** Pros: no new process, the
   session keeps its prompt cache. Cons: writes the user's Vibe config, so
   Pi's choice leaks into the Vibe CLI.
2. **A `VIBE_MODELS` entry per process (extends ADR-0007).** Pros: per
   process, nothing on disk, and the env layer overrides only the fields it
   names. Cons: a level change means a new process and a rebuild; the entry
   must name a provider to validate.
3. **Ignore the level.** Pros: no change. Cons: Pi's control does nothing.

## Decision

Option 2, proposed.

- The catalog maps `_meta.thinking_levels` to `reasoning` and a
  `thinkingLevelMap` (same name or `null`).
- The pool key is alias plus level; the process env carries
  `VIBE_MODELS=[{alias, name: <api id>, provider: "mistral", thinking}]`.
- A level the map marks `null`, or a model without a map, sets no override.
- A level change rebuilds the session, like a model switch (ADR-0003/0007).

## Consequences

- Positive: every Vibe level is selectable in Pi; a turn runs at the chosen
  level; the user's Vibe config is untouched.
- Negative: changing the level costs a rebuild. The provider name is Vibe's
  default; a user mapping a catalog alias to another provider loses that
  mapping inside the bridge's process. This is a known, accepted limitation
  (owner decision, 2026-12-07, merging PR #48): it is documented in the README
  under Limitations. It is not verified against such a configuration: no such
  account was available, and Vibe's model option carries no provider. The
  limitation is only in effect for turns with a thinking-level override; turns
  without one start with no `VIBE_MODELS` entry at all.
- Follow-up: switch to a session-only ACP option if Vibe adds one.
