# Vibe 3.2.10 permission-surface research

Date: 2027-01-01. Scope: source inspection only; no real vibe-acp 3.2.10
session, no prompts and no Mistral allowance consumed.

## Artifact

- Wheel: the `mistral-vibe` 3.2.10 wheel (local artifact, not committed).
- SHA-256: `fed0907688b040904047c503f76bbfc149ae48c8d09b9761db8e17cbceb963bb`.
- Installed host version during this research: `vibe-acp 3.2.3` (uv tool
  `mistral-vibe v3.2.3`). Upgraded afterwards, on 2027-01-01, to
  `vibe-acp 3.2.10` (`agent-client-protocol` 1.1.0,
  `mistralai-vibe-harness` 0.1.55); the installed `vibe/acp/utils.py` lines
  25-100 are identical to the wheel's.
- Extracted sources: inspected locally from the wheel (not committed).

## Findings

1. **A new allow-once optionId reuses the allow-once kind.**
   `vibe/acp/utils.py:33-42` defines
   `ALLOW_ONCE_OUTSIDE_WORKSPACE = "allow_once_outside_workspace"` beside
   `ALLOW_ONCE = "allow_once"`. `utils.py:85-98` builds the outside-path
   options as `allow_once_outside_workspace` with kind `allow_once` plus
   `reject_once`; plain `allow_once` is not in that list.
2. **The new option widens scope.** `utils.py:49-59` maps the new optionId to
   `ApprovalDecisionType.APPROVE`.
   `vibe/app_server/approvals/gate.py:1147-1152` defines the corresponding
   scope with `"allowOutsideDefaultScope": True`.
3. **Permission requests carry more call shape.**
   `vibe/acp/agent.py:1851-1866` states and implements that title, kind,
   locations and input are carried on every permission request; main-session
   content/status handling differs from subagent calls.
   `_meta.tool_name` is emitted by `vibe/acp/session_updates.py:917-927`
   (`_tool_meta`, which maps `file_system.read_file` to `read_file`), used by
   `permission_tool_call` (`session_updates.py:447-472`). Read locations carry
   a resolved path only when `resolved_path` is set; the local runtime never
   populates it, so on local sessions they are built from the raw argument
   without expanding `~` (see the addendum below).
4. **The current bridge has a kind fallback.**
   `src/acp-client.ts:1636-1640` and `src/ask-vibe.ts:241-247` first match
   optionId and then kind. With the 3.2.10 outside-path option list, an
   automatic allow can therefore select `allow_once_outside_workspace`.

5. **Outside-workspace reads are offered no plain `allow_once`.**
   `mistralai-vibe-harness` 0.1.55 (the 3.2.10 dependency),
   `runtime/tools/sandbox.py:74`, lists `file_system.read_file` among the file
   tools with an outside-default-scope path. ADR-0014's allowlist is about
   exactly such reads.

6. **The recorded read location can differ from the file that is read.**
   `vibe/acp/session_updates.py` `_resolved_path` takes `Path(value)` of the
   raw model argument, joins it to the session cwd and resolves it, without
   expanding `~`: `~/x` is recorded as `<cwd>/~/x`, and `~/../y/x` loses the
   `~` altogether. `mistralai-vibe-harness` 0.1.55,
   `sandbox_helpers/path_policy.py` `resolve_outside_default_scope_path`, does
   expand `~` and `~/` and reads `<home>/x` once approved. The permission
   request's `toolCall.locations` was assumed to carry the resolved path —
   the addendum below corrects this: on local sessions they are built from the
   same raw argument. So a recorded location under `<allowed>` does not prove
   that the file read is under `<allowed>`.

## Consequences for the bridge

- Automatic allow/reject selection must use exact optionIds and fail closed
  with `cancelled` when the exact option is absent (ADR-0044, Accepted 2027-01-01). The one
  exception is an ADR-0014 allowlisted read, which may take
  `allow_once_outside_workspace` (finding 5, controller decision 2027-01-01).
  In AskVibe mode a session grant without `allow_once` on offer shows the
  dialog, and a headless request that cannot be allowed is answered
  `reject_once` when that is offered (owner decision 2027-01-01).
- Request-carried locations must pass the allowlist in addition to the recorded
  ones, and the outside option needs them (finding 6, ADR-0044).
- Request-carried read calls must be tested against ADR-0014's existing
  allowlist: all reported locations absolute, allowed and not denied; missing,
  relative, outside or foreign-name calls fail closed.
- A green characterization of the existing request fallback is evidence that
  no production read-path change is needed; it is not a reason to invent one.
- These are source findings, not runtime verification. The final black-box run
  remains a separate owner-approved step.

## Addendum 2027-01-01 (second round): the raw argument decides

Source inspection only, plus running both versions' own pydantic models to
confirm serialization; no real vibe-acp session, no prompts, no allowance
consumed. 3.2.3 sources: the uv cache archive of `mistral-vibe` 3.2.3;
3.2.10 sources: the installed uv tool site-packages.

### Correction: request locations do not carry the resolved path locally

`vibe/acp/agent.py:1863` (3.2.10) passes `detail.resolved_path` into
`permission_tool_call`, and `vibe/acp/session_updates.py:475-517`
(`_call_effect_locations`) uses it only when set; otherwise read locations come
from `_read_call_location` (`session_updates.py:770-788`), which resolves the
RAW `file_path` against the session cwd without expanding `~`
(`_resolved_path`, `session_updates.py:814-822`; 3.2.3 equivalent
`session_updates.py:667-668`). No producer of `resolved_path` exists for the
local runtime: the harness builds the session API `ApprovalCallback` without
it (`mistralai_vibe_local_harness/vibe/_session_api_state.py:1124`), the field
is declared experimental
(`mistralai_vibe_local_harness/session_api/app_server/session/models/callbacks.py:154`),
and the native library contains no such string. So the 82b84c0 request-location
check does not close the `~` gap on 3.2.10 local sessions either; both
reported location sets derive from the same raw argument.

### (a) The rawInput wire key is `filePath`

- `ProtocolModel` uses `alias_generator=to_camel` with
  `serialize_by_alias=True` (`vibe/app_server/_model.py:11,14`, identical in
  3.2.3 and 3.2.10), and `effect_input_json` dumps `by_alias=True`
  (`vibe/app_server/_effect_models.py:443-447`). `FileReadEffectInput.file_path`
  (`_effect_models.py:108` in both) therefore serializes as `filePath`.
- Verified by running both versions' models on the uv tool's Python 3.12:
  `FileReadEffectInput(file_path='~/x', offset=None, limit=2000).model_dump(mode='json', by_alias=True)`
  returns `{'filePath': '~/x', 'offset': None, 'limit': 2000}` on 3.2.3 and on
  the installed 3.2.10.
- Consequence for the bridge, reported to the owner and NOT fixed in this
  round: `src/ask-vibe.ts:198` (`collectFilePath`) and `:184`
  (`permissionPreview`) read `rawInput['file_path']`, a key Vibe never sends
  on the ACP wire, so AskVibe's files-touched list and permission preview never
  see a read's path (the preview falls back to stringified JSON).

### (b) Transformations between the raw argument and the opened file

Inventory for a `read_file` call, 3.2.3 and 3.2.10:

1. **ACP projection: none.** `_ReadArguments.path` is a plain `str` (3.2.3
   `vibe/app_server/_unified_tool_projection.py:115`, 3.2.10 `:121`) and
   `FileReadEffectInput.file_path` is a plain `str`
   (`_effect_models.py:108` in both), so `rawInput.filePath` keeps the exact
   model string. The permission argument translator only renames keys (3.2.3
   `vibe/app_server/_unified_permissions.py:352`, 3.2.10 `:375`).
2. **Permission resolver: strips Python whitespace.** The tool argument model
   validates `file_path` through `ToolPath` (3.2.3
   `vibe/core/tools/utils.py:38`, 3.2.10 `:39`), whose validator calls
   `normalize_windows_path`, which starts with `raw = raw.strip()` (3.2.3
   `vibe/utils/paths.py:44-46`, 3.2.10 `:44-46`; input validator 3.2.10
   `:73-83`). `_resolve_path_for` then expands and resolves the STRIPPED
   value into `authorized_path` (3.2.3
   `vibe/app_server/_unified_permissions.py:1912-1935`, 3.2.10 `:2260-2286`,
   expanduser at 3.2.10 `:2280`), and an `ask` outcome carries it to the
   harness, which opens `Path(authorized).expanduser()` (3.2.3
   `mistralai_vibe_local_harness/vibe/_sandbox_helper.py:831-841`, 3.2.10
   `:1056-1065`). Every reported location keeps the unstripped raw spelling,
   so a padded path opens the stripped file.
3. **Home expansion.** `pathlib.PurePath.expanduser()` expands only when the
   path has no root or drive and its first parsed part starts with `~`,
   parsing dropping empty and `.` segments — verified against CPython 3.12:
   `~/x`, `./~/x`, `.//~/x`, `././~/x`, `~`, `~/../x` expand;
   `/~/x`, `//~/x`, `a/../~/x`, `../~/x`, `a/~/x` do not;
   `~user/x` raises RuntimeError for an unknown user. The resolver reaches it
   through `_make_absolute` (3.2.3 `vibe/core/tools/utils.py:56-57`, 3.2.10
   `:57-58`) and the helper through `resolve_path` (3.2.3
   `_sandbox_helper.py:152-165`, 3.2.10 `:167-180`). The harness-side
   `ReadFileArgs.path` itself is a plain `str` (3.2.3 and 3.2.10
   `mistralai_vibe_local_harness/vibe/_file_tools.py:47`).
4. **Windows only, NOT verified here:** `normalize_windows_path` also folds
   MSYS drive paths (`/c/Users` to `C:/Users`) and
   `normalize_windows_input_path` rejects unanchored Windows paths (3.2.10
   `vibe/utils/paths.py:44-83`). These change or refuse the string on Windows
   hosts. The MSYS drive form is now rejected on win32 by
   `isStableProviderReadPath` (see the fourth addendum below); the unanchored
   Windows path rejection is not modeled (residual risk, reported to the
   owner). Owner machine and CI are POSIX; no live Windows verification.

### The check the bridge now runs

`src/acp-client.ts` `isStableProviderReadPath` /
`isStableProviderReadRawInput` (ADR-0044, amended 2027-01-01; the win32 MSYS
drive-form rejection is Proposed ADR-0046, fourth addendum below): on every
non-bridge read auto-allow, with and without request locations, every rawInput
that carries the call (recorded tool call and request) must show a `filePath`
string that (1) Python `str.strip()` would not change — Python's whitespace
set, not JS `trim()`: Python also strips U+001C-U+001F and U+0085, while JS
also strips U+FEFF, which Python keeps — and (2) `pathlib` would not
home-expand (no root or drive, first segment after dropping empty and `.`
segments starts with `~`; `/` and `\` both treated as separators). No
`filePath` string anywhere fails closed. Absolute paths with a `~` segment
further inside, `a/../~/x`, interior spaces and non-ASCII names stay allowed.

## Addendum 2027-01-01 (third round): carrier equality, POSIX-only scope

Unit tests against the in-process fake ACP agent plus source inspection only;
no real vibe-acp session, no prompts, no allowance consumed, no live Windows
testing.

### Carrier equality and the filePath allowlist between the rawInput carriers

The recorded `tool_call` update and the permission request each carry their
own `rawInput`. On the local runtime both are projected from the same model
argument (finding 3 and the first addendum), but the bridge cannot prove that
from the wire alone: with a divergent pair every reported location derives
from one carrier while the other names a different file, and the location
allowlist cannot catch it. ADR-0044 therefore amends point 6 (carrier
equality): when BOTH carriers are present and both carry a `filePath`
string, the two strings must be exactly identical; a divergent pair fails
closed (`reject_once` when offered, plus the sanitised anomaly record).
Hardened 2027-01-01 after the PR #152 review (Sourcery 5117155379): every
present `filePath` is itself the path Vibe opens. An ABSOLUTE filePath must
pass the same `isAllowedProviderRead` allowlist check as the reported
locations, with or without request locations. A RELATIVE filePath is opened
relative to the session cwd: when the request carries no locations nothing
reported covers it, so it is resolved with `posix.resolve(<session cwd>,
filePath)` and must pass the same check (without a session cwd it fails
closed); with request locations present the location checks cover it and it
is not matched against them. With only one rawInput present, that one
decides; a present rawInput without a `filePath` string is rejected.
Residual: a relative filePath with request locations is not matched against
those locations (location-trust model, unchanged). Red-first evidence:
the divergent-carrier tests in `test/acp-client.test.ts` (`rejects
divergent stable carriers ...`) were observed RED against the unfixed
implementation — allowed with `allow_once` / `allow_once_outside_workspace`
and no anomaly — before the check landed; the identical-carrier test is
labeled VERIFICATION because it passed before and after the change. The
single-carrier tests (`rejects an outside rawInput filePath ...`,
`rejects an outside request filePath when no recorded rawInput exists`,
`rejects a relative request filePath that escapes the allowlist ...`) were
likewise observed RED on the unfixed implementation (allow_once, no
anomaly; 4 failed | 35 passed in the targeted run, log kept locally, not
committed); the allow-pinning rows are labeled VERIFICATION.

### POSIX-only scope of the provider-read auto-allow

Narrow scope note, based only on what the code and the evidence above prove:

- The allowlist decision (`isAllowedProviderRead`, `src/acp-client.ts`)
  uses `node:path.posix` (`posix.isAbsolute`, `posix.normalize`;
  ADR-0017). A Windows drive-letter location such as `C:/data/x` is not
  absolute under `path.posix`, so it never passes the allowlist and is
  never auto-allowed: on a Windows host the provider-read auto-allow fails
  closed at the location check.
- The MSYS drive-form folding of finding (b)(4) above (Vibe folds
  `/c/tmp` to `C:/tmp` before opening) is now rejected on win32 by
  `isStableProviderReadPath` (see the fourth addendum below). The unanchored
  Windows path rejection of `normalize_windows_input_path` is still not
  modeled by any bridge check, but it cannot lead to an auto-allow: no native
  Windows location passes the POSIX absolute check (`posix.isAbsolute`), so
  every Windows-shaped read fails closed at the location check. Evidence: the
  VERIFICATION rows in `test/acp-client.test.ts`
  (`isAllowedProviderRead`) pin that the backslash drive path `C:\tmp\x`
  and the UNC path `\\server\share\x` never pass (the forward-slash
  drive-letter variant is omitted: the repo secret scan forbids that literal
  in added lines). Source-level argument plus those unit rows, not a live
  Windows verification.
- The owner machine and CI are POSIX. No live Windows run and no real
  vibe-acp integration run was performed for this round; the final
  black-box run remains a separate owner-approved step.

## Addendum 2027-01-01 (fourth round): MSYS drive-form rejection on win32 (Fix A)

Sourcery thread 5117155382 (High) on PR #152: an MSYS path such as
`/c/tmp/x` can be checked as one string while Vibe opens another on
Windows. Vibe 3.2.10 `vibe/utils/paths.py` L12 defines
`_MSYS_DRIVE = re.compile(r"/([A-Za-z])([/\\].*)?", re.DOTALL)`; L47 is
`if not is_windows() or not (match := _MSYS_DRIVE.fullmatch(raw)):` — the
fold in `normalize_windows_path` (L44-51) matches raw paths on win32 only
(`/c/tmp/x` → `C:/tmp/x`, `/c` → `C:/`, `/c\\tmp` → `C:/tmp`), so POSIX is
unaffected. The reported location is built from the RAW argument
(`vibe/app_server/_unified_tool_projection.py:121-124`, `:616-623`,
`vibe/acp/session_updates.py:769-786` → `:814-824`,
`_resolved_path = str(Path(value).resolve())`); on Windows raw `/c/tmp/x`
reports as `C:\\c\\tmp\\x` (not the opened `C:\\tmp\\x`).

Fix A (owner-approved, recorded as Proposed ADR-0046): on win32 only,
`isStableProviderReadPath` now returns false for raw paths matching the MSYS
drive form, so the provider-read decision fails closed. The platform is an
injected parameter (defaulting to `process.platform`, the same pattern
`isHomeExpandedByPython` uses) so POSIX CI can exercise the win32 branch.
POSIX behaviour is byte-for-byte equivalent: a legitimate POSIX path such as
`/c/tmp/x` is not rejected on non-win32 platforms.

Red-first evidence: the 8 win32 MSYS rejection tests in
`test/acp-client.test.ts` (`isStableProviderReadPath("/c/tmp/x", win32)
=== false` and siblings) failed against the implementation without the MSYS
check (8 failed | 32 passed, log /tmp/msys-fix-a-amended-red.log; the same
rows with the pre-amend example literals were observed red in
/tmp/msys-fix-a-red.log) and pass with the fix (40 passed). The 4
POSIX-unchanged rows (`/c/tmp/x`, `/C/tmp/x`, `/c`, `/c\\tmp` on `linux`)
pass before and after.

Residual native Windows form limitation (not addressed, out of scope for
Fix A): native Windows drive paths (`C:/tmp/x`, `C:\\tmp\\x`) and UNC
paths (`\\\\server\\share\\x`) are not MSYS-formed, so `isMsysDrivePath`
does not match them. They already fail closed at the location check
(`posix.isAbsolute` is false for them), but if the location gate ever
passed, a native-form rawInput would be treated as RELATIVE and accepted
unchecked (`carriersAllowlisted` L1817). A real Windows fix needs
`path.win32`-aware comparison everywhere; tracked as residual risk, not a
blocker for this fix.

## Addendum 2027-01-02 (fifth round): the missing exact option is no longer silent

Unit tests against the in-process fake ACP agent only; no real vibe-acp
session, no prompts, no allowance consumed, no live Windows testing.

Sourcery PR #152 finding 3: in provider mode an otherwise allowed permission
request whose options omit the wanted exact optionId was answered `cancelled`
without any operator-visible record — the always-on error log and the
rate-limited UI notification stayed silent about why an allowed call was not
selected. Owner-approved design (docs/plans/2027-01-01-missing-exact-option-anomaly.md,
reworked onto the ed8461a base where ADR-0044 is Accepted and immutable):
keep the fail-closed `cancelled` outcome, but emit exactly one sanitised error
`permission-anomaly` with constant text when the request was allowed and no
exact selectable option exists; a rejected request keeps its single rejection
anomaly and is not logged twice. Implemented in `src/acp-client.ts`
`providerPermissionRequest` and recorded in ADR-0047 (Accepted 2027-01-02; ADR-0044 is
Accepted and immutable, so the behaviour change gets its own ADR instead of an
amendment). Red-first evidence: the new driving tests in
`test/acp-client.test.ts` (describe `missing exact option anomaly`) and the
updated tracked-read anomaly assertion were observed RED against the unfixed
implementation on this base — 3 failed | 242 passed (245), log
/tmp/missing-exact-option-rework-red.log; the rejected-request and
selectable-option cases are labeled VERIFICATION because they passed before
and after. Green evidence: 245/245 in `test/acp-client.test.ts`, log
/tmp/missing-exact-option-rework-green.log. The final black-box run remains a
separate owner-approved step.
