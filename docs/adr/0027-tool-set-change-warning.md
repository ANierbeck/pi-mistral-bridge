# 0027 — A mid-session change of the Pi tool set is recorded as a warning

## Status

Accepted (2026-12-22, owner decision; proposed 2026-12-07). Cites ADR-0013
(error records), ADR-0018 (no-tools anomaly) and ADR-0023 (tool-set digest).
Responds to issue #40.

## Context

Vibe fixes the tool list it advertises when an ACP session opens. If Pi's tool
list changes later (issue #40: an observational-memory extension reduced it to
`["record_observations"]`), the bridge's registry follows while Vibe keeps calling
the old names, and every call fails with `Unknown tool`.

Since ADR-0023 `decideFlow` compares a digest of the Pi tool set and rebuilds the
ACP session when it changed, so the advertised and served tools agree again (tests
in `test/provider.test.ts`, "tool-list collapse mid-session"). What remained is
visibility: the rebuild and its cause appear only in the debug log, and
`errors-<pid>.jsonl` stays silent. ADR-0018 already covers the *empty* list.

## Decision

- A turn with a **non-empty** Pi tool list whose digest differs from the one the
  ACP session was opened with records one `provider-tool-set-changed` warning
  (ADR-0013 sink: file only, no UI notification).
- The message is fixed text and content-free: no tool names, no counts.
- The empty-list case keeps its own `provider-no-tools` warning (ADR-0018); the two
  never fire for the same turn.
- The recovery itself is unchanged (rebuild, ADR-0023). Re-announcing tools to a
  live ACP session is not offered by the protocol the bridge uses.

## Consequences

- A tool-list swap by an extension is traceable after the fact, without `debug`.
- A session that legitimately changes its tools often (e.g. a plugin toggling a
  tool per turn) writes one warning and one rebuild per change. Rebuilds cost a
  full prompt; that cost was already incurred since ADR-0023 and is now visible.
- The category is a new member of the closed union in `src/error-log.ts`.
