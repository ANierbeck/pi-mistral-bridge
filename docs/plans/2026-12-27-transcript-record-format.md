# Plan: replayed tool calls must not invite imitation

**Status:** in progress (approved 2026-12-27; tasks 1–5 done the same day; the
comparison was inconclusive, acceptance of ADR-0040 is open).

**Problem:** After a rebuild, models write the replayed
`--- past tool call ---` sections back as text instead of calling tools.

**Solution:** [ADR-0040](../adr/0040-past-tool-calls-are-bridge-records.md):
replay each call and its output as one `[bridge record]` in the bridge's voice.
Measurement: [dead-turn shapes](../research/2026-12-27-dead-turn-shapes.md).

**Open decisions:** acceptance of ADR-0040. The
[comparison run](../research/2026-12-27-transcript-format-comparison.md) did
not reproduce imitation in either format.

**Verified against:** `1eb55d1`, pi 1.12.0, vibe-acp 3.2.3.

## Tasks

1. **Rendering** (`src/transcript.ts`; `test/transcript.test.ts`), red first:
   records as in ADR-0040; missing and orphan results; several calls in one
   message; result truncation and head truncation still hold the budget;
   forged `[bridge record]` lines are quoted; recorded dead blocks stay left
   out.
2. **Detector and preamble**, red first: a `[bridge record]` line is detected,
   the old shapes still are; `HISTORY_PREAMBLE` describes the record.
3. **Docs:** `CHANGELOG.md`, module comments, README if it names the format.
4. **Gates:** typecheck, lint, format, coverage (thresholds unchanged), build.
5. **Comparison run** (`spikes/`, owner budget: at most 20 prompts,
   `mistral-large-4-0`): 10 prompts per format, one new ACP session each, same
   synthetic history and request, no corrective prompt. Count per prompt: real
   tool call, imitation shape, plain text. A hard prompt ledger stops at 20.
   Results go to `docs/research/`, without prompt or response text.
