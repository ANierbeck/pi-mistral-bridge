# 0044 — Automatic permission answers use exact option IDs

## Status

Proposed (2027-01-01).

## Context

ADR-0006 requires every provider-mode permission request to be answered
immediately, with `allow_once` only for the bridge's own tools and ADR-0014
allowed reads, and `reject_once` otherwise. ADR-0014/0015/0016/0017 constrain
the read path and tool name; they do not permit a wider path grant.

The current implementation first looks for `allow_once` or `reject_once` by
optionId and then falls back to the option kind (`src/acp-client.ts` provider
permission handling and `src/ask-vibe.ts` `pickOption`).

The vibe-acp 3.2.10 source adds `allow_once_outside_workspace` with kind
`allow_once`. For an outside-workspace path it offers that option and
`reject_once`; a plain `allow_once` is absent. The new option maps to an
approval with `allowOutsideDefaultScope` enabled. Evidence and file/line
citations are in
`docs/research/2027-01-01-vibe-3-2-10-permission-surface.md`. A kind fallback
can therefore turn an automatic allow into an outside-workspace grant.

## Decision Drivers

- Automatic permission answers must fail closed and must never widen the
  requested path scope.
- A new Vibe option with an existing kind must not become selectable merely
  because its kind matches.
- Every request must still be answered; `cancelled` is preferable to selecting
  an unintended grant.
- An explicit AskVibe UI choice is user consent and is different from an
  automatic bridge decision.
- Compatibility with older Vibe versions matters, but not at the cost of scope
  widening.

## Options Considered

1. **Exact optionId for automatic answers** — no kind fallback; missing exact
   options produce `cancelled`. Strongest fail-closed behaviour; older or
   nonstandard option sets may be cancelled more often. Owner-approved design.
2. **Exclude only `allow_once_outside_workspace` from the kind fallback** —
   preserves more compatibility, but adds a special case and leaves the same
   risk for the next new option with kind `allow_once`.
3. **Keep the unrestricted kind fallback** — rejected: the 3.2.10 source shows
   a concrete outside-workspace selection path.

## Decision

1. Provider-mode automatic permission handling selects only the exact
   optionIds `allow_once` and `reject_once`. It never falls back to kind.
   If the wanted exact option is absent, it answers `cancelled`. Existing
   anomaly logging and immediate-answer behaviour remain unchanged.
2. AskVibe uses exact optionIds for automatically derived `allow_once` and
   `reject_once` answers: headless auto-approve/reject, session-grant
   answers, persisting-option downgrade and abort rejection. An explicit option
   picked in the AskVibe UI is returned as picked; this ADR does not remove a
   user's deliberate choice.
3. The 3.2.10 optionId is recorded in `src/vibe-protocol.ts` for protocol
   documentation and tests. It is never selected by an automatic bridge path.
4. Request-carried `read_file` decisions remain governed by ADR-0014 and its
   amendments. The 3.2.10 request locations are verified by tests; this ADR
   does not widen the allowlist or admit another tool name.

## Consequences

- Automatic answers become stricter and independent of option ordering and
  kind reuse. A missing exact option now cancels instead of selecting a
  same-kind alternative.
- Older Vibe versions or custom ACP agents with nonstandard optionIds may see
  more `cancelled` outcomes. This is accepted fail-closed behaviour and must
  be covered by tests.
- Explicit AskVibe UI behaviour stays compatible, while headless and
  session-grant automation cannot accidentally choose an outside-workspace
  grant.
- The final release still needs the owner-approved black-box run on the final
  HEAD or an explicit recorded waiver; source inspection and unit tests are not
  a substitute.
