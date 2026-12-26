# Vibe compacting on its own: what the bridge can see

Checked on 2026-12-26 against vibe-acp 3.2.3 (installed source), Pi 1.11.0
(installed package), bridge `4187629` and the bridge's local debug logs. No
prompt was sent for this note.

## Findings

- `usage_update.size` is Vibe's compaction threshold, not the model's window:
  `acp/agent.py` `_send_usage_update` sends `runtime.context_window`, and
  `app_server/_runtime.py` sets that snapshot field to `compaction_threshold`.
- The first `usage_update` arrives before the `session/new` response: in all
  2016 logged ACP sessions that were prompted.
- The bridge drops it: `src/acp-client.ts` routes `session/update` only to
  registered sessions, and a session is registered after the response.
- The rebuild budget (ADR-0033) is computed before `session/new`, from the
  model's published window, which can be the 128,000 fallback or larger than
  the session's threshold.
- A compaction arrives as a `tool_call` with `_meta.checkpoint_kind:
  "compaction"` (`acp/session_updates.py` `_checkpoint_start`; seen once in
  `2026-12-26-large-rebuild-real-run.md`).
- No compaction appears in the debug logs (2085 prompts). The highest context
  reading was 59% of the reported size. The one observed compaction was the
  large-rebuild test run.
- Pi compacts after a response when `usage.totalTokens` exceeds the model's
  window minus `reserveTokens` (16,384 by default); the overflow path looks at
  `input + cacheRead`, not at `totalTokens`.

## Not verified

- Whether Vibe also compacts for reasons other than the threshold.
- Whether Pi compacts between two tool steps of one run on a raised reading, or
  only after the run.
- The shape of a failed compaction on the wire.
