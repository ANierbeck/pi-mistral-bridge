# Plan: Provider read allowlist — review fixes (ADR-0015)

**Status:** in progress 2026-12-03
**Problem:** The code review of the ADR-0014 implementation (subagent
review run `5b6b8dd7`, 2026-12-03, verdict "Ready to merge — with fixes")
found two Important defects: the prefix comparison in
`isUnderPathPrefix`/`isAllowedProviderRead` (`src/acp-client.ts:494-521`)
is raw and admits `..`-segment traversal (`<piAgentDir>/skills/../auth.json`
would get `allow_once`), and the fixed deny list
(`src/config.ts:197-207`) omits `<piAgentDir>/models.json` and a relocated
`VIBE_HOME`. Minor findings: document the lexical/case-sensitive trust
model and the `kind`-based check; this plan was ticked late.
**Solution:** [ADR-0015](../adr/0015-normalized-allowlist-matching-and-deny-list-hardening.md)
(Proposed): require absolute locations and compare `path.posix.normalize`d
paths and prefixes in `isAllowedProviderRead`; extend
`providerDeniedReadPaths` with `<piAgentDir>/models.json` and the expanded
inherited `VIBE_HOME`; document the accepted limitations (symlinks not
resolved, case-sensitive comparison, any `kind === "read"` tool qualifies)
in the README config row and the `isAllowedProviderRead` JSDoc.
**Open decisions:** ADR-0015 acceptance is the owner's; symlink handling
stays a documented limitation per the review's severity assessment
(planting a symlink requires write access the threat model already
grants — not a merge blocker).
**Verified against:** review artifact
`5b6b8dd7-4769-454f-b95a-06883e8cea80_reviewer_output.md`; the controller
verified `src/acp-client.ts:494-521` and `src/config.ts:197-207` at commit
`806628a` (branch `feat/provider-read-allowlist`).

## Tasks

- [ ] Red-first tests in `test/acp-client.test.ts`: location
  `…/skills/../auth.json` → `reject_once` + anomaly; `…/skills/./x.md`
  (normalized equivalent under the allowlist) → `allow_once`;
  non-absolute location → `reject_once` + anomaly. Observed RED first.
- [ ] `isAllowedProviderRead`/`isUnderPathPrefix` (`src/acp-client.ts`):
  require `path.posix.isAbsolute(location.path)`, normalize both the
  location and the prefixes with `path.posix.normalize` before comparing.
- [ ] Red-first tests in `test/config.test.ts`: `models.json` appears in the
  deny list; a fake env `VIBE_HOME` (absolute and `~`-relative) is expanded
  and denied; the deny-list builder is exported and env-parameterized so
  tests do not mutate `process.env`. Observed RED first.
- [ ] `providerDeniedReadPaths` (`src/config.ts`): add
  `<piAgentDir>/models.json`; add the expanded `VIBE_HOME` when it is set
  and absolute or `~`-relative.
- [ ] Docs: the README `providerAllowedReadPaths` row gains the limitation
  note (normalized-lexical comparison, symlinks not resolved,
  case-sensitive; project config is trusted owner input); the
  `isAllowedProviderRead` JSDoc states the same.
- [ ] Gates: `npx tsc --noEmit`, `npm run typecheck`, `npm run lint`,
  `npm run format:check`, `npx vitest run`, `npm run test:coverage`
  (floors unchanged), `npm run build`.
- [ ] Report: red evidence, diff summary, gate output.
