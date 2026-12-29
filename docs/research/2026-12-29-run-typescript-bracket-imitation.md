# A bracketed run_typescript header escaped the dead-turn detector

Measured 2026-12-29, main at `f35aa98`. Method: metadata-only scripts over one
owner Pi session and the bridge's error records, plus a local scratch probe that
ran the current detector against the stored assistant content. No prompt,
thinking text, tool argument or tool result is copied here. Test fixtures are
synthetic.

## Incident

At 13:25:42 UTC, `mistral-large-4-0` produced an assistant message with
`stopReason: stop` and no real `toolCall` block. Its text contained a
line-initial `[run_typescript]` header, code-shaped text and a closing
`[/run_typescript]` line. The current `findImitatedToolCallText` returned
`false`; the message had no `mistral-bridge.dead-turn` diagnostic and no
`errorMessage`. No corrective prompt ran and the answer was delivered as a
normal stop.

The request diagnostic records `flow: rebuild`, `rebuildReason: model-switch`,
`sentChars: 488288`, `omittedChars: 0`, billed input 133391, output 2796 and
cacheRead 3072 tokens, and `contextReading: 139259`. These are context facts,
not a proven cause of the model's output.

A scratch regular expression for an exact `[run_typescript]` line matched the
stored text once; the existing `--- run_typescript ---` expression matched
zero times. Synthetic controls gave the expected results: the dash header was
detected, the bracketed header was not, inline mentions and a header with
trailing prose were not detected, and any real tool call suppressed detection.

## Scope and non-causes

- The affected session has no bridge error record on 2026-12-29. This is
  consistent with a detector miss, not with a logged bridge exception.
- A `provider-tool-set-changed` warning at 13:24:06 UTC belongs to another Pi
  session of the same day, not to the affected one (when checked, that warning
  name occurred 26 times in the other session file and not at all in the
  affected one). It is not evidence for this incident.
- Two empty aborted assistant messages at 15:42:46 and 15:42:51 UTC during
  roughly 711k-character rebuilds are a separate observation. The abort origin
  is not recorded; they are not counted as the same incident.
- Earlier research found a correlation between replayed tool records and
  imitation on the affected model. It remains correlational and does not justify
  a model exclusion.

## Code path

At `f35aa98`, `src/transcript.ts` defined the run-typescript header pattern
only for a line exactly `--- run_typescript ---`. `findImitatedToolCallText`
returned false when a real tool call existed and otherwise tested the four
imitation patterns. `src/provider.ts` calls it on the fresh content blocks; a
match replaces the dead text, records the dead blocks and enters the
one-corrective-prompt flow.
Because this shape did not match, none of that ran.

ADR-0039 added the dash header and explicitly notes that chasing every spelling
does not converge. This incident supports one narrow additional shape, not
generic detection of code-like explanations.

## Limits

One incident in one session. The reason the model emitted the pseudo tool call
is not established. No real `vibe-acp` integration run was made; the previous
owner-approved allowance budget is consumed. Running Pi sessions must be
restarted to load a newly built `dist/`. This research does not approve a
release.
