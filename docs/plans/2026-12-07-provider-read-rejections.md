# Provider mode: fewer dead-end `read_file` rejections

## Status

in progress — 2026-12-07; updated 2026-12-27. Guidance step 1 and Vibe
research step 4 are done (PRs #44/#47/#77 and
`docs/research/2026-12-12-vibe-builtin-tool-visibility.md`), and the README
temp-directory paragraph of step 3 is done (2026-12-27, README
"Troubleshooting"). The two npm rejection explanations remain open.
Independent of `docs/plans/2026-12-07-provider-usage-per-step.md` (the
compaction loop); either plan can land first.

Update 2026-12-07 (research addendum in
`docs/research/2026-12-07-provider-compaction-loop-and-read-rejections.md`):
vibe-acp 3.2.1 does not change the builtin gate, and it does not stop the
model from seeing denied builtins, as far as the source shows. The rejections
are the bridge's own allowlist decision, so a Vibe upgrade cannot remove them.
Step 1 below stays the fix; step 2 was declined by the owner on 2026-12-22.
Blocker for any upgrade: 3.2.1 refuses the `permission = "allow"` line under
`[tools.task]` in the owner's Vibe config.

Update 2026-12-07 (owner observation, confirmed in the logs): the main
damage in this project is not `read_file` but the gated shell and write
builtins. `bash` was denied 450 times (178 on 2026-12-06), `edit` 32,
`write_file` 27. Those calls never reach the permission handler, so the
statistics below undercount the problem; see the "Correction" section of the
research note. Solution step 1 therefore comes first and is widened.

## Problem

Workers on `mistral-bridge/*` models report "no tool access" and spend turns
before they find the `pi__` tools.

Evidence (`docs/research/2026-12-07-provider-compaction-loop-and-read-rejections.md`,
finding B): of 4 104 permission decisions in all bridge logs, every
rejection is Vibe's `read_file` builtin (53×, plus 1 unmapped toolCallId);
4 040 bridge-tool calls were allowed. The bridge behaves per
ADR-0006/0011/0014 — the problem is what the model sees:

- Vibe keeps the `read_file` definition visible, and models use it for
  absolute paths outside cwd. Outside the read allowlist the bridge answers
  `reject_once`; the model sees a bare denial and does not learn that
  `pi__read` would work.
- 6 rejections hit `~/.pi/agent/git/` — where Pi installs git packages and
  their skills. Pi's system prompt tells the model to read those skill files,
  but the default allowlist (`defaultProviderAllowedReadPaths`,
  `src/config.ts`) only covers `~/.pi/agent/skills` and `~/.pi/agent/npm`.
- 19 rejections hit temp directories (e.g. subagent output files), 6 other
  repos or paths under `~`, 18 the intended deny list (`sessions`, `logs`).

`pi-claude-bridge` avoids the whole class by running Claude Code with
`tools: []`; Vibe 3.1.4 has no known equivalent (`VIBE_ENABLED_TOOLS` denies
but does not hide builtin definitions, `src/vibe-protocol.ts`).

## Solution

1. **Tell the model where to go.** Extend `HISTORY_PREAMBLE`
   (`src/transcript.ts`; it opens every ACP session, because every session
   starts with a rebuild prompt) by: Vibe's own `bash`, `edit`, `write_file`
   and process tools are disabled in this session and always fail; run
   commands, edits and writes with the matching `pi__` tools (`pi__bash`,
   `pi__edit`, `pi__write`), which are available as MCP tools. The builtin
   `read_file` only reads the working directory and a few allowlisted
   locations; for an ordinary file elsewhere use `pi__read`, and a refused credential,
   session or log read is intentional and must not be worked around (PR #44
   review: the hint must not steer around the ADR-0014 deny list). Tools are
   named by suffix (`…pi__bash`) because each session publishes them under
   its own server prefix (ADR-0019). The sentence names tool
   categories, not the session's tool list, because Pi's tool names can
   differ per session. This is prompt text, inside ADR-0001/§14.
2. **Allow Pi's git package directory by default.** **Declined (2026-12-22,
   owner decision):** `~/.pi/agent/git` must NOT be added to the default read
   allowlist; no new ADR shall be created for it. Number 0022 is already taken
   by the accepted askVibe default-mode ADR; the declined proposal has no
   number. Historical text: Add `~/.pi/agent/git` to the default read
   allowlist — the same trust class as the already allowed `~/.pi/agent/npm`
   (packages the user installed into Pi). The fixed deny list
   (ADR-0014/0015/0017) keeps precedence. This changes an ADR-0014 default, so
   it needs a new ADR (no number assigned, "default read allowlist includes
   Pi's git package directory", citing ADR-0014).
3. **No default for temp directories.** `/tmp` and `/var/folders` can hold
   other programs' data; users who want it set `providerAllowedReadPaths` in
   the global `mistral-bridge.json` (project config cannot, ADR-0020).
   README troubleshooting gets a short paragraph that names this and the
   `pi__read` fallback.
4. **Research only, no code: can Vibe hide builtin definitions?** Read the
   installed `vibe-acp` 3.1.4 source for a supported switch that removes
   builtin tool definitions from the model's tool list (the
   `pi-claude-bridge` `tools: []` approach). Findings go to
   `docs/research/`; a usable switch becomes its own plan and ADR. No paid
   runs.
5. **Explain the two `~/.pi/agent/npm` rejections** (default-allowed prefix)
   from the debug logs, content-free (path shape only: symlink, `..`,
   normalisation). A defect found there gets a red test and a fix in this
   branch (§7).

## Open decisions

1. **Declined (2026-12-22, owner decision):** `~/.pi/agent/git` must NOT be
   added to the default allowlist; no new ADR shall be created. Historical
   text: Approve adding `~/.pi/agent/git` to the default allowlist (step 2,
   a new ADR, number unassigned)? Recommendation: yes — same trust level as
   `npm`, and skills are explicitly meant to be read.
2. Wording of the preamble sentence: keep it generic ("allowlisted
   locations") or list the effective prefixes in the prompt? Recommendation:
   generic — listing paths would put owner-machine paths into every prompt.
3. Keep the `read_file` builtin enabled (ADR-0011) at all? It costs
   rejections outside the allowlist but saves bridge round trips inside it
   (10 allowed vs 53 rejected in the logs, plus reads inside cwd that need no
   permission request and are not counted here). Recommendation: keep it,
   revisit after step 4.

## Verified against

- Code: `f5fd86f` (`src/config.ts` `defaultProviderAllowedReadPaths` /
  `providerDeniedReadPaths`, `src/acp-client.ts`
  `providerPermissionRequest`, `src/transcript.ts` `HISTORY_PREAMBLE`,
  `src/vibe-protocol.ts` `VIBE_ENV.ENABLED_TOOLS`).
- `vibe-acp` 3.1.4; bridge debug logs 2026-11-25 to 2026-12-07 (research
  note).
- `pi-claude-bridge` 0.13.2 `src/index.ts` (comparison only).
- Not checked: reads inside cwd (no permission request, so not in the
  statistics); the reason for the two `npm` rejections (step 5).

## Tasks

Execution per AGENTS.md §13/§17: implementer = builtin `worker` on
`router/dynamic`, reviews = builtin `reviewer`; worktree
`.worktrees/fix-provider-read-rejections`, branch
`fix/provider-read-rejections`. Step 2 was declined on 2026-12-22; no
new ADR will be created.

### Task 1 — preamble guidance (solution step 1) — **Done (PRs #44/#47/#77)**

- Red test in `test/transcript.test.ts`: the rebuild prompt contains the
  `pi__read` fallback sentence (observed RED against `f5fd86f`), then the
  text change. Update snapshots only where the preamble is pinned, naming
  each.

### Task 2 — new ADR/allowlist (step 2) — **Declined 2026-12-22**

- ~~Controller writes a new ADR (Proposed; number unassigned) and the index
  line; owner accepts.~~ Declined: no new ADR shall be created;
  `~/.pi/agent/git` must NOT be added to the default allowlist.
- ~~Red tests in `test/config.test.ts` (default contains `~/.pi/agent/git`)
  and `test/acp-client.test.ts` (a `read_file` permission request for a path
  under it is `allow_once`; `~/.pi/agent/git/../sessions/x` stays rejected),
  then the change.~~ Declined with the task.

### Task 3 — README troubleshooting (solution step 3) — **Done**

### Task 4 — `npm` rejections (solution step 5)

- Content-free log analysis by a worker; defect → red test → fix, or a
  documented not-a-defect in the research note.

### Task 5 — Vibe research (solution step 4) — **Done**

- `scout` subagent reads the installed Vibe source; result in
  `docs/research/2026-12-12-vibe-builtin-tool-visibility.md` with version
  and file citations (§16).

### Task 6 — gates and review

- `npx tsc --noEmit`, `npm run lint`, `npm run format:check`,
  `npx vitest run`, `npm run test:coverage` (thresholds unchanged),
  `npm run build`; `requesting-code-review` (§1 template); PR (§8).
- No integration run is needed for tasks 1–4; if the owner wants one, at most
  2 prompts on one model the owner names.
