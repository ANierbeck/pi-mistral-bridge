# 0029 — The bridge follows Pi's agent directory

## Status

Accepted (2026-12-22, owner decision; proposed 2026-12-12). Refines ADR-0014
and ADR-0015 (the provider read deny list and allowlist defaults); ADR-0013
(error log location) and AGENTS.md §6 (where the global config lives) are
unchanged in intent.

## Context

Pi lets the user move its agent directory away from `~/.pi/agent` with the
`PI_CODING_AGENT_DIR` environment variable or the `--agent-dir` flag (which
sets the same variable at startup). The bridge had `~/.pi/agent` fixed in five
places: the global config file, the debug and error log directory, the doctor
report, the default read allowlist, and the provider read deny list.

With a relocated agent directory this had two effects:

- The global config and the logs were looked up and written in a directory Pi
  no longer uses, so the user's `mistral-bridge.json` was silently not read.
- The deny list protected `~/.pi/agent/auth.json`, `sessions/` and the other
  entries of the wrong directory. The real ones were not on the list, so a
  provider-mode `read_file` could be allowed to reach them (ADR-0014 relies on
  the deny list taking precedence over the allowlist).

## Decision

- One module, `src/pi-paths.ts`, resolves the agent directory: the value of
  `PI_CODING_AGENT_DIR` when it is set and not empty, otherwise
  `<home>/.pi/agent`. `~` and `~/...` expand against the home directory; a
  relative value becomes absolute. The value is read at each call, never
  cached.
- The global config file, the log directory, the doctor report and the default
  read allowlist (`skills/`, `npm/`) use the resolved directory.
- The deny list covers the resolved directory **and** `~/.pi/agent` when they
  differ: files left behind in the default directory stay sensitive.
- The rules are re-implemented from Pi's `getAgentDir()` instead of importing
  it. The peer range is `"*"`, and the module is testable with an injected home
  directory and environment, which the bridge's other path logic already uses.
- The project config (`<cwd>/.pi/mistral-bridge.json`) is unchanged.

## Consequences

- A relocated Pi works with the bridge without extra configuration, including
  the container setups that set `PI_CODING_AGENT_DIR`.
- The deny list has up to twice as many entries when Pi is relocated.
- If Pi changes how it resolves the directory, `src/pi-paths.ts` is the one
  place to update; the tests pin the current rules.
- Tests must not inherit the variable from the developer's environment;
  `test/setup-env.ts` clears it.
