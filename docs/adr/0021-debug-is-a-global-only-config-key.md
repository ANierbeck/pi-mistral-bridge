# 0021 — `debug` is a global-only config key

## Status

Proposed (2026-12-07).

## Context

[ADR-0020](0020-project-config-cannot-set-sensitive-keys.md) made the
project config file (`<cwd>/.pi/mistral-bridge.json`) ignore the
security-sensitive keys `vibeAcpPath`, `providerAllowedReadPaths` and
`askVibe.autoApprove`. It classified `debug` as safe because the debug log
always lives at a fixed path under `~/.pi/agent/logs/mistral-bridge/`.

The review of PR #41 (Sourcery) showed that classification was wrong. The
debug log records the raw ACP traffic, which contains full prompts and
tool inputs and outputs. A cloned, untrusted repository whose project file
sets `debug: true` therefore makes the bridge persist the user's session
content to disk under their home directory, without the user having asked
for it. Sources checked: `src/config.ts` (`applyLayer`, `debug` case),
README (`debug` row), and the plan
[2026-12-06-config-project-trust.md](../plans/2026-12-06-config-project-trust.md).

A second question came up in the same review: whether the ignore warning
should also be shown in Pi's UI. The warning is recorded through the
config warn sink (`src/index.ts` passes the error-log sink); only records of
severity `error` are notified (ADR-0013).

## Decision Drivers

- A project file is repository-controlled input; it must not switch on
  persistence of session content (the same trust boundary as ADR-0020).
- Users who want debug logging own the global file and lose nothing by
  setting it there.
- Config is loaded in `src/index.ts` before any UI context exists, so a UI
  notification from the config loader is not available.
- Ignoring the key is the safe outcome even if writing the error record
  fails.

## Options Considered

1. **Keep `debug` project-settable** — pros: per-project debugging works.
   cons: an untrusted repo can force prompt and tool I/O persistence.
2. **Make `debug` global-only, warn in the error log (chosen)** — pros: same
   mechanism as ADR-0020, no new code path; the safe value (off) wins
   regardless of logging. cons: per-project debugging needs the global file.
3. **Make `debug` global-only and also notify in Pi's UI** — pros: the user
   sees the ignore immediately. cons: no UI context exists when config is
   loaded; it would need a deferred-notification path, and ADR-0013 notifies
   errors only, so this would add a second notification rule for a warning.

## Decision

This ADR extends the global-only key set of ADR-0020 (ADR-0020 itself stays
unchanged):

- `debug` joins `vibeAcpPath`, `providerAllowedReadPaths` and
  `askVibe.autoApprove` as a **global-only** key. In the project layer it is
  skipped before value validation, so a wrong-typed value also yields the
  warning, not a hard error. The global file still applies it.
- The ignore warning keeps ADR-0020's mechanism (category
  `config-project-key-ignored`, one per ignored key, never the value) with a
  shorter message that puts the key first and the project file path last:
  `project config key "<key>" ignored (global-only, ADR-0020): <path>`. The
  error log truncates messages to 200 characters
  (`MAX_ERROR_MESSAGE_LENGTH`), so a long project path now cuts the path
  instead of the key. The global limit is not raised.
- Owner decision 2026-12-07: ignore warnings stay in the error log only
  (`errors-<pid>.jsonl`); they are **not** shown through `ctx.ui.notify`.
  Reasons: config is loaded before any UI context exists, ADR-0013 notifies
  errors only, and ignoring is the safe outcome even if the log write fails.
  The README tells users where to look.

## Consequences

- Users who enable `debug` per project must move it to the global file
  (`~/.pi/agent/mistral-bridge.json`).
- An untrusted repo can no longer cause prompts or tool I/O to be written to
  the user's home directory through the bridge config.
- A user whose project `debug` is silently ignored finds the reason in
  `~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl` and in the README
  trust-model paragraph.
- The remaining project-settable keys are the non-sensitive ones listed in
  the plan's key table.
