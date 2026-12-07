# Review minors: test hardening (F10–F12, S6, S7)

## Status

done — 2026-12-07. Branch `fix/review-minors-0-3-0` (PR #42), based on
`origin/main` at `94f941f`. Sibling plans:
[log hygiene](2026-12-06-review-minors-log-hygiene.md),
[listener lifecycle](2026-12-06-review-minors-listener-lifecycle.md).
Measurements and mutation outputs:
[docs/research/2026-12-07-review-minors-measurements.md](../research/2026-12-07-review-minors-measurements.md).

## Problem

Several tests in `test/mcp-bridge.test.ts` passed for the wrong reason or
depended on timing: they asserted buffering instead of ordering, slept
fixed times, carried a title that claimed a check they do not do, or
asserted too loosely to catch a regression (the echoed tool name). A test
that cannot fail is untested (AGENTS.md §4). The owner decided that every
Minor is fixed now (AGENTS.md §7).

## Solution

Test-only changes. Each hardened test is proved by a temporary mutation of
`src/` that turns it red, then restored exactly (`git diff --stat src/`
empty). Outputs are in the measurements document.

| # | Test | Finding | Fix |
|---|------|---------|-----|
| F10 | "checks Authorization BEFORE reading the body" | asserted `pulled < total` (buffering dependent) | observable ordering instead of a pull count |
| S6 | same test | a handler that consumed a pre-queued chunk before the check but answered 401 without waiting for EOF still passed | raw socket: headers announce a body, no body byte is sent until the 401 arrived; mutation (handler waits for the first chunk first) is red |
| F11 | same file | title claimed a cross-scope check it does not do | title fixed (cross-scope is the next test) |
| F12 | `'closed'` reason test | ordered by `sleep(30/30/50)` | wait on `scope_closed` / `unauthorized` events with `vi.waitFor` and a barrier request |
| S7 | "bounds a client-supplied tool name" | asserted only total answer length < 1000 | assert the echoed name is exactly the 100-char prefix; mutation (cap raised to 700) is red |

The task list is under "Tasks" below, after Verified against.

## Open decisions

None. `fetch` with a streaming body sends no headers until the first chunk
exists, so S6 uses a raw socket (details in the measurements document).

## Verified against

- `origin/main` at `94f941f` (merge of PR #39), then the branch HEAD of PR #42.
  Code read: `src/mcp-bridge.ts`, `test/mcp-bridge.test.ts`.
- ADR-0013, ADR-0018 (Accepted, not edited).
- Not verified against a real `vibe-acp` (no paid run for this batch).

## Tasks

- [x] F10 hardening (mutation check)
- [x] S6 hardening (mutation check)
- [x] F11 title
- [x] F12 hardening (mutation check)
- [x] S7 hardening (mutation check)
- [x] Gates: tsc, lint, format:check, vitest, coverage, build
