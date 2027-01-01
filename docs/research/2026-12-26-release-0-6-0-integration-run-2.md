# Release 0.6.0 second integration run against vibe-acp 3.2.3

Date: 2026-12-26 · Owner-approved budget: at most 3 prompts on `mistral-vibe-cli-latest`.
Follows the [first run](2026-12-26-release-0-6-0-integration-run.md), which predates the
compaction work (ADR-0035, ADR-0036) and the exit record.

Release candidate: b961a8c (`main`), the already built `dist/index.js`; rebuilding it from that
commit gave a byte-identical file.
Versions: vibe-acp 3.2.3, Pi 1.11.0, package version 0.6.0.
Bundled `@agentclientprotocol/sdk`: the lockfile at `b961a8c` resolves 2.15.0;
the actual installed `node_modules` tree was not recorded.
Command: `MB_EXTENSION=<checkout>/dist/index.js MISTRAL_BRIDGE_IT=1 npx tsx spikes/release-0-6-0-integration-run.ts real`
Result: PASS, with the observations below. Actually sent: **3 prompts**, no retries, the whole
budget. The third one was ended by the planned `SIGKILL`.

The count was taken three ways and agreed: 3 `session/prompt` lines in the bridge's debug log,
3 lines forwarded by the guard, ledger value 3.

## Setup

As in the first run (real Pi in RPC mode, temporary agent dir and working dir, only the bridge
extension, no tools, AskVibe and thinking off, Pi auto-compaction, auto-retry and cache warming
off, bridge `debug: true`, `vibeAcpPath` on the prompt guard), with these changes:

- Synthetic session: 12 messages, 450,054 characters, one keyword (`QUILLONADE-4827`) in the
  oldest message. New ledger file; the script refuses a real run once that ledger counts a prompt.
- The guard now ends with the same signal as a `vibe-acp` that was ended by one, so the bridge
  sees the real exit. It can also hold a prompt back without killing the child (offline only).
- Prompt 3 asked for a long list. At the first reply text the driver sent `SIGKILL` to the
  `vibe-acp` process of that session, identified by the guard's own record of its child. The
  guard between the bridge and `vibe-acp` then ended with `SIGKILL` too.

Offline check before the first prompt (mode `dry`, 0 prompts sent, run once, clean): the guard
held the first prompt and the same kill was applied. It showed a `rebuild` of 453,856 characters
with `omittedChars` 0, one `vibe-child-error` record, one notification and no process left.

## Results

| Item | Prompt 1 | Prompt 2 | Prompt 3 (killed) |
|---|---|---|---|
| Pi `stopReason` / ACP `stopReason` | `stop` / `end_turn` | `stop` / `end_turn` | `error` / no response |
| `flow` | `rebuild` (`new-session`) | `delta` | `delta` |
| `sentChars` | 453,856 | 88 | 84 |
| `omittedChars` / `omittedTokens` | 0 / 0 | 0 / 0 | 0 / 0 |
| `billed` input / cacheRead / output | 107,154 / 0 / 11 | 180 / 107,008 / 9 | 0 / 0 / 0 |
| `contextReading` | 107,165 | 107,197 | 107,197 (the previous one) |
| `message.usage` input / cacheRead / output / totalTokens | 107,154 / 0 / 11 / 107,165 | 180 / 107,008 / 9 / 107,197 | 180 / 107,008 / 9 / 107,197 |
| Vibe counters: prompt / completion / cached / total | 107,154 / 11 / 0 / 107,165 | 214,342 / 20 / 107,008 / 214,362 | unchanged |
| Response usage: input / output / cachedRead / total | 107,154 / 11 / none / 107,165 | 107,188 / 9 / 107,008 / 107,197 | no response |
| Wire time, prompt to response | 38.4 s | 1.8 s | killed while streaming |
| Reply | the keyword | the keyword in lower case | the numbers one to eight |

### Window and history size

| Item | Value |
|---|---|
| Window published for the model before the first reading | 128,000 |
| `usage_update.size` before the `session/new` response: discovery / session | 400,000 / 200,000 |
| Size on the session's later `usage_update`s | 200,000 |
| Window published after prompt 1 | 200,000 |
| Transcript budget for 200,000 (computed from the code) | 542,500 characters |
| Budget from the published 128,000, as at `4187629` (computed, not run) | 315,700 characters |
| Cut from the 450,054-character history | nothing (`omittedChars` 0) |

The old budget would have cut this history; the early size kept it whole.

### No compaction

No compaction `tool_call`, no `vibe-compaction` record, no `vibeCompacted` diagnostic and no Pi
compaction event. The highest reading was 107,197 of 200,000. **A Vibe compaction was not
provoked**, so ADR-0035's raise and ADR-0036's brake were not exercised with the real process.

### The kill

- Error records: 0 before the kill, exactly 1 after it:
  `vibe-child-error`, `vibe-acp exited unexpectedly (code null, signal SIGKILL)`.
- One UI notification with the same text, prefixed `pi-mistral-bridge: `.
- The assistant message ended with `stopReason: error`, `errorMessage: ACP connection closed`,
  and kept the text received so far.
- Pi was then shut down by closing its stdin: exit code 0, no further record, nothing on stderr.
- 2 `vibe-acp` processes were started (discovery and the session); none of them and none of the
  2 guard processes was left. `vibe-acp` had no child processes at the time of the kill.

## Observations

- **Pi's message does not name the signal.** It is the raw `ACP connection closed`; only the
  record and the notification name the cause. This is the known remainder in the release plan
  (the pipe closes before the exit event), seen here with the guard in between.
- **The killed turn counts the previous call twice in Pi's totals.** Its `message.usage` repeats
  prompt 2's, because Vibe sent only unchanged counter snapshots and the bridge keeps the last
  step for those. `get_session_stats`: input 107,514, cacheRead 214,016, output 29, total
  321,559; Vibe's cumulative total was 214,362, the difference being 107,197. `billed` is
  correctly 0 and `cost` is zero. The same code path is in v0.5.1 and is pinned by a unit test
  ("a prompt whose only usage_update repeats the previous snapshot"). Nothing was changed.
- On prompts 1 and 2 `billed` equals the counter growth, and on prompt 2 also `message.usage`.
- The session file carries `mistral-bridge.request` on all 3 assistant messages of this run.

## Scope and limits

- The keyword alone would not prove an uncut history: a cut keeps the first message in front.
  The evidence for that is `omittedChars` 0 and `sentChars` above the history's size.
- The cut itself was not exercised.
- The process was killed behind the guard, not as the bridge's direct child.
- Not covered: a Vibe compaction, Pi tools (no tool round trip, no `tool-results` flow),
  AskVibe, thinking levels other than `off`, a user abort, model switch, dead turn, a signal
  shutdown of Pi, TUI (the notification was observed over RPC).
- No credential, real prompt, session id or owner-machine path is recorded here.
