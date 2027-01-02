# 0047 — Missing exact permission option leaves an operator-visible anomaly

## Status

Proposed (2027-01-02).

## Context

ADR-0044 (Accepted 2027-01-01) requires automatic permission answers to match
exact optionIds, never the option kind; when the wanted exact optionId is not
offered, the answer is `cancelled`. ADR-0044's decision point 1 states that
existing anomaly logging remains unchanged, so the `cancelled` answer for an
otherwise allowed request was silent: no error record and no UI notification
explained why an allowed call was not selected.

Sourcery PR #152 finding 3 identified the gap: in provider mode an otherwise
allowed permission request whose options omit the wanted exact optionId was
answered `cancelled` without any operator-visible record. The always-on error
log (ADR-0013) and the rate-limited UI notification stayed silent. ADR-0044 is
Accepted and immutable (AGENTS.md §12), so this behaviour change is recorded in
a new ADR that cites ADR-0044 rather than amending it.

## Decision Drivers

- The fail-closed `cancelled` outcome must not change: a missing exact option
  still means the request is not selected.
- An operator must be able to discover why an allowed call was not selected,
  through the existing always-on error record and rate-limited UI notification
  (ADR-0013).
- The anomaly record must stay content-free (ADR-0013): constant text only, no
  tool names, request ids, option ids, paths, arguments, results or payloads.
- A rejected request already leaves exactly one rejection anomaly and must not
  be logged twice.
- ADR-0044 is Accepted and immutable; this decision needs its own ADR.

## Options Considered

1. **Emit one sanitised error anomaly on the missing-option cancel** — keeps
   the fail-closed outcome, makes the silence operator-visible through the
   existing sink; recommended.
2. **Amend ADR-0044 in place** — impossible: ADR-0044 is Accepted and
   immutable (AGENTS.md §12).
3. **Leave the cancel silent (ADR-0044 status quo)** — the operator cannot
   distinguish a fail-closed cancel from a silent drop.

## Decision

In `providerPermissionRequest` (`src/acp-client.ts`), when the wanted exact
optionId is not offered and the request was otherwise allowed, emit exactly one
sanitised error anomaly with category `permission-anomaly` and constant text
through the existing `onAnomaly` sink before returning the unchanged
`cancelled` outcome. A rejected request keeps its single rejection anomaly
and is not logged again. A normally selectable exact option emits no anomaly.
This cites ADR-0044 and changes future behaviour only; ADR-0044's text is
unchanged.

## Consequences

- An otherwise allowed request whose options omit the wanted exact optionId is
  answered `cancelled` and leaves exactly one sanitised error
  `permission-anomaly` record with constant text; the existing error sink
  rate-limits the UI notification.
- A rejected request keeps its single rejection anomaly and is not logged
  twice.
- A normally selectable exact option emits no anomaly.
- The anomaly message is constant text (ADR-0013): it carries no tool names,
  request ids, option ids, paths, arguments, results or payloads.
- No live vibe-acp integration run is claimed; unit tests run against the
  in-process fake ACP agent only. The final black-box run remains a separate
  owner-approved step.
