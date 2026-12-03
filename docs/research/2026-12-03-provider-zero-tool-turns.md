# 2026-12-03 — Zero-tool provider turns in the model-router session: log forensics

Status: done (read-only investigation, 2026-12-03)

## Question

The owner reported that a model-router session appeared "read-only": the long
report it produced claimed it had no intercom tool and that all mutating calls
were denied. Which session produced that report, and why did that model call run
without tools?

## Evidence basis

Content-free analysis (counts, sizes, timestamps only; no prompt or answer text
was read into this note) of the bridge logs of 2026-12-03, 19:12–19:20 UTC:

- `mcp-bridge-74477.jsonl` — MCP bridge activity of the model-router Pi session
  (PID 74477)
- `vibe-acp-zai-glm-5-3-74477-1.jsonl` — the ACP side of the same Pi session:
  6 turns, one `session/new` each (one ACP session per turn)
- `errors-74477.jsonl` — exactly one record: a `permission-anomaly` at
  19:19:12.986Z
- the model-router's own log of the same window (global router log, format
  `<ISO-ts> [pi-model-router-fork/<pid>] [diag|stream|router|classifier] <msg>`)

Bridge build in those sessions: 0.1.4 plus the ADR-0013 error log (installed
from the feature worktree). vibe-acp 3.1.4.

## Findings

1. Turn map (6 turns, one ACP session each):
   - Turns 3 (19:14:30) and 5 (19:19:06) started with the full tool set
     (32 MCP tools) and worked: 112 bash, 20 write, 7 edit and 3 intercom calls
     executed successfully through the bridge. Intercom and file operations
     work in provider mode.
   - Turns 1 (19:14:07), 2 (19:14:21), 4 (19:16:26) and 6 (19:19:46) started
     with 0 tools.
2. The zero-tool turns correlate with secondary dispatch paths of the model
   router, not with the main agent loop:
   - Turns 1 and 4 were dispatched by the router's retry path immediately
     after the primary provider returned an empty response (`empty response
     (no content, no error reported)` in the router log), with the router
     narrating the fallback to the next candidate.
   - Turns 2 and 6 were dispatched 120–150 ms after the preceding turn's
     answer finished — too fast for a human reply; automatic follow-up
     dispatches.
3. The long report the owner saw is the answer of turn 6 (ACP session
   `76c3eb33`, 19:19:46–19:19:58 UTC, 10 101 chars). The report's title
   appears verbatim in the router log's dispatch line of the bridge session at
   19:20:08, when the owner pasted the report there — 10 seconds after turn 6
   finished.
4. Inside a zero-tool ACP session the report is accurate, not a model
   hallucination:
   - No MCP tools are registered for that turn, so a tool search finds no
     intercom/file tools.
   - Vibe's builtins are gated off by the env allowlist (ADR-0006); the denial
     is Vibe-local, which is why the gate produced no error-log record.
   - The single out-of-cwd `read_file` attempt was rejected by the
     provider-mode permission callback (`src/acp-client.ts`, ADR-0006/0011)
     and produced the one `permission-anomaly` record (19:19:12.986Z).

## Conclusion

- No bridge defect. The bridge registers, per turn, exactly the tool array of
  the calling context (`src/provider.ts` `runTurn` → `bridge.setTools`,
  ADR-0002). It cannot add or invent tools.
- The zero-tool turns originate in the model-router's secondary dispatch paths
  (retry after an empty response; immediate follow-up dispatch). A model call
  issued on such a path is genuinely read-only; asked to report on the
  session, it truthfully reports having no tools.
- The owner-visible "read-only session" impression was the answer of one such
  zero-tool dispatch surfaced in the chat.

## Open question (for the model-router repo)

Whether the retry and follow-up dispatch paths in the router's stream
orchestrator forward `options.tools` the way the primary path does. Not
verified here: the router dispatch code was only partially read (the
rate-limit/backoff section, not the empty-response re-dispatch).

## Proposed follow-up (bridge side, owner decision pending)

A content-free `provider-no-tools` warning record in `errors-<pid>.jsonl` when
a provider-mode turn starts with 0 tools, making such turns immediately
diagnosable — exactly this case.

## Verified against

- Log files listed above; turn map and call counts extracted with a
  content-free analysis script (sizes/chunks/counts only).
- `src/provider.ts` (per-turn `setTools`), `src/acp-client.ts` (provider-mode
  permission callback), ADR-0002, ADR-0006, ADR-0011, ADR-0013.
- Router log lines of the 19:12–19:20 UTC window (model-router v2.0.0).
- Not checked: the router's re-dispatch code path for tool forwarding (see
  open question).
