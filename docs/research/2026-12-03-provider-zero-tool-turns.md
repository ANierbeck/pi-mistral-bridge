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
     with 0 MCP tools.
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
4. Inside a zero-tool ACP session the report is accurate about the absence of
   Pi's tool surface, not a model hallucination — but it was not fully
   tool-less either:
   - No MCP tools are registered for that turn, so a tool search finds no
     intercom or file tools. The report's core claim is correct.
   - The read-only `read_file` builtin is enabled in provider mode
     (ADR-0011): in-cwd reads succeed; out-of-cwd reads are rejected by the
     provider-mode permission callback (`src/acp-client.ts`), not by a
     Vibe-local gate.
   - Vibe's remaining builtins are gated off by the env allowlist
     (ADR-0006); that denial is Vibe-local, which is why it produced no
     error-log record. Vibe's agent / subagent / self builtins are outside
     that gate (ADR-0011 Consequences); whether the model could actually use
     them in that turn was not verified.
5. The one `permission-anomaly` record (19:19:12.986Z, an out-of-cwd
   `read_file` attempt) was recorded during turn 5 (19:19:06–19:19:45, a
   32-tool turn) — not during the zero-tool report turn 6. Turn 6's window
   (19:19:46–19:19:58) contains no permission request at all.

## Conclusion

- No bridge defect. The bridge registers, per turn, the tool array of the
  calling context (`src/provider.ts` `runTurn` → `bridge.setTools`,
  ADR-0002). It cannot add or invent tools.
- The zero-tool turns originate in the model-router's secondary dispatch paths
  (retry after an empty response; immediate follow-up dispatch). Such a call
  runs without Pi's MCP tool surface: no intercom, no bash, no file writes.
  Asked to report on the session, the model reports that absence accurately —
  though "read-only" overstates it, since `read_file` and the
  agent/subagent/self builtins remain available (ADR-0011).
- The owner-visible "read-only session" impression was the answer of one such
  zero-tool dispatch surfaced in the chat.

## Open questions

- (model-router repo) Whether the retry and follow-up dispatch paths in the
  router's stream orchestrator forward `options.tools` the way the primary
  path does. Not verified here: the router dispatch code was only partially
  read (the rate-limit/backoff section, not the empty-response re-dispatch).
- (bridge) `bridge.setTools` mutates a per-provider tool list shared by all
  concurrent `runTurn` calls; two overlapping provider turns could observe
  each other's tool arrays. Not observed in this log window — flagged for a
  follow-up review (raised in the PR review of this note).

## Proposed follow-up (bridge side, owner decision pending)

A content-free `provider-no-tools` warning record in `errors-<pid>.jsonl` when
a provider-mode turn starts with 0 MCP tools, making such turns immediately
diagnagnosable — exactly this case.

## Verified against

- Log files listed above; turn map and call counts extracted with a
  content-free analysis script (sizes/chunks/counts only).
- `src/provider.ts` (per-turn `setTools`), `src/acp-client.ts` (provider-mode
  permission callback), ADR-0002, ADR-0006, ADR-0011, ADR-0013.
- Router log lines of the 19:12–19:20 UTC window (model-router v2.0.0).
- Not checked: the router's re-dispatch code path for tool forwarding (see
  open question); actual usability of the agent/subagent/self builtins in a
  zero-tool turn.

## Addendum 2026-12-03 (20:4x UTC): zero-tools turns follow tool-result dispatches

New bridge debug-log evidence (counts and timestamps only, no content),
after the router session reported a zero-tools dispatch surviving a manual
re-dispatch:

- Router session bridge, original run 19:14-20:37 UTC, 14 turns: tools=0
  on turns 1, 2, 4, 6, 8, 9, 11, 14; tools=32 on turns 3, 5, 7, 10, 12, 13.
  Turns 8+9 (20:02:53 / 20:03:12 UTC) are two consecutive zero-tools
  dispatches. Every zero-tools turn except the two session-start turns (1, 2)
  directly follows a turn whose MCP tool batch resolved.
- The bridge was closed 20:37:24 and restarted 20:37:50 UTC (extension
  reload). In the restarted run every turn had the full set (32) — until
  20:39:41 UTC, a fresh zero-tools turn immediately after a resolved bash
  batch, i.e. after the router session had already reported the full tool
  set. The pattern survives the reload.
- A second bridge process with an 8-tool context (20:30-20:39 UTC, 51 turns)
  shows the same micro-pattern ten times: resolved tool batch, then the next
  turn registers 0 tools, then 5-25 s later another turn re-registers the
  full set and releases parked calls.
- Conclusion unchanged and sharpened: the bridge registers exactly what the
  calling context pushes per turn (ADR-0002, per-turn setTools); the loss
  happens in the dispatch layer. The correlation is with post-tool-result
  follow-up dispatches, not with automatic retries only — a manual
  re-dispatch after tool activity arrives without tools too. The open
  question for the model-router repo stands: whether the retry and
  follow-up dispatch paths in stream-orchestrator.ts forward options.tools
  the way the primary path does.

Verified against: mcp-bridge debug logs of 2026-12-03 (three runs), read
with a content-free analysis script (event names, counts, timestamps only).

## Router peer answer (2026-12-06)

The router peer verified against its own code (origin/main 7e8a933): no
retry, re-dispatch, follow-up or fallback path builds a bridge request
without the original context.tools — all candidate requests flow through
one tryStream (stream-proxy.ts:195) → hostStreamSimple (stream-proxy.ts:306)
path reusing the unchanged context of driveStream
(stream-orchestrator.ts:1068). The classifier chain is ruled out: 0 of 399
classifier-decision records name a mistral-bridge model ref.

The tool-less requests are the router's own by-design sub-calls:
delegation (delegation.ts:293-312), bulk_read (bulk-read.ts:365-390) and
worker_step (worker-step.ts:68-84) each build a request with a single user
message and no tools field. Via the bulk_reader candidate group a
mistral-bridge model can serve them: in the scanned window 139 bulk_reader
resolutions listed a mistral-bridge candidate (first candidate in 14,
second in 125), next to 252 delegation and 247 bulk_read log lines. Counts
only, no content.

Timestamp correlation (2026-12-06, content-free): comparing all 460
zero-tool tools_updated events across the bridge debug logs with the 502
delegation/bulk_read lines in the router log, only 11 fall within ±3 s of a
sub-call line (no timezone artifact: offsets of ±1 h give 5 and 4 matches).
This is expected and does not weaken the causal chain: the router log only
records the router session's own sub-call invocations, while bridge
processes serve several Pi sessions (subagent sessions use bulk_read
heavily), and which candidate model actually served each router sub-call
was not measured. The causal chain rests on code evidence — the
provider-wide shared tool list plus by-design tool-less sub-calls that can
be served by mistral-bridge models — not on this correlation. The
per-session scope fix (ADR-0018) is robust regardless of which session
produced a sub-call: every sub-call runs in its own ACP session and scope.
