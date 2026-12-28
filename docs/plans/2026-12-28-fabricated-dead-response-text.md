# Fabricated text of a dead response stays in the session

- **Status:** done (2026-12-28): ADR-0041 accepted, implemented and merged (PR #137); checked against the real `vibe-acp` in [the 0.6.1 run](../research/2026-12-28-release-0-6-1-integration-run.md).
- **Problem:** When a response is detected as dead, the bridge recovers, but
  the dead text stays in the delivered assistant message. On 2026-12-28 that
  text was 15 fabricated `[bridge record]` blocks with invented tool results.
  The invented values later reached another model and Pi's compaction
  ([measurements](../research/2026-12-28-fabricated-bridge-records.md)).
  Readers of the session can take them for real work.
- **Solution (recommended):** Deliver a short bridge notice in place of the
  dead text blocks, so that Pi stores the notice and not the fabrication.
- **Open decisions:** none.
- **Verified against:** `b6a67b9`; Pi 1.12.0; `vibe-acp` 3.2.3.

## Scope

In scope: what happens to the text of a response the detector has matched.

Not in scope (each would get its own plan): why a model imitates records,
detector coverage of further shapes, records written next to a real tool call.

## Options

| | Option | Gain | Cost and risk |
| --- | --- | --- | --- |
| A | Replace the dead text in the delivered message with a notice (recommended) | Pi history, compaction and other models never see the fabrication | Needs ADR-0041. It is not verified that Pi keeps the final message over the streamed text. The user still sees the text while it streams. |
| B | Also detect records next to a real tool call | Closes the unmarked case | A model that quotes a record while calling a tool would be flagged. Not observed yet. |
| C | Replay less imitable history in a rebuild | Acts on the likely trigger | Trigger only correlated; the comparison run was inconclusive; the model loses history. |
| D | No code: do not use the affected model for long controller or worker sessions, and check every report against the repository | Effective today | Relies on discipline; other users of the bridge are not helped. |

## Decisions

Owner, 2026-12-28:

1. D now, then A.
2. Subagents may be pinned to `claude-bridge/claude-sonnet-5-6` until the fix
   lands (the explicit request `AGENTS.md` §13 asks for).

3. ADR-0041 is accepted: every text block of a matched response is replaced.
4. 0.6.1 carries this change; the integration run happens after it lands.

## First steps of A

1. Spike with no network: does Pi's public API keep a changed final
   `AssistantMessage` over the streamed deltas? Record the result in
   `docs/research/`. If it does not, stop and return to this plan.
2. ADR-0041 (Proposed): the notice text, which blocks it replaces, and how it
   relates to ADR-0039 and ADR-0040. Owner accepts.
3. Red-first tests in `test/provider.test.ts` against the fake ACP agent:
   the delivered message of a recovered and of a failed dead turn holds the
   notice and no dead text.
4. Implement, run the gates, review, open a PR.

Steps 1 and 2 are done ([spike](../research/2026-12-28-final-message-override.md),
[ADR-0041](../adr/0041-dead-response-text-is-replaced-by-a-notice.md)).

## Tasks

- [x] Red tests in `test/provider.test.ts`: first response matched and
      recovered; corrective response matched again; abort after detection;
      several text blocks (notice, then empty); thinking unchanged; corrective
      response with no tool call and no match keeps its text; failure text stays.
- [x] Implement where the dead blocks are recorded (`src/provider.ts`),
      replacing in place.
- [x] `CHANGELOG.md` and the README text on dead turns.
- [x] Gates, mutation check of the new tests, review, PR.
