# 0035 — Vibe's compaction: size rebuilds by its threshold and make Pi compact

## Status

Proposed (2026-12-26).

## Context

Vibe replaces its own history with a summary when a prompt exceeds its
compaction threshold. Pi keeps the full history, sees a small context reading
and does not compact, so the two histories drift apart without anyone noticing
(ADR-0033 Consequences,
`docs/research/2026-12-26-large-rebuild-real-run.md`). Vibe reports the
threshold for each session in `usage_update.size`, before the `session/new`
response, where the bridge currently drops it
(`docs/research/2026-12-26-vibe-compaction.md`).

## Decision Drivers

- Pi owns the history (ADR-0002, ADR-0003); a silent summary on Vibe's side
  breaks that.
- ACP only (AGENTS.md §14, §16); no model named in the source (§9).
- Works without a UI and respects Pi's compaction settings.

## Options Considered

1. **Report the full window as the context reading** — Pi compacts through its
   normal path; the reported value is not a measurement for that session.
2. **Call `ctx.compact()` after the turn** — readings stay measured, but the
   bridge has to schedule it and it overrides a disabled auto-compaction.
3. **Warn only** — the histories stay apart.

## Decision

Option 1, together with prevention.

**Prevention.** The bridge keeps the `usage_update.size` that arrives before
the `session/new` response and computes the rebuild budget afterwards. When the
session reported a size, `window` in ADR-0033's formula is that size, limited
by Pi's registry window when it knows the id and by 400,000; the model's
published window is not used. Without a size, ADR-0033 applies unchanged.

**Catching.** When an ACP session reports a `tool_call` with
`_meta.checkpoint_kind: "compaction"`, then every non-zero usage of that
session from then on carries
`totalTokens = max(totalTokens, model window, reported size)`, until the
session is rebuilt. The bridge records a warning (ADR-0013) and adds
`vibeCompacted: true` to the request diagnostic (ADR-0034); `contextReading`
there stays Vibe's measured value.

This amends ADR-0026 and ADR-0033 in these points only.

## Consequences

- Pi compacts after Vibe did, and the next rebuild brings both back to one
  history. The turn that ran on Vibe's summary is not repeated.
- Pi's footer shows a full context for that stretch.
- With Pi's auto-compaction disabled nothing compacts; the warning remains.
- If a history is still too large after Pi compacted, Vibe compacts again and
  Pi compacts again, once per response.
