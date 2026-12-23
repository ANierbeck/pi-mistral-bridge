# Fix #102: rebuild tool guide uses the per-session MCP server name

## Status

Done (2026-12-23). Merged to `main` as `36edb814c69a440cebcf7001a80bbe2fe82db211`
(PR #109, refs #102); issue #102 closed as completed with a pointer to that
commit. The owner approved the design before any test or production-code
edit. Full gates and the final review passed before the merge. The review
found no Critical or Important issues; its two Minor findings were addressed.
The fix is in `Unreleased` and not yet in a published version. No real
`vibe-acp` integration run was performed.

## Problem

External issue #102 reports that the ADR-0023 rebuild guide names
`tools.mcp_pi.*`, while the sandbox exposes `tools.mcp_pi_<label>.*`.
In `MistralProvider.runRebuild()`, `renderToolGuide(tools, bridge.serverName)`
runs before `bridge.openScope()`. The following `session/new` registers the
same turn as `sessionMcpServerName(bridge.serverName, scope.label)`, so the
prompt and the actual programmatic tool path disagree (ADR-0019 and ADR-0023).

## Solution

Render the guide from the actual `mcpServerName` immediately before
`session.prompt()`, inside the existing prompt `try` whose `catch` closes
the ACP session and scope. Remove the earlier family-only guide/framing/prompt
construction. This keeps every render or prompt failure on the established
cleanup path and avoids predicting a scope label.

Add a provider regression test that derives the expected guide from each
recorded `session/new` name, including a rebuild with a fresh scope label.
Update the two exact rebuild-prompt expectations that currently pin the wrong
family-only path. Pure `renderToolGuide()` unit tests with an explicit
`'pi'` argument remain valid and unchanged.

## Open decisions

Resolved on 2026-12-23: the owner explicitly instructed closing #102 before a
release; it was closed as completed with a pointer to `36edb81`, while the
merge commit keeps the `refs #102` reference. Push, PR creation and merge for
the fix were completed as PR #109.

- No run against the real `vibe-acp` is included. Such a run needs a separate
  owner approval with an explicit prompt/model budget (AGENTS.md sections 4
  and 13).

## Verified against

`origin/main` `b21c95a` (2026-12-23). Baseline gates in the clean worktree:
`npx tsc --noEmit`, `npm run lint`, `npm run format:check` and
`npx vitest run` passed; 17 files and 646 tests. Code inspection confirmed
`src/provider.ts:926` uses the family name and `src/provider.ts:937-944`
registers the per-session name. Existing `test/provider.test.ts:505-507` and
`:571` pin the family-only guide.

Post-merge status checked against `origin/main` `8ff4d8f` (2026-12-23):
`36edb814c69a440cebcf7001a80bbe2fe82db211` is the merge commit of PR #109.
GitHub reports PR #109 merged at 2026-12-23T11:03:32Z and issue #102 closed
as completed at 2026-12-23T12:09:52Z.

Implementation evidence (2026-12-23): the regression test was observed RED
against the unfixed provider (`npx vitest run test/provider.test.ts
--reporter=verbose`: 3 failed, 97 passed), then GREEN after the minimal fix
(100 passed); `npx tsc --noEmit` was clean. Spec and code-quality reviews
approved the test and provider diffs. Full gates passed: `npx tsc --noEmit`,
`npm run lint`, `npm run format:check`, `npx vitest run` (17 files, 646
tests), `npm run test:coverage` (thresholds unchanged; 94.21% statements,
87.81% branches, 92.39% functions, 96.13% lines), `npm run build` and
`git diff --check`. The final builtin `reviewer` review returned
`FINAL_REVIEW_READY=yes` with no Critical or Important findings. Its two Minor
findings were addressed: this status and evidence were updated, and the
transcript comment now records why rendering precedes this turn's
process/scope acquisition. After the comment-only edit, `npx tsc --noEmit`
and the focused provider suite (100/100) passed. Final gate results for the
exact local-commit tree are listed in the commit message.

Not checked: no real `vibe-acp` reproduction or paid integration run; these
need separate owner approval with an explicit prompt/model budget. The
external report was treated as a claim to verify locally, not as proof by
itself.

---

**Goal:** Make every ADR-0023 rebuild guide name the same MCP server that its
own `session/new` registered.

**Architecture:** Keep ADR-0019 naming and ADR-0023 prompt layout unchanged.
Move only guide/framing/prompt rendering into the existing prompt cleanup
block, after the per-session name is known.

**Tech Stack:** TypeScript, Pi provider extension, Vitest with the in-process
fake ACP agent and real loopback MCP client.

### Task 1: Commit the proposed plan — Done

**Files:**
- Create: `docs/plans/2026-12-23-fix-102-tool-guide-mcp-scope.md`

Run all four baseline gates, inspect the diff, and commit only this plan. Do
not edit tests or production code before owner design approval.

### Task 2: Add the regression test and observe it red — Done (3 failed, 97 passed)

**Files:**
- Modify: `test/provider.test.ts`

Add a small helper for recorded `session/new` records if it removes
duplication. Derive each expected guide with
`renderToolGuide(TOOLS, actualSessionName)`. Extend the existing ADR-0019
multiple-session/rebuild test so every rebuild prompt is checked against its
own registered name. Update the two exact prompt expectations at the current
lines 505 and 571 to use the recorded name instead of `'pi'`.

Run: `npx vitest run test/provider.test.ts`.

Expected: FAIL because the unfixed prompt contains `tools.mcp_pi.pi__echo`
where the test expects the actual `tools.mcp_pi_<label>.pi__echo`. Save the
failing assertion and command output for the final report.

### Task 3: Apply the minimal provider fix — Done (100 passed)

**Files:**
- Modify: `src/provider.ts` around the current lines 925-975

Delete the pre-scope `toolGuide`, `framing` and `promptText` construction.
Inside the existing `try` that calls `session.prompt()`, first call
`renderToolGuide(tools, mcpServerName)`, then build `framing` and
`promptText`, then call `session.prompt(promptText)`. Leave the `catch`
and all session/scope cleanup unchanged.

Run: `npx vitest run test/provider.test.ts`.

Expected: PASS, including the new per-session-name assertions.

### Task 4: Update user-facing and plan documentation — Done

**Files:**
- Modify: `CHANGELOG.md`
- Modify: `docs/plans/2026-12-02-pi-tool-guide.md`
- Modify: `docs/plans/2026-12-23-fix-102-tool-guide-mcp-scope.md`

Add an `Unreleased` / `Fixed` entry describing the per-session tool path
with `refs #102`. Replace the old plan's stale open-issue note with a link to
this fix plan. Mark this plan's execution steps and status from the evidence;
do not mark it done before all gates and reviews pass.

### Task 5: Verify and review — Done (no Critical/Important; Minor findings addressed)

**Files:**
- Review the complete diff in `src/provider.ts`, `test/provider.test.ts`,
  `CHANGELOG.md` and the two plans.

Run: `npx tsc --noEmit`, `npm run lint`, `npm run format:check`,
`npx vitest run`, `npm run test:coverage` with thresholds unchanged,
`npm run build`, and `git diff --check`.

Dispatch the builtin `reviewer` using the `requesting-code-review` skill and
the filled template. Resolve every Critical or Important finding with the same
red-first bar. The controller reads the diff and re-runs the gates.

### Task 6: Commit, push, PR and merge — Done, merged as `36edb81` (PR #109)

The logical fix was batched into one conventional `fix:` commit with the red
evidence, gates, `Assisted-by: pi coding agent (router/dynamic)` and the
required generator trailer. Push, PR creation and merge were explicitly
approved by the owner and completed as PR #109. No tag, release or publish
was performed.
