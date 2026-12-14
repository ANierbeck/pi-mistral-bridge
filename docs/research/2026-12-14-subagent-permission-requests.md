# Subagent permission requests: no preceding tool_call update (issue #91)

## Question

In provider mode the bridge saw recurring `permission-anomaly` errors
("rejected session/request_permission for a non-Pi tool call") while Vibe
subagents were running, and their Pi tool calls were denied. What exactly does
`vibe-acp` 3.2.3 put on the wire for a subagent tool call's permission
request, and what may the bridge key its allow decision on?

## Verified against

- `vibe-acp` 3.2.3 (`vibe-acp --version`), provider mode, bridge debug log
  of the owner's session (bridge at `main` `39f5913`, debug enabled).
- The ACP SDK types (`@agentclientprotocol/sdk` v1 schema):
  `RequestPermissionRequest.toolCall` is a `ToolCallUpdate` — `kind`,
  `title`, `locations`, `rawInput`, `_meta`.
- The earlier wire evidence for `tool_call` updates:
  `2026-11-24-vibe-acp-surface.md` (`_meta.tool_name` on 3.1.4).

## Findings (wire capture, 2026-12-14, shape only — no arguments)

1. **Main-agent requests carry ONLY the `toolCallId`** in
   `params.toolCall` — no `_meta`, no `title`, no `kind`. They are
   always preceded by a `session/update` `tool_call` for the same id
   (observed gap: ~8 ms), which is what the ADR-0006 mapping resolves against.

2. **Subagent tool calls (Vibe's `agent` builtin) send NO preceding
   `tool_call` update at all.** The permission request's `toolCall`
   carries `toolCallId`, `kind` (`"other"` observed), `title`,
   `rawInput` and `_meta` with `tool_name` and `effect_kind:
   "tool"` — the SAME `_meta.tool_name` field the `tool_call` updates
   carry (`TOOL_CALL_META_TOOL_NAME`, src/vibe-protocol.ts). Ids are
   `effect-<uuid>`, like main-agent calls.

3. **For MCP tools, `title` equals `_meta.tool_name`** (observed:
   `mcp_pi_14.pi__bash`, `mcp_pi_14.pi__bulk_read` — the requests
   of a spawned reviewer sub-agent). The bridge therefore does NOT need
   to trust the human-readable `title` at all: the fallback
   (`permissionRequestToolCallInfo`, src/acp-client.ts) decides on
   `_meta.tool_name` exactly like the recorded path, and a request
   without `_meta.tool_name` fails closed.

4. **No request ever carried `locations`** (0 occurrences across all
   captured requests, main-agent and subagent). Request-carried locations
   are forwarded by code shape (the same fields `handleUpdate` records),
   but with 3.2.3 a read-kind subagent request fails closed: no locations,
   no ADR-0014 allow. Pinned by a test.

5. **No terminal `tool_call` update follows a REJECTED subagent call**
   (the observed ones were rejected by the pre-fix bridge, so nothing was
   executed). Whether an ALLOWED subagent call produces
   `tool_call`/`tool_call_update` events afterwards is not yet observed —
   the next owner-approved integration run should include one allowed
   subagent turn to check transcript visibility (issue #91's open question).

## Consequences

- The allow decision's trust level is unchanged: both paths (recorded
  update, request-carried tool call) decide on the Vibe-reported
  `_meta.tool_name` against the session's own server prefix (ADR-0019);
  `allow_once` only, never `allow_always`; everything else
  `reject_once` + content-free anomaly (ADR-0013).
- A Vibe upgrade should re-check findings 2-4: the request shape is
  version-dependent and now load-bearing (src/vibe-protocol.ts names it).
