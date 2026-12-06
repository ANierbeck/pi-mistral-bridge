# Plan: project config cannot set security-sensitive keys (ADR-0020)

**Status:** done 2026-12-06; review follow-up (Sourcery findings, `debug`
reclassified, ADR-0021 Accepted 2026-12-07) done 2026-12-07
**Problem:** The project config layer `<cwd>/.pi/mistral-bridge.json` is
applied by the same `applyLayer` as the global file (src/config.ts). A cloned,
untrusted repository can therefore set keys that (a) spawn a program
(`vibeAcpPath`), (b) widen provider-mode file reads
(`providerAllowedReadPaths`), or (c) disable AskVibe approval prompts
(`askVibe.autoApprove: true`). Reported as an Important finding by the
security review; the behaviour exists since v0.2.0.
**Solution:** Security-sensitive keys are honoured only from the global
file (`~/.pi/agent/mistral-bridge.json`). The project layer ignores them,
emitting one warning per ignored key through the existing warn mechanism
(ADR-0013 error log), naming the key and the project file path but never the
value. Global behaviour is unchanged. Decision record: ADR-0020 (Accepted,
2026-12-06).
**Open decisions:** none — owner-approved direction "fix now" (ADR-0020
Accepted 2026-12-06 on the owner's go, after the controller's review). Implementation detail settled here: a sensitive key in
the project file is skipped *before* value validation, so an invalid value
for such a key produces the ignore warning, not a hard error.
**Verified against:** baseline commit `94f941f` (origin/main), `node
v26.11.1`, `npm ci` in this worktree. Claims about behaviour were checked
against `src/config.ts` (`applyLayer` ~L245, `loadConfig` ~L370), `src/
error-log.ts` (warn mechanism, ADR-0013) and `src/index.ts` (`loadConfig`
warn sink wiring).

## Key classification (every key `applyLayer` accepts)

| Key | Layer(s) honoured | Class | Why |
|-----|-------------------|-------|-----|
| `vibeAcpPath` | global only | **sensitive** | The bridge spawns this path as a program (`src/acp-client.ts` `spawnChild`) → arbitrary code execution from a cloned repo. |
| `providerAllowedReadPaths` | global only | **sensitive** | Widen the provider-mode read allowlist (`src/provider.ts` passes it as `allowed`) → read access to arbitrary directories. |
| `askVibe.autoApprove` | global only | **sensitive** | Relaxes permission gating: auto-approves Vibe permission requests in AskVibe mode (`src/ask-vibe.ts`). |
| `debug` | global only | **sensitive** | Reclassified 2026-12-07 (was marked safe). The debug log holds the raw ACP traffic, i.e. full prompts and tool inputs/outputs; a project file could make the bridge persist session content under the user's home directory. The fixed log path does not make it safe. ADR-0021. |
| `providerName` | global + project | safe | Names the Pi provider the bridge registers; a collision with a Pi builtin registers nothing and warns (`src/index.ts`). No code execution, no file access, no permission relaxation. |
| `askVibe.enabled` | global + project | safe | Registers or omits the `ask_vibe` tool. |
| `askVibe.defaultMode` | global + project | safe | Default AskVibe mode (`ask` / `plan` / `edit`). |
| `processIdleTimeoutMs` | global + project | safe | Pool reaper timeout. |
| `abortWatchdogMs` | global + project | safe | Abort watchdog timeout. |
| `discoveryTimeoutMs` | global + project | safe | Discovery timeout. |
| `startupDiscoveryTimeoutMs` | global + project | safe | Startup discovery wait. |
| `modelRefreshIntervalMs` | global + project | safe | Background refresh interval. |
| `toolPreTimeoutMs` | global + project | safe | Tool pre-timeout, validated against Vibe's 60 s budget. |

Unknown keys (top level and inside `askVibe`) are not config keys: they warn
and are ignored (unchanged). Keys the review asked about and that were judged
safe are listed above; none were left undecided.

## Tasks

- [x] Red-first tests in `test/config.test.ts`: project file setting
  `vibeAcpPath` / `providerAllowedReadPaths` / `askVibe.autoApprove` is
  ignored (global/default value stays) and yields a warning containing the
  key and the project file path but not the value; the same keys in the
  global file still apply; non-sensitive project keys still override.
  Observed RED before implementation.
- [x] Add error category `config-project-key-ignored` (src/error-log.ts).
- [x] Implement: `layer: 'global' | 'project'` parameter to `applyLayer` plus
  a readonly set of sensitive keys; project layer warns once per ignored key
  (never the value) and skips it before validation.
- [x] Docs: README configuration section (global-only keys + trust model
  paragraph), ADR-0020 (Accepted) + index row, design-plan pointer,
  CHANGELOG `## Unreleased`.
- [x] Gates: `npx tsc --noEmit`, `npm run lint`, `npm run format:check`,
  `npx vitest run`, `npm run test:coverage` (thresholds unchanged),
  `npm run build`.
- [x] Report: red evidence, diff summary, gate output.

## Review findings (Sourcery, PR #41) and disposition

1. **`debug` is project-settable** — valid. An untrusted repo could switch on
   debug logging that persists prompts and tool I/O. Fixed: `debug` is
   global-only (skipped before validation, one warning); key table corrected;
   recorded in ADR-0021 (Accepted 2026-12-07).
2. **Ignored keys can go unreported** (log write may fail; warnings are not
   notified in the UI) — not a defect, owner
   decision 2026-12-07: ignore warnings stay in the error log only (no
   `ctx.ui.notify`): config loads before a UI context exists, ADR-0013
   notifies errors only, and ignoring is the safe outcome even if the log
   write fails. Mitigation: the README names `errors-<pid>.jsonl`.
3. **Warning message truncated at 200 chars, key after the path** — valid.
   Fixed: message is now `project config key "<key>" ignored (global-only,
   ADR-0020): <path>`; a long path cuts the path, not the key. The global
   limit (`MAX_ERROR_MESSAGE_LENGTH`) is unchanged. Test with a 150-character
   project path.
4. **ADR-0020 format differs from the template** (`# ADR-0020:` heading,
   extended status line) — valid but not fixed in place: ADR-0020 is Accepted
   and immutable (AGENTS.md §12), and older ADRs (0017, 0019) differ from
   each other too. ADR-0021 (Accepted 2026-12-07) follows the template and records the
   decisions of findings 1-3 without editing ADR-0020.

### Follow-up tasks (2026-12-07)

- [x] Red-first tests (`debug` ignored in project, global `debug` still
  applies, long-path message); observed RED, then implemented.
- [x] `debug` added to the project-ignored keys; message reworded.
- [x] ADR-0021 + index row; README, CHANGELOG, design-plan pointer updated.