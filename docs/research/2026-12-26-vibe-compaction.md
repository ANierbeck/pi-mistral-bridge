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

## Which size a fresh session reports

Measured on 2026-12-26 against the real vibe-acp 3.2.3, owner-approved, no
prompt sent: three processes, each `initialize` and `session/new` only, 30 s of
listening. Script: `spikes/probe-usage-size.ts`.

| Environment | `usage_update` sizes | Arrival |
|---|---|---|
| `VIBE_ACTIVE_MODEL=mistral-medium-3.5` | 200,000, once | before the `session/new` response |
| the same, thinking `off` through `VIBE_MODELS` | 200,000, once | before the response |
| no `VIBE_ACTIVE_MODEL` (model discovery; default `mistral-5-0-flash`) | 400,000, once | before the response |

So a pinned session reports one size, early enough for the rebuild budget. The
two sizes in `2026-12-26-large-rebuild-real-run.md` most likely came from two
processes (discovery, then the pinned session). The reviewer of ADR-0035 had
read them as one session changing its size; that was not reproduced. A later
change of the size within one session is allowed by Vibe's code
(`app_server/session.py`, `StatsUpdated`) and was not observed.

## Pi between two tool steps

Read in the installed Pi 1.11.0 while implementing ADR-0035 (not run against a
real Pi session):

- Pi does check between two tool steps, not only after the run:
  `core/agent-session.js` `_installAgentNextTurnRefresh` calls
  `_compactBeforeNextAssistantResponse` before every further assistant response
  of a run (`pi-agent-core` `agent-loop.js`, `prepareNextTurn`), with the same
  threshold on `usage.totalTokens` plus an estimate for the tool results. A
  routed (virtual) model is checked in `prepareRequest`.
- The summariser call does not use the Pi session id (`_runDefaultCompaction`
  passes none, `compaction.js` substitutes a fresh one), so it gets its own
  bridge session and leaves the parked turn alone.
- The bridge's next call then carries the compacted history while a tool batch
  is pending. It rebuilds (`tool-batch-unanswered`): the parked call is released,
  the parked prompt cancelled, and the new ACP session gets the compacted history
  including the tool result, so the tool is not run again. Pinned by a test
  against the fake agent ("rebuilds with a measured reading when Pi compacts
  between the two tool steps").
- When Pi finds nothing to compact (`prepareCompaction` returns nothing), the
  turn continues unchanged with the raised reading.

## Not verified

- Whether Vibe also compacts for reasons other than the threshold.
- The shape of a failed compaction on the wire.
