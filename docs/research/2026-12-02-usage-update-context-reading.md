# `usage_update` carries a context reading beside a session counter

Date: 2026-12-02 · Base `2b13a0a` · Probes: local scripts, not shipped
Feeds `docs/plans/2026-12-02-usage-context-tokens.md` and ADR-0014.

## Question

Which ACP field holds the number of tokens in the context now, and which one
holds what Vibe has spent over the session?

## Verified against

- `vibe-acp` **3.2.0** from the `mistral-vibe` uv tool, Python 3.12, Linux.
  Paths below are relative to its `site-packages/`.
- `@agentclientprotocol/sdk` 2.9.1, Pi 1.7.0
  (`@earendil-works/pi-coding-agent`), Node 22.
- One bridge debug log file, written by the bridge in provider mode. The rows
  below come from one ACP session, 2026-12-02 13:17–13:18 UTC. The file lives in
  the bridge's own log directory under the Pi agent directory.
- Not checked: a resumed session, agent mode (AskVibe), any other Vibe version.
  The probes read logs and installed source, and sent no prompt.

## The sending side

`vibe/acp/agent.py` `_send_usage_update` builds every update as
`used = stats.context_tokens`, `size = runtime.context_window`, plus a
`_meta` object of session counters. `_usage()` beside it returns the
per-prompt delta that goes into the prompt result.

Vibe names the difference in its own code. The cumulative value "counts every
call's prompt and climbs past the window on its own"
(`vibe/app_server/_unified_harness_backend_adapter.py:23945`). The context
value is "the live context, as the Harness measured it on its newest model
call", same file and line.

`_context_tokens` returns `None` when no call has
been measured, so "unknown" is null in Vibe's code, never zero.

The ACP schema says the same on the wire. `usage_update.used` is "Tokens
currently in context." and `size` is "Total context window size in tokens."
(`acp/schema.py:1606`). The SDK type marks both required, so a valid update
always carries a reading.

`vibe/app_server/models.py:483` defines the counter that `_meta` carries:
`session_total_llm_tokens = session_prompt_tokens + session_completion_tokens`.
`AgentStatsSnapshot` keeps `context_tokens` as a separate field, seeded apart
from the counters.

## The receiving side

One session on a 400,000-token window, two updates 34 seconds apart:

| update | `used` | `size` | `_meta.totalTokens` | `_meta.lastTurnTotalTokens` | steps |
|---|---|---|---|---|---|
| earlier | 65,409 | 400,000 | 393,561 | 65,409 | 5 |
| later | 70,416 | 400,000 | 866,710 | 70,416 | 6 |

The context grew by 5,007 tokens, which is 1.25% of the window. The counter grew
by 473,149 tokens, which is 118% of the window, over the same 34 seconds. The
later row's counters read `promptTokens: 852,394`, `completionTokens: 14,316`,
`cachedTokens: 814,592` and `totalTokens: 866,710`, so the prompt and
completion totals add up to the counter.

`_meta.lastTurnTotalTokens` equals `used` on both rows. It is a second copy of
the reading, not a third quantity.

The prompt result repeats the counter rather than the reading. Four recorded
prompt results carry a `usage` object and no `_meta`. One of them reports
369,967 tokens for a prompt whose newest reading was 70,416. The response
so it cannot serve as occupancy either.

## What the numbers do not prove

- No logged update reports `used` above 400,000, while the counter passes it.
  That is consistent with a reading bounded by the window and a counter that is
  not.
- A `used` of 0 appears on handshake updates only. No logged row shows a zero
  reading beside a large counter, so the fallback order for that case rests on
  the source, not on a captured row.
- Vibe's compaction log records the cumulative figure under
  `reported_context_tokens` (`compaction_log.py:24`). That is a Vibe-side
  naming issue, and it says nothing about the wire.

## Conclusion

`used` is the reading, `size` the window, and `_meta.totalTokens` the session
spend. They answer different questions, and the field Pi compacts on must carry
the first one.
