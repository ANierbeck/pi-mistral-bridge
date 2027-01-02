# Missing exact-option anomaly implementation plan

**Status:** done (2027-01-02); implementation complete on branch fix/missing-exact-option-clean, merge paused per owner decision. Owner approved the design in this session. Reworked onto the ed8461a base where ADR-0044 is Accepted and immutable; the behaviour change is recorded in ADR-0047 (Accepted 2027-01-02) instead of an ADR-0044 amendment.

**Problem:** In provider mode, an otherwise allowed permission request whose options omit the exact wanted optionId is answered `cancelled` without an operator-visible anomaly. The always-on error record and UI notification therefore do not explain why an allowed call was not selected (Sourcery PR #152 finding 3).

**Solution:** Keep the fail-closed `cancelled` outcome, but emit one sanitised `permission-anomaly` error with constant text when `allowed === true` and no exact selectable option exists. Errors are always written and are rate-limited to Pi's UI; warnings are not used because they do not notify. Do not emit a second anomaly for an already-rejected request. Record the behaviour change in a new Proposed ADR-0047 (ADR-0044 is Accepted and immutable on this base), the research note, and CHANGELOG. Implement in a follow-up PR so this remains one problem per PR.

**Open decisions:** None for behaviour. Merge order: follow-up PR into `feat/vibe-3-2-10-alignment`, then PR #152 into `main`; the AskVibe PR remains after PR #152.

**Verified against:** `ed8461a61f91c7a52805cde7d1be74b39c896a16` (baseline gates green: typecheck, lint, format:check, 1870 tests, coverage floors unchanged, build), plan cherry-picked as `b6bcbcd`, vibe-acp 3.2.3 and 3.2.10 source evidence already recorded in the research note. No live vibe-acp integration run is claimed.

---

**Goal:** Make a missing exact permission option operator-visible without changing the approved `cancelled` outcome.

**Architecture:** Add one narrow branch in `providerPermissionRequest` at the existing no-option return. Reuse the injected `onAnomaly` sink and the fixed `permission-anomaly` category; do not add a new logging channel or put request data in the message.

**Tech Stack:** TypeScript, Node 22 and 26, vitest, the repo gate script.

### Task 1: Commit this plan

**Files:**
- Create: `docs/plans/2027-01-01-missing-exact-option-anomaly.md`

Run the full baseline gates on both Node versions, then commit only this plan. Docs-only change: red-first is not applicable; the baseline gate evidence is named in the commit body.

### Task 2: Add driving tests and observe them red

**Files:**
- Test: `test/acp-client.test.ts` (provider permission / ADR-0044 describe block)

Add cases for:
1. An allowed bridge tool whose options omit `allow_once`: outcome stays `cancelled` and exactly one error `permission-anomaly` is emitted.
2. An allowlisted provider read with no exact `allow_once` or applicable outside-workspace option: outcome stays `cancelled` and exactly one error anomaly is emitted.
3. A rejected request with no `reject_once`: the existing rejection anomaly remains exactly one; no duplicate is added (VERIFICATION if it already passes).
4. A normally selectable exact option: selected outcome and no new anomaly (VERIFICATION if it already passes).

Run the targeted tests against unfixed `ed8461a`. Tasks 1 and 2 must fail because no anomaly is emitted; save the red output outside the repo (/tmp/missing-exact-option-rework-red.log). Label any immediately-green case as VERIFICATION, never as red-first evidence.

### Task 3: Implement the minimal anomaly

**Files:**
- Modify: `src/acp-client.ts` (`providerPermissionRequest`, no-option branch)

When `!option` and `allowed === true`, call `onAnomaly` once with `severity: 'error'`, `category: 'permission-anomaly'`, and a constant sanitised message stating that the request was cancelled because the wanted exact optionId was not offered (ADR-0047). Return `cancelled` exactly as before. When `allowed === false`, keep the existing rejection anomaly and do not log again. No tool names, option ids from the request, paths, prompts, arguments, or payloads in the record.

Run the targeted tests green and save the output outside the repo.

### Task 4: Update the versioned documentation

**Files:**
- Create: `docs/adr/0047-missing-exact-option-anomaly-is-operator-visible.md` (Proposed, cites Accepted ADR-0044)
- Modify: `docs/adr/README.md` (add the ADR-0047 index row)
- Modify: `docs/research/2027-01-01-vibe-3-2-10-permission-surface.md` (fifth addendum, 2027-01-02)
- Modify: `CHANGELOG.md`
- Modify: this plan (Status/Verified against/citations for the ed8461a base and Proposed ADR-0047)

Create Proposed ADR-0047: missing exact option means `cancelled` plus one sanitised error anomaly; UI notification is rate-limited by the existing error sink. ADR-0044 is Accepted and immutable — do not edit it. Add a short research addendum and a CHANGELOG bullet. Do not claim live Windows or vibe-acp testing.

### Task 5: Gates and commit

**Files:**
- Modify: the implementation, test, and documentation files from Tasks 2-4

Run from the follow-up worktree:

`env -u NODE_OPTIONS bash /tmp/verify-final-one.sh <worktree-path> fix/missing-exact-option-rework`

Required: both Node versions exit 0 for typecheck, lint, format:check, vitest, coverage, and build; coverage floors remain unchanged; `SCAN=0`; `git diff --check` clean; `VERIFY_DONE` names the new HEAD. Save the gate log outside the repo.

Commit one conventional commit, for example `fix: log an anomaly when an allowed permission has no exact option`. The body explains the silent-cancel problem, names the red and green evidence and gates, and carries `Assisted-by: pi coding agent (router/dynamic)`. Do not push; the controller reviews the diff and gates before any push or PR.