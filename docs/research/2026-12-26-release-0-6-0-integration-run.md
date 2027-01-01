# Release 0.6.0 integration run against vibe-acp 3.2.3

Date: 2026-12-26 · Owner-approved budget: at most 3 prompts on `mistral-vibe-cli-latest`.

Release candidate: 4187629 (`main`), the already built `dist/index.js`, not rebuilt for the run.
Versions: vibe-acp 3.2.3, Pi 1.11.0, package version 0.5.1 (not yet bumped).
Bundled `@agentclientprotocol/sdk`: the lockfile at `4187629` resolves 2.15.0;
the actual installed `node_modules` tree was not recorded.
Command: `MB_EXTENSION=<checkout>/dist/index.js MISTRAL_BRIDGE_IT=1 npx tsx spikes/release-0-6-0-integration-run.ts real`
Result: PASS. Actually sent: **2 prompts**, no retries; the third (reserve) was not used.

The count was taken three ways and agreed: 2 `session/prompt` lines in the bridge's debug log,
2 lines forwarded by the guard, ledger value 2.

## Setup

- Real Pi in RPC mode; temporary agent dir and working dir; only the bridge extension loaded;
  no tools (`--no-tools`), no skills or context files, AskVibe off, thinking level `off`.
- Pi auto-compaction, auto-retry and cache warming off; bridge `debug: true`.
- `vibeAcpPath` pointed at `spikes/vibe-acp-prompt-guard.mjs`, a stdio pass-through that drops
  a `session/prompt` the driver did not allow, the dead-turn corrective prompt, a prompt on
  another model and anything above 3 in total. It dropped nothing in the real run.
- Synthetic session: 12 messages, 300,054 characters of generated note sentences, one keyword
  (`QUILLONADE-4827`) in the oldest message.

Offline check before the first prompt (mode `dry`, 0 prompts sent): the only listed provider was
`mistral-bridge` (no builtin `mistral` model), the selected model was
`mistral-bridge/mistral-vibe-cli-latest`, the ACP session ran `mistral-medium-3.5`
(`mistral-vibe-cli-latest`), auto-compaction was off, and the dropped prompt was attempted once.

## Results

| Item | Prompt 1 | Prompt 2 |
|---|---|---|
| Pi `stopReason` / ACP `stopReason` | `stop` / `end_turn` | `stop` / `end_turn` |
| `flow` | `rebuild` (`new-session`) | `delta` |
| `sentChars` | 303,766 | 88 |
| `omittedChars` / `omittedTokens` | 0 / 0 | 0 / 0 |
| `billed` input / cacheRead / output | 73,932 / 256 / 11 | 238 / 73,984 / 9 |
| `contextReading` | 74,199 | 74,231 |
| `message.usage` input / cacheRead / output / totalTokens | 73,932 / 256 / 11 / 74,199 | 238 / 73,984 / 9 / 74,231 |
| Vibe counters after the prompt: prompt / completion / cached / total | 74,188 / 11 / 256 / 74,199 | 148,410 / 20 / 74,240 / 148,430 |
| Counter growth: prompt / completion / cached / total | 74,188 / 11 / 256 / 74,199 | 74,222 / 9 / 73,984 / 74,231 |
| Response usage: input / output / cachedRead / total | 74,188 / 11 / 256 / 74,199 | 74,222 / 9 / 73,984 / 74,231 |
| Wire time, prompt to response | 22.7 s | 1.4 s |
| Reply | the keyword | the keyword in lower case |

- `billed` equals the counter growth on both prompts (`input` = prompt growth minus cached
  growth). On the 2nd prompt it also equals `message.usage`.
- The response usage of the 2nd prompt is the per-prompt delta, not the cumulative counter,
  as measured earlier for 3.2.3.
- `get_session_stats`: input 74,170, cacheRead 74,240, output 20, total 148,430, equal to the
  sum of both messages and to Vibe's cumulative total.
- Vibe reported size 200,000. The bridge's window for the model was 128,000 before the first
  prompt and 200,000 in the temporary model store afterwards.
- No compaction, no tool call, no error record, no UI notification, nothing on Pi's stderr.
- The session file carries `mistral-bridge.request` on both assistant messages written in this
  run. The 6 synthetic history messages have none.
- 2 `vibe-acp` processes were started (discovery and the session); none was left running.

## Scope and limits

- The keyword alone would not prove an uncut history: a cut keeps the first message in front.
  The evidence for that is `omittedChars` 0.
- The history was 300,000 characters, above the old 200,000 cap. The budget before the first
  reading is 315,700 characters, so the cut itself was not exercised.
- Not covered: Pi tools (no tool round trip, no `tool-results` flow), AskVibe, thinking levels
  other than `off`, abort, model switch, compaction, dead turn, TUI.
- Observed in the offline check, not investigated: when the guard killed `vibe-acp` under a
  running prompt, the assistant message ended with `error` (`ACP connection closed`), but no
  record appeared in `errors-<pid>.jsonl`.
- No credential, real prompt, session id or owner-machine path is recorded here.
