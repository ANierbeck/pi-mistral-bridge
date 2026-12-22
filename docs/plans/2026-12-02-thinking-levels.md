# Thinking levels: offer Vibe's levels in Pi and run each turn at Pi's level

## Status

Done (2026-12-02). Checked against Vibe 3.2.0 and Pi 1.7.0. Decision in
ADR-0024 (Accepted 2026-12-22). Evidence in
`docs/research/2026-12-02-thinking-levels.md`.

## Problem

Pi lets the user pick a thinking level per model, and passes it to the
provider as `options.reasoning`. The bridge ignored it, so every turn ran at
whatever level the user's own Vibe config holds. It also registered every
model with `reasoning` from Pi's registry and no level map, so Pi offered
either no control or levels Vibe does not have.

## Solution

1. Discovery reads `_meta.thinking_levels` from each `model` option.
2. The catalog registers `reasoning: true` and a `thinkingLevelMap` that maps
   each Pi level Vibe offers to itself and every other one to `null`. A model
   that offers only `off` gets no map and `reasoning: false`.
3. Each turn resolves the Vibe level from the map. The process pool keys on
   alias plus level, and spawns `vibe-acp` with a `VIBE_MODELS` entry setting
   that model's `thinking` for the process. Nothing is written to disk.
4. The session state records the level; a new level rebuilds the ACP session
   on the matching process, as a model switch does.

## Open decisions

- A level change costs a rebuild: the transcript is re-sent and Vibe's prompt
  cache for the old process is lost. A session-only ACP switch would avoid
  this, but vibe-acp 3.2.0 offers none.

## Verified against

Vibe 3.2.0, Pi 1.7.0, `@agentclientprotocol/sdk` 2.9.1, base `2b13a0a`.
