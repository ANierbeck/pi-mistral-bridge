# Provider mode reports per-call usage instead of cumulative counters

## Status

done — released in 0.3.0 (PR #45, merged 2026-12-08). Approved by the owner
2026-12-07 ("Mir gefallen die Pläne"); open decisions taken as recommended
(last step only, per-step deltas, no ADR). Tasks 1-5 implemented on
`fix/provider-usage-per-step`. For Task 6 (integration check against the real
`vibe-acp`) no record of such a run exists in this plan or in `docs/research/`
(checked 2026-12-26).

## Problem

Provider-mode Pi sessions on `mistral-bridge/*` models auto-compact every 2–5
tool calls and stop making progress (owner: "the session is not usable any
more"). This hits hardest when the Claude allowance is used up and work has
to continue on Mistral models.

Root cause (evidence: `docs/research/2026-12-07-provider-compaction-loop-and-read-rejections.md`,
finding A): the bridge reports Vibe's **cumulative per-ACP-session** token
counters as the usage of each Pi assistant message.

- `mapUsageUpdate` (`src/acp-client.ts`) maps `usage_update._meta`
  `promptTokens` / `completionTokens` / `cachedTokens` / `totalTokens`
  1:1 onto Pi's `Usage`; `src/provider.ts` (`case 'usage'` in the event
  handler, and `finishTurn` with the `session/prompt` response `usage`)
  writes it to the message.
- One Vibe prompt stays open across many Pi turns (ADR-0002), so the
  counters add one full context per tool call: reported input 198k → 243k →
  287k → 334k while Vibe's `usage_update.used` stays at 38–53k of 400k.
- Pi takes the message usage as the context size, compacts, the history
  diverges, the bridge rebuilds (`src/session-map.ts` `decideFlow`), the
  counters restart from 0 and climb again. Main session: 186 compactions
  over 707 bridge messages vs 6 over 1 148 `claude-bridge` messages.
- Secondary defect: `promptTokens` includes `cachedTokens`, but Pi's `input`
  means non-cached input (as `pi-claude-bridge` maps it), so `input +
  cacheRead` double-counts cached tokens.

## Solution

Report the usage of the **last model call** (one Vibe step), derived from
consecutive cumulative snapshots, the way `pi-claude-bridge` reports one
API message's usage:

1. Per ACP session, the bridge keeps the last cumulative snapshot
   `{prompt, completion, cached, total}` (baseline 0 at `session/new`).
2. On a `usage_update` whose counters increased, the step usage is the
   difference to the snapshot; the snapshot is then advanced. Unchanged
   (repeated) updates do not change the step usage. A decrease (counter
   reset) resets the baseline and uses the new values as they are.
3. Mapping onto Pi's `Usage`: `input = Δprompt − Δcached`,
   `cacheRead = Δcached`, `output = Δcompletion`, `cacheWrite = 0`,
   `totalTokens = Δprompt + Δcompletion`; cost stays 0 (ADR-0003).
4. The cumulative `session/prompt` response `usage` no longer overwrites the
   message usage; the last step usage stays in place.
5. Plausibility guard: if a step's `totalTokens` exceeds the reported
   `usage_update.size`, write one content-free `warning` record
   (ADR-0013; new fixed `ErrorCategory` `usage-implausible` in
   `src/error-log.ts` — no existing category fits) — this catches a future
   Vibe change in counter semantics.
6. The cumulative counters stay available in the debug log for Vibe-side
   accounting.

Expected effect: Pi sees ~40–55k for the sessions in the research note and
compacts only when the real context approaches the window.

## Open decisions

1. **Hidden steps inside one Pi message.** A Pi message can span several
   Vibe steps (e.g. a rejected `read_file` retry before the `pi__` call).
   Recommendation: report only the last step (context-correct, which is what
   Pi's compaction needs); the hidden steps stay visible in the debug log.
   Alternative: sum `output` over the message's steps (accounting-correct
   output, context still from the last step).
2. **Prefer `usage_update.used` instead?** `used` is Vibe's own context
   occupancy and would be simpler, but it is one number (no
   input/output/cache split). Recommendation: per-step deltas as above, `used`
   only for the plausibility guard.
3. **ADR or not.** ADR-0002/0003 only say "usage from Vibe's usage
   updates, cost 0"; this plan makes the per-call semantics explicit
   without changing a decision. Recommendation: no new ADR, document the
   semantics in `src/vibe-protocol.ts` (`USAGE_UPDATE_META`) and the design
   doc. If the owner prefers a record, a short ADR-0022.

## Verified against

- Code: `f5fd86f` (`src/acp-client.ts` `mapUsageUpdate` /
  `mapWireUsage`, `src/provider.ts` usage handling, `src/session-map.ts`
  `decideFlow`).
- `vibe-acp` 3.1.4 (`vibe-acp --version`, 2026-12-07); counter semantics
  from the bridge debug logs of 2026-12-06/07 (research note).
- `pi-claude-bridge` 0.13.2 `src/usage.ts` (comparison only).
- Not checked: Pi's exact compaction threshold for a `router/dynamic`
  session (observed trigger at `tokensBefore` 235k–341k).

## Tasks

Execution per AGENTS.md §13/§17: implementer = builtin `worker` on
`router/dynamic`, reviews = builtin `reviewer`; worktree
`.worktrees/fix-provider-usage-per-step`, branch `fix/provider-usage-per-step`.

### Task 1 — red tests for per-step usage (`test/acp-client.test.ts`, `test/provider.test.ts`) — done

- Fake ACP agent emits the observed sequence (synthetic numbers shaped like
  the research table): cumulative `_meta` counters growing by one context per
  step, `used` growing slowly, repeated identical updates, then a cumulative
  prompt response.
- Assert: each Pi assistant message's `usage.input + usage.cacheRead`
  equals the step's prompt delta, `cacheRead` equals the cached delta,
  `totalTokens` stays near `used`, the prompt response does not overwrite it,
  and a new ACP session starts from a fresh baseline.
- **Must be observed RED** against `f5fd86f` (today `input` equals the
  cumulative `promptTokens`); the report quotes the failing assertion.

### Task 2 — implement steps 1–4 of the solution — done

- `src/acp-client.ts`: per-session snapshot and delta mapping (the session
  object already owns `usage_update` handling and `lastUsage`).
- `src/provider.ts`: stop overwriting the message usage with the cumulative
  prompt-response usage.
- `src/vibe-protocol.ts`: document that the `_meta` counters are cumulative
  per ACP session and that `promptTokens` includes `cachedTokens`.
- Task 1 green; no other test changes except where a test pinned the
  cumulative mapping (each such change is named in the report).

### Task 3 — plausibility guard (solution step 5) — done

- Red test first (step total > `size` → exactly one warning record, constant
  text, no numbers from the payload beyond what ADR-0013 allows), then
  implementation.

### Task 4 — docs — done

- Design doc (`docs/plans/2026-11-24-pi-mistral-bridge-design.md`) usage
  paragraph, CHANGELOG `Unreleased → Fixed` entry.

### Task 5 — gates and review — done

- `npx tsc --noEmit`, `npm run lint`, `npm run format:check`,
  `npx vitest run`, `npm run test:coverage` (thresholds unchanged),
  `npm run build`.
- `requesting-code-review` with the builtin `reviewer` (§1 template), then
  PR (§8).

### Task 6 — integration check (only with the owner's explicit approval) — waiting for approval

- `MISTRAL_BRIDGE_IT=1`, one provider session on one model the owner names,
  budget **max 3 prompts**: a task that makes ≥ 6 `pi__` tool calls in one
  turn. Pass: every assistant message's reported context stays within ±15 %
  of the last `usage_update.used`, and no compaction is triggered.
