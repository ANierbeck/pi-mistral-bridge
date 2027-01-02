# 0046 — MSYS drive-form read paths are rejected on win32

## Status

Proposed (2027-01-02).

## Context

ADR-0044 (Accepted 2027-01-01) requires every rawInput `filePath` of a
provider-mode `read_file` call to be a path Python would open exactly as
spelled — no Python `str.strip()` whitespace, no `pathlib` home expansion —
because Vibe builds every reported location from the raw argument while its
permission resolver transforms that argument before opening the file.
ADR-0044's consequences state that the MSYS/Windows path folding is not
modelled.

Sourcery thread 5117155382 (High) on PR #152 showed the gap is reachable: a
raw MSYS drive-form path can be checked as one string while Vibe opens the
folded native path. Vibe 3.2.10 `vibe/utils/paths.py` L12 defines
`_MSYS_DRIVE = re.compile(r"/([A-Za-z])([/\\].*)?", re.DOTALL)`, and L47 is
`if not is_windows() or not (match := _MSYS_DRIVE.fullmatch(raw)):` — on
win32 `normalize_windows_path` (L44-51) folds matching raw paths to native
drive paths before opening (`/c/tmp/x` → `C:/tmp/x`, `/c` → `C:/`,
`/c\\tmp` → `C:/tmp`), so the string the bridge checks is not the string
Vibe opens. The fold is gated on `is_windows()`, so POSIX is unaffected.
Source evidence checked against the installed Vibe 3.2.10 local source by
the reviewing controller; no live Windows run and no real vibe-acp session
was performed. Evidence and limits:
`docs/research/2027-01-01-vibe-3-2-10-permission-surface.md` (fourth
addendum).

## Decision Drivers

- The provider-read auto-allow must fail closed: a checked string that
  differs from the opened string breaks the ADR-0044 location-trust model.
- POSIX behaviour must not change: on POSIX the same strings are ordinary
  absolute paths and Vibe does not fold them.
- The POSIX-only owner machine and CI must still be able to exercise the
  win32 branch in unit tests.
- ADR-0044 is Accepted and immutable; this decision needs its own ADR.

## Options Considered

1. **Reject the MSYS drive form on win32 only** — fails closed exactly where
   the fold happens; POSIX unchanged; recommended.
2. **Model the fold and compare the folded path** — closer to Vibe's
   behaviour, but re-implements Vibe's normalization and can drift from it.
3. **Leave the folding unmodelled (ADR-0044 status quo)** — the
   checked-vs-opened mismatch stays reachable on Windows hosts.

## Decision

On win32 only, `isStableProviderReadPath` (`src/acp-client.ts`) returns
false for raw paths matching Vibe 3.2.10's `_MSYS_DRIVE` fullmatch, so the
provider-read decision fails closed. The platform is an injected parameter
defaulting to `process.platform` (the same pattern `isHomeExpandedByPython`
uses), so POSIX CI can exercise the win32 branch. POSIX behaviour is
unchanged. This amends the ADR-0044 consequence that the MSYS/Windows
folding is not modelled; the whitespace and home-expansion rules remain
ADR-0044's.

## Consequences

- Raw MSYS drive-form read paths are rejected on win32; on POSIX they stay
  ordinary absolute paths.
- Native Windows drive/UNC forms (`C:/tmp/x`, `C:\\tmp\\x`,
  `\\\\server\\share\\x`) do not match the MSYS form and remain a
  documented residual risk: they already fail closed at the POSIX
  absolute-location check (`posix.isAbsolute`), but a native-form rawInput
  would be treated as RELATIVE and accepted unchecked if that gate ever
  passed. A real fix needs `path.win32`-aware comparison everywhere.
- No live Windows or real vibe-acp verification is claimed; the owner
  machine and CI are POSIX. The final black-box run remains a separate
  owner-approved step.
