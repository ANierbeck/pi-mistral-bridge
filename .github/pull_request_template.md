<!--
One problem per PR. Read CONTRIBUTING.md first. Delete comments you do not need.
-->

## Problem

<!-- What is wrong or missing, and how did you notice? Link issues with
"refs #123"; do not use closing keywords unless the merge should close the issue. -->

## Solution

<!-- What does this PR change, and why this way? Name the files or modules.
If it makes an architecture decision: link the Proposed ADR and the plan. -->

## Red evidence

<!-- The new or changed test, and how it failed before the fix. Paste the
failing assertion, or the command and its output. If a test is impossible
(docs, dependency bump), say why. -->

## What this PR claims, and how to verify it

<!-- Every promise in the title or body, with the command or test that proves
it. A reviewer will check these against the running code. -->

## Checks

- [ ] One problem only (no unrelated changes, no drive-by refactors)
- [ ] `npm run typecheck`, `npm run lint`, `npm run format:check` clean
- [ ] `npx vitest run` and `npm run test:coverage` green, thresholds unchanged
- [ ] `npm run build` clean
- [ ] No hardcoded Mistral model in shipped source (AGENTS.md section 9)
- [ ] No Vibe credentials, Mistral HTTP calls, or writes to Pi/Vibe config (AGENTS.md sections 6 and 14)
- [ ] New runtime dependency: justified in the commit body (or none)
- [ ] Fixtures and snapshots are synthetic; no real prompts, tokens or personal paths
- [ ] I did not use `--no-verify` and did not run tests against the real `vibe-acp`

## AI assistance

<!-- Required. Pick one and fill in the details. -->

- [ ] No AI tools were used for this change
- [ ] AI tools were used: <!-- tool and model, and what for: code, tests, docs, review -->
- [ ] I have read and understand every changed line, and ran the gates myself
