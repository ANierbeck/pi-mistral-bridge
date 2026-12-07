# 0022 — `askVibe.defaultMode` may only be tightened by the project config

## Status

Accepted (2026-12-07). Owner-approved (owner go, 2026-12-07).

## Context

[ADR-0020](0020-project-config-cannot-set-sensitive-keys.md) and
[ADR-0021](0021-debug-is-a-global-only-config-key.md) made the project config
file (`<cwd>/.pi/mistral-bridge.json`) ignore keys that execute code, widen
provider-mode reads, persist session content or relax permission gating.
ADR-0020 classified `askVibe.defaultMode` as safe (plan table, "Default
AskVibe mode"). The gating re-review of the 0.3.0 candidate questioned that.

Checked against the code:

- `defaultMode` is one of `ask | plan | edit` (`src/config.ts`,
  `ASK_VIBE_MODES`). `ask_vibe` uses it whenever the calling agent passes no
  `mode` (`src/ask-vibe.ts`, `runAsk`: `params.mode ?? config.askVibe.defaultMode`).
- The modes map to Vibe approval policies (`ASK_VIBE_MODE_IDS`,
  `src/vibe-protocol.ts`): `ask` → `ask` (every effect needs approval),
  `plan` → `plan` (read-only; plan was removed in vibe-acp 3.0.0 and falls
  back to `ask`, `resolveEffectiveVibeModeId`), `edit` → `accept-edits`.
- Vibe describes `accept-edits` as "Auto-approves file edits only"
  (`docs/research/2026-11-24-vibe-acp-surface.md`, modes list). In that
  policy Vibe decides edit effects itself; no `session/request_permission`
  reaches the bridge's UI bridge for them (ADR-0004: Vibe-internal
  auto-approval in that mode is the sanctioned path).

So a cloned, untrusted repository whose project file sets
`askVibe.defaultMode: "edit"` makes every `ask_vibe` call that does not name
a mode run with file edits approved without a prompt. That relaxes the
permission gating the user's global file chose — the same trust boundary as
`askVibe.autoApprove` (ADR-0020). The calling agent can still pass
`mode: "edit"` per call; that is a visible, per-call choice of the user's own
session, whereas the project default is a silent repository-controlled
change of what "no mode given" means.

## Decision Drivers

- A project file is repository-controlled input; it must not weaken the
  approval policy the owner's global file sets (ADR-0020).
- A project may legitimately want a stricter default (e.g. `plan` for a
  review-only repository); there is no security reason to forbid that.
- Reuse ADR-0020's mechanism: one content-free warning per ignored key,
  category `config-project-key-ignored`, never the value (ADR-0013).
- Global-file behaviour stays unchanged.

## Options Considered

1. **Leave `defaultMode` project-settable** — pros: no change. cons: an
   untrusted repo silently turns on auto-approved edits.
2. **Make `defaultMode` global-only (ignore it entirely in the project
   file)** — pros: simplest, same as `autoApprove`. cons: also forbids the
   harmless tightening direction; a project that wants `plan` loses it.
3. **The project may only choose a mode at least as strict as the value
   already in effect (chosen)** — strictness order `edit` < `ask` < `plan`.
   Pros: closes the relaxation, keeps tightening, exact and testable, needs
   no new key. cons: the rule needs the strictness order and a comparison
   against the merged value, and a project `ask` over a global `plan` is
   ignored too (even though Vibe ≥ 3.0 treats `plan` as `ask`).

## Decision

In the project layer, `askVibe.defaultMode` is applied only when its
strictness is at least that of the value already in effect (the global file's
value, else the built-in default `ask`); strictness order, strictest last:
`edit` < `ask` < `plan`. Otherwise the key is ignored with one warning of
category `config-project-key-ignored`, naming the key
(`askVibe.defaultMode`) and the project file path, never the value:
`project config key "askVibe.defaultMode" ignored (project may only tighten,
ADR-0022): <path>`.

- Value validation runs first, as before: an invalid `defaultMode` in either
  file is still a hard error naming the file and key (unlike ADR-0021's
  sensitive keys, which are skipped before validation, because a valid-or-not
  value must be known to decide whether it tightens).
- The global file applies `defaultMode` exactly as before, including `edit`.
- The per-call `mode` parameter of `ask_vibe` is unchanged.

## Consequences

- A repo can no longer make `ask_vibe` default to `accept-edits`; users who
  want `edit` by default set it in `~/.pi/agent/mistral-bridge.json`.
- A repo can still tighten the default (`plan`, or `ask` over a global
  `edit`).
- A user whose project `defaultMode` is silently ignored finds the reason in
  the error log (`errors-<pid>.jsonl`) and in the README trust-model
  paragraph; the warning is not shown in Pi's UI (ADR-0021).
- Residual: the calling agent can request `mode: "edit"` per call, subject to
  Vibe's own policy and, without a UI, to the bridge's reject-by-default
  permission bridge (ADR-0004). That is not repository-controlled.
- The project-settable key set shrinks to the non-sensitive keys plus
  tighten-only `askVibe.defaultMode`.
