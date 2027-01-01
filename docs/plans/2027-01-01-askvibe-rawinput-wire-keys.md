# AskVibe rawInput wire keys — plan

## Status

In progress (2027-01-01): wire-key recognition landed in `1f9e86e` and `7e68349`
(PR #153); the PR #153 Sourcery follow-ups — display sanitiser (5118952843) and
permission-preview fallback (5118952846) — are implemented with red-first
regression tests on this branch, and this plan is committed with them (5118952851).
A controller review of `6313e75` found further Vibe-controlled text reaching the
UI raw (defect 4); the fix and its red-first tests are on this branch.
A further review of `7adbf08` found defects 5–7 and untested sanitiser calls;
the fixes and tests are on this branch (2027-01-01). Multi-line commands now
show as one line with literal \n in the permission preview.

## Problem

AskVibe (ADR-0004) reads file paths out of ACP `tool_call` `rawInput` for two
user-visible outputs: the permission-dialog preview (`permissionPreview` in
`src/ask-vibe.ts`) and the files-touched list (`collectFilePath` →
`details.filesTouched` → answer text). Four defects:

1. **Wire key.** Vibe serializes effect inputs by alias (`ProtocolModel` with
   `alias_generator=to_camel` and `serialize_by_alias=True`), so the wire key is
   `filePath`, not `file_path`. Reading only `file_path` dropped paths from the
   preview and the files-touched list. (Fixed in `1f9e86e` / `7e68349`.)
2. **Sourcery 5118952843 (Medium).** A requested path containing newlines or
   terminal-control characters reached the permission preview and the
   files-touched output unescaped, so it could inject misleading content into
   the UI.
3. **Sourcery 5118952846 (Medium).** A permission request for a tool call without
   a preceding `tool_call` update (no cached `toolCallInfo` — the shape of issue
   #91) passed `undefined` to `permissionPreview`, so the dialog omitted the path
   even when `params.toolCall.rawInput` carried it.
4. **Other display sinks.** The sanitiser of 5118952843 covered only the preview
   values and the files-touched list. The dialog title, the option labels,
   `details.lastTool`, the error texts of a failed call and
   `details.vibeModeId` / `details.modeNote` still carried Vibe-controlled text
   unescaped.
5. **Format characters.** Bidirectional overrides and isolates, zero width and
   tag characters passed the sanitiser and could reorder or hide dialog text.
6. **Duplicate labels.** Two option names can sanitise to the same label (a
   literal backslash-n and a real newline); the pick was looked up by label and
   could answer the wrong `optionId`.
7. **Preview input.** A cached tool call without `rawInput` hid the request's own
   `rawInput` from the preview.

## Solution

- `extractFilePath` reads `filePath` first and `file_path` as a defensive
  fallback; `permissionPreview` labels the line with the key actually read and
  shows only `filePath` when both are present.
- New display sanitiser `sanitizeDisplayText` (`src/ask-vibe.ts`): escapes C0/C1
  control characters, DEL, format characters (`\p{Cf}`), U+2028 and U+2029 —
  newline, tab and carriage return as the visible escapes \n, \t, \r, every
  other matched character as \uXXXX, or \u{XXXXX} above U+FFFF. A multi-line
  command therefore shows as one line with literal \n.
  Applied ONLY to user-visible text: the `permissionPreview` values (including
  the JSON fallback), the files-touched rendering in `formatAnswer`, the dialog
  title and option labels, `details.lastTool`, `details.vibeModeId`,
  `details.modeNote` and the error message of an `isError` result. The picked
  label is looked up in the same array the dialog showed, and the answer carries
  the option's `optionId`. The streamed answer (also the partial answer of an
  aborted call) is markdown content and stays raw.
  Display-only by construction: `rawInput`, `details.filesTouched` and the
  `collectFilePath` dedup keep the raw value, so no allow/deny or collection
  decision ever sees a sanitised string.
- `handlePermissionRequest` falls back to `params.toolCall.rawInput` for the
  preview input when the cached tool call is missing or has no `rawInput` (same
  wire-key order through `permissionPreview`). Display only; no decision reads
  that value.
- Option labels that read the same are numbered ` (2)`, ` (3)`, … and the picked
  label is looked up in that numbered array. This also numbers two persisting
  options that share a name.
- Regression tests in `test/ask-vibe.test.ts` (describe block "ask_vibe review
  follow-ups"), red-first per AGENTS.md §4: 5118952843 and 5118952846 observed
  RED on the unfixed code (targeted run: 2 failed | 1 passed | 46 skipped), green
  after the fix; the decision-invariance test pins that the raw path still drives
  logic and that allow/deny decisions are unchanged.
- Defect 4: seven driving tests observed RED on the code of `523e326` (7 failed |
  52 passed), green after the fix; three further cases pin that picking a shown
  label with control characters still answers the right `optionId`.
- Defects 5–7: red-first cases observed RED on the code of `7adbf08` (5 failed |
  64 passed, including one existing label assertion that now expects the
  numbering). The preview cases for `command`, `path`, `pattern`, `file_path` and
  the JSON fallback were checked by mutation: removing each sanitiser call turns
  its cases red.

Research evidence:
[docs/research/2027-01-01-askvibe-rawinput-wire-keys.md](../research/2027-01-01-askvibe-rawinput-wire-keys.md).

## Open decisions

None.

## Verified against

- Branch head at the start of this round: `7e68349` (`fix/askvibe-raw-input-key`,
  PR #153); `origin/main` merged as `4dc9fba` before the change; gates re-run on
  the final HEAD (named in the fix commit).
- vibe-acp 3.2.10 (installed version) and 3.2.3, source evidence in
  [docs/research/2027-01-01-askvibe-rawinput-wire-keys.md](../research/2027-01-01-askvibe-rawinput-wire-keys.md).
- Node 26.15.1 and 22.24.0 (both gate runs).
- Unit level only (in-process fake ACP agent over in-memory streams, AGENTS.md
  §4); no real `vibe-acp` run, no network tests.
