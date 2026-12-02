# Vibe thinking levels: where they come from and how to set one without a file write

Date: 2026-12-02 · Base `2b13a0a` · Probes: local scripts, not shipped.
Feeds `docs/plans/2026-12-02-thinking-levels.md` and ADR-0015.

## Question

Which thinking levels does each Vibe model offer over ACP, and how can the
bridge run a model at the level Pi asks for without changing the user's Vibe
configuration?

## Verified against

- `vibe-acp` **3.2.0** from the `mistral-vibe` uv tool, Python 3.12, Linux.
  Paths are relative to its `site-packages/`.
- Pi 1.7.0 (`@earendil-works/pi-ai` from the same install).

## Findings

1. **Vibe reports each model's levels on the model option.** `session/new`
   returns the `model` select; every option carries
   `_meta.thinking_levels` (`vibe/acp/utils.py`, `build_model_config`).
   Observed on this account:

   | alias | `thinking_levels` |
   | --- | --- |
   | `mistral-large-4-0` | `low`, `medium`, `high` |
   | `zai-glm-5-3` | `low`, `high`, `max` |
   | `zai-glm-5-3-flash` | `low`, `high`, `max` |
   | `deepseek-v4-1-flash-1017` | `off`, `low`, `high`, `max` |

   Vibe's standard levels are `off`, `low`, `medium`, `high`, `xhigh`, `max`
   (`vibe/config_values.py`, `THINKING_LEVELS`).

2. **The ACP switch persists.** `session/set_config_option {configId:
   "thinking"}` calls `set_thinking` → `config/model/write` without
   `session_only` (`vibe/acp/agent.py`, `set_config_option`;
   `vibe/app_server/_runtime_resources.py`, `set_thinking`), which reaches
   `_write_default_model_config` and writes the user's config
   (`vibe/app_server/_unified_harness_backend_adapter.py`). The bridge must
   not write Vibe's files (AGENTS §14), so this path is out.

3. **The env layer sets it per process.** `VIBE_*` variables are a config
   layer above the user TOML (`vibe/core/config/layers/environment.py`). It
   dumps with `exclude_unset=True`, and `models` merges by alias
   (`vibe_schema.py`, `WithDeepMerge`). A full entry is required to validate:
   a sparse `{"<alias>": {"thinking": "max"}}` is dropped. Measured against a
   local fake completion endpoint, with the user layer setting `thinking =
   "medium"`:

   | `VIBE_MODELS` | `reasoning_effort` sent |
   | --- | --- |
   | unset | `medium` |
   | `{"fake":{"thinking":"max"}}` (sparse) | `medium` (ignored) |
   | `{"fake":{"name":…,"provider":…,"alias":"fake","thinking":"max"}}` | `max` |
   | `[{"name":…,"provider":…,"alias":"fake","thinking":"low"}]` | `low` |

4. **Live, against the real service** (bridge build of this branch, pi
   1.7.0, `--thinking`):

   | model | Pi level | session `thinking` | thinking chars | output tokens |
   | --- | --- | --- | --- | --- |
   | `zai-glm-5-3` | low | low | 100 | 150 |
   | `zai-glm-5-3` | max | max | 417 | 309 |
   | `deepseek-v4-1-flash-1017` | max | max | 691 | 447 |
   | `deepseek-v4-1-flash-1017` | off | off | 0 | 2 |

   `~/.vibe/config.toml` had the same sha before and after every run.

5. **Pi's side.** A model offers thinking only with `reasoning: true`, and only
   the levels its `thinkingLevelMap` does not set to `null`; `xhigh` and `max`
   need an explicit entry (`pi-ai/dist/models.js`,
   `getSupportedThinkingLevels`). Pi clamps a requested level to the nearest
   offered one and sends `reasoning: undefined` for `off`
   (`pi-agent-core/dist/agent.js`).

## What this does not prove

The provider name in the `VIBE_MODELS` entry is Vibe's default `mistral`. A
user who maps a catalog alias to another provider in their own TOML would have
that mapping replaced for the bridge's process. No such account was available.
