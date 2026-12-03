# Plan: Provider-mode read-path allowlist (ADR-0014)

**Status:** in progress 2026-12-03
**Problem:** Vibe's read-only `read_file` builtin in provider mode answers
every non-Pi permission request with `reject_once` plus an anomaly record
(ADR-0006/ADR-0011). Legitimate reads of Pi skills under the Pi agent
directory are rejected, and the anomaly noise hides real anomalies.
**Solution:** A path-scoped allowlist (ADR-0014): `kind === "read"`
permission requests whose locations all fall under configured allowed
prefixes and none under hard-deny prefixes are answered `allow_once`
(immediately, never pending, never `allow_always`); everything else keeps
the current `reject_once` + anomaly behaviour.
**Open decisions:** none — Option A approved by the owner 2026-12-03.
**Verified against:** commit `89ed4f8`, pi 1.8.0, `vibe-acp 3.1.4`,
376/376 tests green at that commit.

## Tasks

- [ ] Red-first tests in `test/acp-client.test.ts`: allowed read under
  allowlist → `allow_once`, no anomaly; denied path (`mcp.json`, logs) →
  `reject_once` + anomaly; outside allowlist → `reject_once` + anomaly;
  non-read kind → `reject_once` + anomaly. Observed RED before implementation.
- [ ] Extend `ToolCallInfo` (src/acp-client.ts ~L467, ~L646) with `kind` and
  `locations` from the ACP `session/request_permission` payload.
- [ ] Add config key `providerAllowedReadPaths` to `src/config.ts` with
  per-key validation (absolute or `~`-relative paths) and defaults
  `<piAgentDir>/skills`, `<piAgentDir>/npm`; config tests in
  `test/config.test.ts`.
- [ ] Allowlist check in `providerPermissionRequest` (~L1030–1060):
  read kind + all locations allowed + none denied → `allow_once`
  (debug-logged only); otherwise `reject_once` + anomaly.
- [ ] Gates: `npx tsc --noEmit`, `npm run lint`, `npm run format:check`,
  `npx vitest run` (coverage floors unchanged).
- [ ] Report: red evidence, diff summary, gate output.
