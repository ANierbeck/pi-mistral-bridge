# Review minors: log hygiene (F2, F3, F5, F6, S1–S4)

## Status

done — 2026-12-07. Branch `fix/review-minors-0-3-0` (PR #42), based on
`origin/main` at `94f941f`. Sibling plans:
[listener lifecycle](2026-12-06-review-minors-listener-lifecycle.md),
[test hardening](2026-12-06-review-minors-test-hardening.md).
Measurements: [docs/research/2026-12-07-review-minors-measurements.md](../research/2026-12-07-review-minors-measurements.md).

## Problem

An independent review of the 0.3.0 candidate and the Sourcery review of
PR #42 found places where client-controlled or error-derived text, or loose
file permissions, reach log files and user-visible messages. The debug logs
hold full prompts and tool I/O, the error record must stay content-free
(ADR-0013). The owner decided that every Minor is fixed now (AGENTS.md §7).
Each finding was checked against the code before it was changed.

## Solution

Red-first (AGENTS.md §4); red evidence is in the measurements document.

| # | Where | Finding | Fix |
|---|-------|---------|-----|
| F2 | `src/mcp-bridge.ts` `handleCallTool`, `handleRequest` | client-supplied tool name logged and echoed untruncated (up to 4 MiB); `unauthorized`/`authorized` log the raw `req.url` | log names via `loggedName()`, cap the echoed name at 100 chars, log only a bounded, query-free path |
| F3 | `computeCallId`, README, CHANGELOG | the logged callId is a plain SHA-256 of the arguments (low-entropy args can be confirmed offline) | document truthfully, hashing unchanged |
| F5 | `src/provider.ts` `startTurn` last-resort catch | `String(error)` became a user-visible message | content-free message built from `errorNameOf` (ADR-0013) |
| F6 | `AcpDebugLog`, provider bridge logger, error sink | log files used the default umask but hold full prompts / tool I/O | files `0o600`, newly created log directory `0o700` |
| S1 | `src/error-log.ts` `appendLogLine` | `0o600` applies only on creation; an existing `0644` file of an older version stayed readable | tighten an existing bridge log file to `0600` once per path and process, ignore chmod failures |
| S2 | `src/mcp-bridge.ts` `loggedPath` | an absolute-form target kept host and userinfo after the query was cut | origin-form: path only; otherwise parse with `URL`, accept only http(s), log `pathname`, else `null`; bounded to 100 chars |
| S3 | `src/error-log.ts` `errorNameOf` | `error.name` copied verbatim into the user-visible message and the record | keep only the leading identifier (`[A-Za-z_$][A-Za-z0-9_$]*`, at most 40 chars), `Error` otherwise |
| S4 | `src/mcp-bridge.ts` accepted-call events | a registered Pi tool name (`piToolName`) was logged unbounded | log it through `loggedName()` in every event |

The task list is under "Tasks" below, after Verified against.

## Open decisions

None.

Outcomes worth keeping (all confirmed against the code):

- **F5** is not routed through `classifyAcpError`: its `protocol` kind passes
  the raw message through (deliberate for ACP failures, ADR-0002, wrong for
  this internal crash path). The message is now
  `Mistral bridge internal error (<ErrorName>) — see the error log`.
- **F6 / S1**: a directory that already exists is never chmod-ed (it is not
  the bridge's); a bridge log *file* is tightened, because its name is the
  bridge's own (`…-<pid>.jsonl`).
- **S3**: only the leading identifier is kept, so path-like or sensitive
  text after a space or slash in `error.name` is dropped, not concatenated.

## Verified against

- `origin/main` at `94f941f` (merge of PR #39), then the branch HEAD of PR #42.
  Code read: `src/mcp-bridge.ts`, `src/provider.ts`, `src/acp-client.ts`,
  `src/error-log.ts`, `test/mcp-bridge.test.ts`, `test/error-log.test.ts`,
  `test/provider.test.ts`.
- ADR-0006, ADR-0007, ADR-0013, ADR-0018, ADR-0019, ADR-0020 (Accepted, not edited).
- Not verified against a real `vibe-acp` (no paid run for this batch).

## Tasks

- [x] F2 red test, fix
- [x] F3 comment, README, CHANGELOG
- [x] F5 red test, fix
- [x] F6 red tests, fix
- [x] S1 red test, fix
- [x] S2 red test, fix
- [x] S3 red tests (unit and provider), fix
- [x] S4 red test, fix
- [x] README debug section, CHANGELOG
- [x] Gates: tsc, lint, format:check, vitest, coverage, build
