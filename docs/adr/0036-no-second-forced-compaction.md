# 0036 — No second forced compaction right after a rebuild

## Status

Accepted (2026-12-26).

## Context

After a Vibe compaction the bridge reports a full context so that Pi compacts
(ADR-0035). If the history Pi keeps is still over Vibe's threshold, the rebuild
is compacted again, Pi is asked to compact again, and so on. Pi also checks
between two tool steps, so this can repeat without user input, and every cycle
costs a summariser call and a rebuild
(`docs/research/2026-12-26-vibe-compaction.md`).

## Decision Drivers

- No unattended loop that spends quota.
- A compaction that Pi can still help with must keep reaching Pi.

## Options Considered

1. **No raise for a compaction during the first prompt of the replacement
   session** — bounded, small; some legitimate growth in that prompt is not
   raised.
2. **No raise for the whole replacement session** — later growth would no longer
   reach Pi.
3. **Document only** — the cost of the loop stays.

## Decision

Option 1. A compaction does not raise the reading when both hold:

- the ACP session replaced, for the same Pi session, one in which Vibe had
  compacted, and
- the compaction arrives before the new session's first prompt has ended.

The bridge then records a warning (ADR-0013) that says Pi is not asked to
compact again. `vibeCompacted: true` still goes on the request diagnostic.
Every other compaction raises as ADR-0035 says, including a later one in the
same session.

This amends ADR-0035 in this point only.

## Consequences

- A forced compaction is followed by at most one Vibe-only compaction before the
  next user prompt can force Pi again.
- For that prompt Vibe works on its summary while Pi keeps its history.
- A history that grows past the threshold during a long first prompt is not
  raised there, although Pi could have compacted it.
