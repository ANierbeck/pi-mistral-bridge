# 0033 — The context reading includes history omitted by the rebuild cap

## Status

Proposed (2026-12-26).

## Context

ADR-0026 reports Vibe's context reading as `usage.totalTokens`; Pi compacts on
that value. A rebuild sends at most 200,000 characters of history
(`src/transcript.ts`), so after it Vibe holds less than Pi and the reading is too
low. Pi then never reaches its threshold. Measured in
`docs/research/2026-12-26-truncated-rebuild-context-reading.md`.

## Decision Drivers

- Pi's compaction must trigger on the size of Pi's own context.
- No new dependency and no extra Mistral request.

## Options Considered

1. **Add an estimate of the omitted history to the reading** — small change;
   the omitted part is an estimate.
2. **Report only an estimate of the whole context** — discards Vibe's
   measurement of the part it holds.
3. **Truncate better (middle cut)** — keeps the summary, leaves the reading wrong.

## Decision

At every rebuild the bridge computes the omitted tokens for the new ACP session:
`ceil((uncapped transcript length - sent transcript length) / 4)`, the
characters-per-token ratio Pi's own `estimateTokens` uses. Both renderings use
`renderTranscript`; the uncapped one sets both limits to infinity.

While that ACP session lives, the bridge adds the value to `totalTokens` of
every non-zero usage it reports. `input`, `output`, `cacheRead` and cost stay as
Vibe measured them. A rebuild recomputes the value.

Everything else in ADR-0026 stands.

## Consequences

- Pi compacts before a history outgrows the models; the footer shows the size
  of Pi's context, not of Vibe's.
- The added part is an estimate. Measured ratios were 3.5 to 4.8 characters per
  token, so it is off by up to about 20%, on the omitted part only.
- Without truncation the value is 0 and the reading stays a pure measurement.
- The cap itself is unchanged: history is still omitted from Vibe's view.
