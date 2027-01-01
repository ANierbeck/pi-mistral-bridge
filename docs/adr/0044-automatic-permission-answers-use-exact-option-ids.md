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
6. A provider-mode read is decided on three inputs, because they can differ:
   - The recorded location (the `tool_call` update) must pass the ADR-0014
     check, as before. When the request itself carries locations, those must
     pass the same check too (all absolute, all under an allowed prefix, none
     denied; kind and tool name as recorded). Otherwise the answer is
     `reject_once` with the anomaly record.
   - `allow_once_outside_workspace` is selected only when the request carries
     locations and both checks pass. A request without locations that offers no
     `allow_once` is answered `cancelled`.
   - Amendment 2027-01-01: every `rawInput` that carries the call — the
     recorded tool call and the request itself — must show a `filePath` string
     Python would open exactly as spelled: no leading or trailing Python
     `str.strip()` whitespace, and no `pathlib` home expansion (a path with
     no root or drive whose first segment, after dropping empty and `.`
     segments, starts with `~`; `/` and `\\` both count as separators).
     When no rawInput carries a `filePath` string, the read fails closed.
     Absolute paths with a `~` segment further inside and `a/../~/x` are not
     expanded and stay allowed as far as this check goes.

   Why: Vibe builds every reported location from the raw model argument
   (`Path(raw).resolve()` — `~` unexpanded, whitespace kept, relative paths
   joined to the session cwd), while its permission resolver strips Python
   whitespace and home-expands before opening the file. On local sessions the
   request locations are built from the same raw argument too — the local
   runtime never populates `resolved_path` — so they do not close the gap;
   only the raw argument check does. A filter on the `~` character would not
   help, since `~/..` normalizes the `~` away, and a JavaScript `trim()`
   filter would use the wrong whitespace set (Python also strips U+001C-U+001F
   and U+0085; JS also strips U+FEFF, which Python keeps). Evidence:
   `docs/research/2027-01-01-vibe-3-2-10-permission-surface.md` (addendum).

   - Amendment 2027-01-01 (carrier equality and filePath allowlist, hardened
     2027-01-01 after the PR #152 review, Sourcery 5117155379): every present
     `rawInput` `filePath` is itself the path Vibe opens. An ABSOLUTE filePath
     must pass the same `isAllowedProviderRead` allowlist check as the
     reported locations, with or without request locations. A RELATIVE
     filePath is opened relative to the session cwd: when the request carries
     no locations nothing reported covers it, so it is resolved with
     `posix.resolve(<session cwd>, filePath)` and must pass the same check
     (without a session cwd it fails closed); with request locations present
     the location checks cover it and it is not matched against them.
     Carrier equality: when BOTH the recorded tool_call `rawInput` and the
     request `rawInput` are present and both carry a `filePath` string, the
     two strings must be exactly identical — every reported location derives
     from one of the two raw arguments, so the location allowlist cannot
     catch a divergent pair; only comparing the raw arguments does. A
     divergent pair, an outside absolute filePath or an escaping relative
     filePath fails closed: `reject_once` when offered, plus the sanitised
     anomaly record. With only one rawInput present, that one decides; a
     present rawInput without a `filePath` string is rejected. Residual: a
     relative filePath with request locations is not matched against those
     locations (location-trust model, unchanged).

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
- A `~`-spelled or whitespace-padded read is rejected because its raw argument
  fails the amended point 6 check, with or without request locations; this
  covers `vibe-acp` 3.2.3 (no request locations) and 3.2.10 local sessions
  (request locations built from the same raw argument).
- A read whose rawInputs carry no `filePath` string is rejected (fail closed).
  A read-kind `read_file` effect always carries one, so this only bites calls
  that cannot be verified — including effect kinds Vibe maps to `read` without
  a file path, such as a skill invocation, which provider mode gates off anyway.
- A read whose recorded and request rawInputs carry divergent `filePath`
  strings is rejected even when every reported location is allowlisted: the
  locations derive from the raw arguments, so they cannot prove the two
  carriers describe the same file.
- A read whose present rawInput `filePath` fails the allowlist is rejected
  even when every reported location is allowlisted: an absolute filePath is
  checked as spelled, a relative one (when the request carries no locations)
  resolved against the session cwd.
- The raw `filePath` check is lexical (no symlink resolution), so it
  over-rejects reads through symlinks: with the allowlist
  `/private/tmp/allow`, the argument `/tmp/allow/x` on macOS is rejected although
  it names a file under that prefix. It fails closed.
- Scope note: the provider-read auto-allow is verified on POSIX hosts only.
  The allowlist check uses `node:path.posix`, so Windows drive-letter
  locations are never auto-allowed (they are not absolute under
  `path.posix`) and fail closed. The MSYS/Windows path folding is not
  modelled, but it cannot lead to an auto-allow because no native Windows
  location passes the POSIX absolute check; evidence: the VERIFICATION rows
  for the backslash drive path `C:\Users\x` and the UNC path
  `\\server\share\x` in `test/acp-client.test.ts`
  (`isAllowedProviderRead`). (The forward-slash drive-letter variant is
  omitted: the repo secret scan forbids that literal in added lines.)
  The folding residual
  risk documented in
  `docs/research/2027-01-01-vibe-3-2-10-permission-surface.md` is otherwise
  unchanged. No live Windows or vibe-acp integration testing is claimed.
- A vibe-acp version that does not report the read argument as
  `rawInput.filePath` sees its allowlisted reads rejected instead of allowed;
  accepted fail-closed behaviour.
- The final release still needs the owner-approved black-box run on the final
  HEAD or an explicit recorded waiver; source inspection and unit tests are not
  a substitute.
