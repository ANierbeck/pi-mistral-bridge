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
- ADR-0014 exists to allow allowlisted reads outside the workspace. In the
  3.2.10 sources such a read is offered only the outside-workspace grant, so a
  strict rule would make that allowlist useless.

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
   optionIds `allow_once` and `reject_once`, with the one exception below. It
   never falls back to kind. If the wanted exact option is absent, it answers
   `cancelled`. Existing anomaly logging and immediate-answer behaviour remain
   unchanged.
   Exception: when the call is not a bridge MCP tool and the ADR-0014 read
   allowlist admits it, and `allow_once` is not offered, the exact optionId
   `allow_once_outside_workspace` is selected, but only as limited by point 6.
2. AskVibe uses exact optionIds for automatically derived `allow_once` and
   `reject_once` answers: headless auto-approve/reject, session-grant
   answers, persisting-option downgrade and abort rejection. An explicit option
   picked in the AskVibe UI is returned as picked; this ADR does not remove a
   user's deliberate choice.
   A session grant applies only to a request that offers `allow_once`;
   otherwise the dialog is shown and the user decides. Headless,
   `askVibe.autoApprove` answers `allow_once` when it is offered; every other
   headless request is answered `reject_once`, or `cancelled` when that is not
   offered.
3. The 3.2.10 optionId is recorded in `src/vibe-protocol.ts`. No automatic
   path selects it apart from the exception in point 1.
4. Request-carried `read_file` decisions remain governed by ADR-0014 and its
   amendments. The 3.2.10 request locations are verified by tests; this ADR
   does not widen the allowlist or admit another tool name.
5. No minimum Vibe version is required: 3.2.3 offers `allow_once`, which is
   selected as before.
6. A provider-mode read is decided on two paths, because they can differ:
   - The recorded location (the `tool_call` update) must pass the ADR-0014
     check, as before. When the request itself carries locations, those must
     pass the same check too (all absolute, all under an allowed prefix, none
     denied; kind and tool name as recorded). Otherwise the answer is
     `reject_once` with the anomaly record.
   - `allow_once_outside_workspace` is selected only when the request carries
     locations and both checks pass. A request without locations that offers no
     `allow_once` is answered `cancelled`.

   Why: Vibe 3.2.10 builds the recorded location from the raw model argument
   without expanding `~` and joins it to the session cwd, while the harness
   expands `~` and reads the expanded file once approved. The permission
   request carries the resolved path. A filter on the `~` character would not
   help, since `~/..` normalizes the `~` away. Evidence:
   `docs/research/2027-01-01-vibe-3-2-10-permission-surface.md`.

## Consequences

- Automatic answers become stricter and independent of option ordering and
  kind reuse. A missing exact option is never replaced by a same-kind
  alternative.
- Older Vibe versions or custom ACP agents with nonstandard optionIds may see
  more `cancelled` outcomes. This is accepted fail-closed behaviour and must
  be covered by tests.
- Explicit AskVibe UI behaviour stays compatible, while headless and
  session-grant automation cannot accidentally choose the separate
  outside-workspace option. That is not a guarantee about plain `allow_once`,
  which Vibe also offers for calls that need a permission outside the
  workspace, for example a shell command. A request without `allow_once` for a tool with a session grant shows
  the dialog again.
- Provider mode can take an outside-workspace grant for one call, limited to
  reads whose recorded and request-carried locations are both admitted by the
  owner's `providerAllowedReadPaths`.
- A `~`-spelled read of an allowed file outside the workspace is still
  rejected, because its recorded location fails the check.
- A request without locations (`vibe-acp` 3.2.3) that offers `allow_once` is
  still decided on the recorded location alone; point 6 adds no protection
  there.
- The final release still needs the owner-approved black-box run on the final
  HEAD or an explicit recorded waiver; source inspection and unit tests are not
  a substitute.
