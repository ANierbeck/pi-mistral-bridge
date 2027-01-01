# Vibe 3.2.10 alignment and exact permission options

## Status

in progress (2027-01-01). The owner approved the exact-optionId design on
2027-01-01. This plan and ADR-0044 are committed before implementation;
ADR-0044 remains Proposed until the owner accepts its exact wording.
Implementation committed locally on 2027-01-01, including the ADR-0014
exception; review and PR are still pending.

## Problem

The bridge is verified against vibe-acp 3.2.3, while 3.2.10 is available.
Source inspection of the 3.2.10 wheel shows a new permission option
`allow_once_outside_workspace` with kind `allow_once`. For an outside-workspace
path Vibe offers that option together with `reject_once`, not a plain
`allow_once`. The bridge currently falls back from optionId to kind in
`src/acp-client.ts` and `src/ask-vibe.ts`; it can therefore select the
outside-workspace grant during an automatic allow decision.

Vibe 3.2.10 also carries title, kind, locations and input on permission
requests. This matters for request-carried subagent `read_file` calls, which
ADR-0014 decides through the path allowlist. The existing comment that says
3.2.3 sends no request locations becomes stale after the upgrade.

Release 0.6.1 is not approved. The owner decided to do this upgrade and the
permission hardening before the final black-box run.

## Solution

1. Record the source evidence in
   `docs/research/2027-01-01-vibe-3-2-10-permission-surface.md` and the
   automatic-selection decision in Proposed ADR-0044.
2. Add red-first regression tests proving that no automatic provider or AskVibe
   path selects `allow_once_outside_workspace` through a kind fallback.
3. Select automatic allow/reject answers by exact optionId only. If the exact
   option is absent, answer `cancelled` (fail closed), never another option
   with the same kind. Keep anomaly logging and the rule that every request is
   answered unchanged. One exception (controller decision 2027-01-01, ADR-0044):
   an ADR-0014 allowlisted provider read may take
   `allow_once_outside_workspace` when `allow_once` is not offered, because
   3.2.10 offers nothing else for a read outside the workspace. Both 3.2.3 and
   3.2.10 stay supported, without a version check. Two AskVibe cases do not end
   in `cancelled` (owner decision 2027-01-01, ADR-0044): a session grant does
   not cover a request without `allow_once`, so the dialog is shown; a headless
   request without an allowed `allow_once` is answered `reject_once` when that
   is offered.
4. Leave an explicit AskVibe UI choice unchanged: the user may deliberately
   pick an offered option, including an outside-workspace option in AskVibe
   mode. Only automatically derived allow/reject options are exact-ID matched.
5. Characterize request-carried subagent `read_file` calls with the 3.2.10
   request shape before changing that code path. If the existing ADR-0014
   fallback already allows exactly the allowed locations and rejects all
   others, make no production read-path change; add the verification tests and
   update stale comments only. Any actual defect gets a separate red-first
   minimal fix within ADR-0014/0015/0016/0017.
6. Upgrade the uv tool `mistral-vibe` to 3.2.10, update
   `VIBE_VERSION_VERIFIED`, README and CHANGELOG evidence, run all gates on
   Node 26 and Node 22, review the diff and land the branch through a PR.

No integration test against the real vibe-acp is part of this plan. The final
black-box run happens only on the resulting final HEAD with the owner-approved
budget (at most 10 prompts; model still to be confirmed).

## Open decisions

- The owner still needs to accept the exact ADR-0044 wording; the design
  decision itself is approved.
- The request-carried read characterization determines whether any production
  read-path edit is needed. A green characterization must not be turned into an
  unnecessary code change.
- The model for the final owner-approved integration run remains to be named.
- README/CHANGELOG review corrections and the diagnostic-pair test isolation
  are separate problems and get separate plans/PRs.

## Verified against

- `origin/main` and this branch base:
  `a1ab2e90862e2b5e8621754dc682c261be6617e5`.
- Host: vibe-acp 3.2.3, uv tool `mistral-vibe v3.2.3`, Pi 1.12.0, Node
  26.15.1 and 22.24.0, npm 11.21.3.
- 3.2.10 wheel
  `/tmp/mv3210/mistral_vibe-3.2.10.whl`, SHA-256
  `fed0907688b040904047c503f76bbfc149ae48c8d09b9761db8e17cbceb963bb`.
- Extracted 3.2.10 sources under `/tmp/mv3210/extracted/`; exact citations
  are in the linked research note. No 3.2.10 runtime or integration run has
  happened yet.
- Baseline gates on `a1ab2e9` were green in
  `/tmp/verify-release-a1ab2e9.log` (22 files, 1751 tests). The diagnostic
  pair-masking probe is saved in subagent artifact
  `70a30175-7be7-46e5-b13a-973758eb9bc5_worker_output.md` and restored its
  throwaway worktree cleanly.

## Tasks

- [x] Controller: verify the review findings, obtain the owner's exact-ID
  design approval, and commit this plan, ADR-0044 and the research note.
- [x] Worker: add the 3.2.10-shaped request-carried read characterization tests
  in `test/acp-client.test.ts` first. Record green/red evidence before any
  read-path production edit. Cover allowed absolute locations, denied and
  outside locations, relative/missing locations, and foreign/missing tool
  names. Use synthetic paths only.
- [x] Worker: add red-first tests in `test/acp-client.test.ts` and
  `test/ask-vibe.test.ts` where the offered options are only
  `allow_once_outside_workspace` (kind `allow_once`) and `reject_once`.
  Automatic allow paths must not select the outside option. Also pin that an
  exact `allow_once` is selected when present and that an explicit AskVibe UI
  choice is returned unchanged. Run the new automatic-path tests against the
  unfixed implementation and save the red output.
- [x] Worker: implement the minimal exact-ID selection in
  `src/acp-client.ts` and `src/ask-vibe.ts`, with the protocol constant and
  comments in `src/vibe-protocol.ts`. Do not change explicit UI selection,
  allowlist prefixes, anomaly text, or persisting-option policy.
- [x] Worker: apply any read-path change only if the characterization proves a
  defect; otherwise limit that part to tests and stale comments.
- [x] Worker: run `uv tool upgrade mistral-vibe`, verify
  `vibe-acp --version` reports 3.2.10, and update
  `src/vibe-protocol.ts`, README, CHANGELOG and the research note with the
  actually installed version. Do not run MISTRAL_BRIDGE_IT or the real ACP
  agent.
- [x] Worker: run `/tmp/verify-final-one.sh` for this worktree and branch
  (typecheck, lint, format:check, vitest, coverage, build on Node 26 and 22,
  then secret-scan), inspect the final diff, and commit locally with the red
  evidence and gate results in the commit body. No push.
- [ ] Controller: read the diff, re-run the gates, dispatch the builtin
  reviewer with the filled review template, resolve every finding, then push
  and open the PR under AGENTS.md section 8. No tag, release or npm publish.
