# 0033 — The rebuild cap follows the model's window

## Status

Accepted (2026-12-26).

## Context

A rebuild (ADR-0003) sends Pi's history to a new ACP session as one prompt.
`src/transcript.ts` cuts it twice, the same way for every model: each tool
result to 2,000 characters and the whole transcript to 200,000 characters,
from the head. Information is lost, the compaction summary at the head first.
Vibe then reports only what it holds as the context reading, which the bridge
passes on as `usage.totalTokens` (ADR-0026), so Pi never reaches its compaction
threshold. Measured in
`docs/research/2026-12-26-truncated-rebuild-context-reading.md`.

## Decision Drivers

- Nothing is cut while the history fits the model, up to a 400,000-token window.
- Pi's compaction must trigger on the size of Pi's own context.
- No model named in the source (AGENTS.md §9).

## Options Considered

1. **Cap derived from the model's window** — keeps the history whole and the
   reading a measurement; a rebuild costs more tokens.
2. **Keep the caps, only correct the reading** — Pi compacts, but the history
   is still lost.
3. **No cap at all** — a history larger than the window would fail, or Vibe
   would compact it without the bridge knowing.

## Decision

**Cap.** The transcript of a rebuild may hold
`max(window * 0.9 - 25,000, window * 0.25) * 3.5` characters. `window` is the
`contextWindow` of the model the turn runs on, normally the value Vibe reports
in `usage_update.size` (ADR-0005), limited by the window Pi's builtin registry
lists for the same API id when it knows the id, and never more than 400,000
tokens, the largest size Vibe has been observed to report. A `contextWindow` that is not a
positive finite number counts as 128,000. The models Pi sees keep their value. The 10%
is margin, 25,000 tokens cover system prompt and tools, and 3.5 is the lowest
measured ratio of characters per token.

**Order.** Only a transcript over the cap is shortened:

1. tool results are cut to 2,000 characters, oldest first, until it fits;
2. if it still does not fit, the first message (after a compaction, the
   summary) stays and the oldest text after it is dropped, with a marker. If
   the first message, the marker and the whole newest message do not fit the
   cap together, the transcript is cut from the head.

**Reading.** If anything was cut, the bridge adds
`ceil((full length - sent length) / 4)` tokens (the ratio of Pi's
`estimateTokens`) to `totalTokens` of every non-zero usage of that ACP session.
`input`, `output`, `cacheRead` and cost stay as Vibe measured them. The next
rebuild recomputes the value.

This replaces "large tool outputs truncated with a marker" in ADR-0003 and
amends ADR-0026 after a shortened rebuild. Everything else in both stands.

## Consequences

- A history that fits the cap arrives whole, and the reading stays a pure
  measurement.
- A rebuild can cost about four times the tokens of today's. How often rebuilds
  happen matters more and is handled separately.
- The added tokens are an estimate (measured ratios 3.5 to 4.8), used only when
  something had to be cut.
- A model with an unknown window uses the fallback of 128,000 tokens.
- An id Pi's registry does not know keeps the reported value, up to 400,000,
  which can exceed the real window.
- Before Vibe's first size report the budget can exceed the threshold of a model
  whose threshold is 200,000 (calculated, not exercised: a registry window of
  262,144 gives about 738,000 characters).
- A registry window that is outdated and too small cuts history that would fit.
- Run against the real `vibe-acp`
  (`docs/research/2026-12-26-large-rebuild-real-run.md`): in one run on one
  model, a prompt over Vibe's threshold was accepted but compacted by Vibe. The
  reading was then far below what Pi holds, and the correction above does not
  cover it.
- Reported sizes differ per model (400,000 or 200,000).
- The latency of a large rebuild within budget is still unmeasured; the one run
  took about 5 minutes including compaction.
