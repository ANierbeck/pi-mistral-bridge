# AskVibe rawInput wire keys — plan

## Status

In progress (2027-01-01): wire-key recognition landed in `1f9e86e` and `7e68349`
(PR #153); the PR #153 Sourcery follow-ups — display sanitiser (5118952843) and
permission-preview fallback (5118952846) — are implemented with red-first
regression tests on this branch, and this plan is committed with them (5118952851).

## Problem

AskVibe (ADR-0004) reads file paths out of ACP `tool_call` `rawInput` for two
user-visible outputs: the permission-dialog preview (`permissionPreview` in
`src/ask-vibe.ts`) and the files-touched list (`collectFilePath` →
`details.filesTouched` → answer text). Three defects:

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

## Solution

- `extractFilePath` reads `filePath` first and `file_path` as a defensive
  fallback; `permissionPreview` labels the line with the key actually read and
  shows only `filePath` when both are present.
- New display sanitiser `sanitizeDisplayText` (`src/ask-vibe.ts`): escapes C0/C1
  control characters, DEL, U+2028 and U+2029 — newline, tab and carriage return
  as the visible escapes \n, \t, \r, every other control character as \uXXXX.
  Applied ONLY to user-visible text: the `permissionPreview` values (including
  the JSON fallback) and the files-touched rendering in `formatAnswer`.
  Display-only by construction: `rawInput`, `details.filesTouched` and the
  `collectFilePath` dedup keep the raw value, so no allow/deny or collection
  decision ever sees a sanitised string.
- `handlePermissionRequest` falls back to `params.toolCall.rawInput` for the
  preview input when no cached info exists for the `toolCallId` (same wire-key
  order through `permissionPreview`).
- Regression tests in `test/ask-vibe.test.ts` (describe block "ask_vibe review
  follow-ups"), red-first per AGENTS.md §4: 5118952843 and 5118952846 observed
  RED on the unfixed code (targeted run: 2 failed | 1 passed | 46 skipped), green
  after the fix; the decision-invariance test pins that the raw path still drives
  logic and that allow/deny decisions are unchanged.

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
