# The bridge follows Pi's agent directory

## Status

done via PR #73 on 2026-12-12. Found while smoke-testing the bundle under
Pi 1.10 with an isolated agent directory; the owner asked for it to be fixed
("das sollte ja nicht passieren"). ADR-0029 (Accepted 2026-12-22).

## Problem

Pi relocates its agent directory with `PI_CODING_AGENT_DIR` / `--agent-dir`.
The bridge hard-coded `~/.pi/agent` for its global config, its logs, the
doctor report, the default read allowlist and the provider read deny list.

- A relocated Pi ignored the user's `mistral-bridge.json` without a message.
- The deny list protected the wrong directory, so `auth.json` and `sessions/`
  of the relocated directory were not denied to provider-mode reads.
- Observed: a smoke test with an isolated agent directory and a bogus
  `vibeAcpPath` still read the real `~/.pi/agent/mistral-bridge.json` and
  started the real `vibe-acp` for model discovery.

## Solution

`src/pi-paths.ts` resolves the directory (env var, `~` expansion, relative to
absolute, read per call); config, logs, doctor and the allowlist default use
it; the deny list covers the resolved and the default directory. Details and
the reason for not importing Pi's `getAgentDir()` are in ADR-0029.

## Open decisions

None. Taken: deny both directories when they differ (conservative); no new
config key; project config unchanged.

## Tasks

- [x] Red tests: config read, allowlist default, deny list, error log dir,
      debug log dir, doctor report (6 behavioural failures before the change).
- [x] `src/pi-paths.ts` and the five call sites.
- [x] `test/setup-env.ts` so tests ignore the developer's relocation.
- [x] README, AGENTS.md (§6, §15), CHANGELOG, ADR-0029.
- [x] Review, merge. A run under a really relocated Pi is not part of this
      plan; the unit tests cover the resolution, not Pi's startup.

## Verified against

`main` at `c06f738`; Pi 1.10.0 `dist/config.js` (`getAgentDir`,
`ENV_AGENT_DIR`, `applyAgentDirArg`) and Pi 1.8.0 `dist/config.js`
(same `getAgentDir`); `docs/environment-variables.md` of Pi 1.10.0 names
`PI_CODING_AGENT_DIR`. Not verified: `--agent-dir` end to end (read from
Pi's source only).
