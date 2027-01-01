# Release 0.6.1 integration run against vibe-acp 3.2.3

Date: 2026-12-28 · Owner-approved budget: at most 10 prompts on `mistral-large-4-0`.

Release candidate: `a8b4b7b` (`main`), `dist/index.js` built from it
(SHA-256 `74ae5ed1c3cf86c331b565ca018755325797cbe26db58e55f98e15957cb4e00a`).
Versions: vibe-acp 3.2.3, Pi 1.12.0, package version 0.6.0 (not yet bumped).
Bundled `@agentclientprotocol/sdk`: the lockfile at `a8b4b7b` resolves 2.15.0;
the actual installed `node_modules` tree was not recorded.
Command: `MISTRAL_BRIDGE_IT=1 npx tsx spikes/release-0-6-1-integration-run.ts real`
Result: PASS. Actually sent: **6 prompts** (5 of the driver, 1 corrective prompt of the bridge),
none blocked, no retries. The guard's ledger, the bridge's writes and the methods sent to
`vibe-acp` all say 6.

## Setup

- Real Pi in RPC mode; temporary agent dir and working dir; only the bridge extension loaded;
  one tool (`ls`), no skills or context files, AskVibe off.
- Thinking level `low` (Pi adjusts `off` to what the model offers).
- Pi auto-compaction, auto-retry and cache warming off; bridge `debug: true`.
- `vibeAcpPath` pointed at `spikes/release-0-6-1-prompt-guard.mjs`, a stdio pass-through that
  forwards a `session/prompt` only on the expected model, below 10 in its ledger and when the
  driver allows it.
- All content synthetic.

## Results

| Step | Prompts | Bridge flow | Outcome |
|---|---|---|---|
| A: `ls` round trip | 1 | `rebuild` (`new-session`), then `tool-results` | `toolUse`, tool ran, `stop` |
| A2: follow-up | 1 | `delta` | `stop` |
| B: provoked dead turn | 2 | `delta`, then the corrective prompt | `error` (ADR-0039) |
| C: next prompt | 1 | `rebuild` (`after-dead-turn`, 4,868 characters) | `stop` |
| D: follow-up | 1 | `delta` | `stop` |

Dead turn (step B): the model was asked to write only `--- run_typescript ---`.

- The detector fired and exactly one corrective prompt was sent.
- The corrective response called no tool, so the turn ended with the ADR-0039 error.
- The delivered message held the ADR-0041 notice; the line was in no text block. It was still
  in a thinking block, which ADR-0041 leaves unchanged.
- The message carried the `mistral-bridge.dead-turn` diagnostic for its 5 blocks.
- The rebuild prompt of step C, checked on the wire, held neither the line nor the notice, did
  replay the user prompt of step B, and held one `[bridge record]` (the `ls` call of step A).

Totals (`get_session_stats`): input 17,862, output 243, cacheRead 32,256, total 50,361.
No error record, no UI notification, nothing on Pi's stderr. 2 `vibe-acp` processes were
started; none was left running.

## Incident while preparing the run

A first offline test of the guard had a wrong `PATH` and started the real `vibe-acp` instead of
the fake. It received `session/new` requests with incomplete parameters and no
`session/prompt`. Vibe reported that it was sending error events to Sentry. The test data was
synthetic. The test was repeated against the fake.

## Scope and limits

- One run, one model. The dead turn was provoked by asking for the line, not produced by the
  model on its own.
- Not covered: the dead-again path (second matched response), an abort, a fabricated multi-block
  response, compaction, AskVibe, model switch, TUI.
- `ls` is read-only but not restricted to the temporary directory; the model listed only the
  working directory.
- No credential, real prompt, session id or owner-machine path is recorded here.
