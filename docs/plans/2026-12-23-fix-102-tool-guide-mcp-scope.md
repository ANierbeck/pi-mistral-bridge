# Fix #102: rebuild tool guide uses the per-session MCP server name

## Status

Proposed (2026-12-23). Owner design approval is required before any test or
production-code edit.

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

- Owner approval of this design is pending.
- Issue #102 stays referenced as `refs #102`, not closed by a merge keyword;
  the owner decides when to close it after the fix is released.
- No run against the real `vibe-acp` is included. Such a run needs a separate
  owner approval with an explicit prompt/model budget (AGENTS.md sections 4
  and 13).
- Push, PR creation and merge each need the owner's explicit GO.

## Verified against

`origin/main` `b21c95a` (2026-12-23). Baseline gates in the clean worktree:
`npx tsc --noEmit`, `npm run lint`, `npm run format:check` and
`npx vitest run` passed; 17 files and 646 tests. Code inspection confirmed
`src/provider.ts:926` uses the family name and `src/provider.ts:937-944`
registers the per-session name. Existing `test/provider.test.ts:505-507` and
`:571` pin the family-only guide.

Not checked: no real `vibe-acp` reproduction and no new red test yet; both
are intentionally after design approval. The external report is treated as a
claim to verify locally, not as proof by itself.

---

**Goal:** Make every ADR-0023 rebuild guide name the same MCP server that its
own `session/new` registered.

**Architecture:** Keep ADR-0019 naming and ADR-0023 prompt layout unchanged.
Move only guide/framing/prompt rendering into the existing prompt cleanup
block, after the per-session name is known.

**Tech Stack:** TypeScript, Pi provider extension, Vitest with the in-process
fake ACP agent and real loopback MCP client.

### Task 1: Commit the proposed plan

**Files:**
- Create: `docs/plans/2026-12-23-fix-102-tool-guide-mcp-scope.md`

Run all four baseline gates, inspect the diff, and commit only this plan. Do
not edit tests or production code before owner design approval.

### Task 2: Add the regression test and observe it red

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

### Task 3: Apply the minimal provider fix

**Files:**
- Modify: `src/provider.ts` around the current lines 925-975

Delete the pre-scope `toolGuide`, `framing` and `promptText` construction.
Inside the existing `try` that calls `session.prompt()`, first call
`renderToolGuide(tools, mcpServerName)`, then build `framing` and
`promptText`, then call `session.prompt(promptText)`. Leave the `catch`
and all session/scope cleanup unchanged.

Run: `npx vitest run test/provider.test.ts`.

Expected: PASS, including the new per-session-name assertions.

### Task 4: Update user-facing and plan documentation

**Files:**
- Modify: `CHANGELOG.md`
- Modify: `docs/plans/2026-12-02-pi-tool-guide.md`
- Modify: `docs/plans/2026-12-23-fix-102-tool-guide-mcp-scope.md`

Add an `Unreleased` / `Fixed` entry describing the per-session tool path
with `refs #102`. Replace the old plan's stale open-issue note with a link to
this fix plan. Mark this plan's execution steps and status from the evidence;
do not mark it done before all gates and reviews pass.

### Task 5: Verify and review

**Files:**
- Review the complete diff in `src/provider.ts`, `test/provider.test.ts`,
  `CHANGELOG.md` and the two plans.

Run: `npx tsc --noEmit`, `npm run lint`, `npm run format:check`,
`npx vitest run`, `npm run test:coverage` with thresholds unchanged,
`npm run build`, and `git diff --check`.

Dispatch the builtin `reviewer` using the `requesting-code-review` skill and
the filled template. Resolve every Critical or Important finding with the same
red-first bar. The controller reads the diff and re-runs the gates.

### Task 6: Commit locally and stop for the owner GO

Batch the logical fix into one conventional `fix:` commit with the red
evidence, gates, `Assisted-by: pi coding agent (router/dynamic)` and the
required generator trailer. Do not push, open a PR, merge, tag, release or
publish without the owner's explicit GO.
