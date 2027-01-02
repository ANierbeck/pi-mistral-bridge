# pi-mistral-bridge

## What this is — and what it is not

**What it is.** A [Pi](https://github.com/earendil-works/pi) extension that
lets you use your **Mistral Vibe subscription models inside Pi** by driving
**your own installed `vibe-acp`** over the Agent Client Protocol (ACP). Pi owns
the agent loop and the tools; every tool call Vibe makes is executed by Pi (except the read-only
`read_file` builtin, [ADR-0011](docs/adr/0011-provider-mode-read-file-builtin.md)).
Usage bills against your **Vibe allowance**, not the API allowance: Mistral
accepts "Mistral harnesses via ACP with third-party tools", and the announced
billing change from 2026-12-01 moves usage of third-party harnesses that do
not go through a Mistral harness onto the API allowance — this bridge keeps
you on the Vibe allowance because it drives Vibe itself.

The bridge-provider pattern — an external agent exposed as a Pi model
provider — is modelled on
[pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) (see
Acknowledgments).

**What it is not.**

- **Not a Mistral API-key client** — it never calls the Mistral HTTP API
  directly and never spoofs a client identity.
- **Not a Vibe credential store** — it never reads, copies or forwards
  anything under `~/.vibe/`; authentication is Vibe's own business
  (`vibe-acp --setup`). In the ACP `initialize` handshake the bridge
  identifies itself honestly as `pi-mistral-bridge` with its real version.
- **Not a patch of Vibe** — it talks to `vibe-acp` over ACP and configures it
  through `VIBE_*` environment variables; it passes no command-line arguments.
- **Not a replacement for the Vibe CLI** — run `vibe` yourself as usual.

**Why it works.** `vibe-acp` speaks ACP natively (verified against
`vibe-acp` 3.1.4, 3.2.1, 3.2.3 and — by source inspection and unit tests only,
no live session — 3.2.10): the bridge spawns one `vibe-acp` process per model
(`VIBE_ACTIVE_MODEL`), and the tool calls Vibe makes are parked and executed
by Pi through a loopback-only MCP bridge (`127.0.0.1` only, one random port
and bearer token per ACP session).

It has two modes:

- **Provider mode** — the models your `vibe-acp` reports appear in Pi's model
  picker under a dedicated provider (default `mistral-bridge`); Pi owns the
  agent loop and every tool call is executed by Pi (except the read-only
  `read_file` builtin, [ADR-0011](docs/adr/0011-provider-mode-read-file-builtin.md)).
- **AskVibe mode** — a Pi tool (`ask_vibe`) that delegates a self-contained
  task to Vibe as a sub-agent with Vibe's own tools.

**Always address bridge models as `mistral-bridge/<apiModelId>`.** Pi already
has a builtin `mistral` provider (a plain HTTP API client keyed by a Mistral
API key). The bridge registers its **own** provider (default name
`mistral-bridge`, configurable via `providerName`), so `mistral/<id>` resolves
to Pi's builtin HTTP provider — **not** to this bridge. Use
`mistral-bridge/<apiModelId>` everywhere (`--model`, `/model`, `pi -p`, …).

**Not affiliated with Mistral.** This is an independent bridge.

## Requirements

- [Pi](https://github.com/earendil-works/pi) (the `pi` coding agent) with its
  extension API, Node.js >= 22.19.
- The official Mistral Vibe CLI installed and signed in:
  `uv tool install mistral-vibe` (or your preferred installer), then
  `vibe-acp --setup` to authenticate. The bridge spawns `vibe-acp` from your
  `PATH` by default.

## Install

From npm:

```bash
pi install npm:@anierbeck/pi-mistral-bridge
```

Or from a local checkout:

```bash
# run from the directory that CONTAINS the checkout
npm ci --prefix pi-mistral-bridge
npm run build --prefix pi-mistral-bridge
pi install ./pi-mistral-bridge   # or an absolute path to the checkout
```

Restart or `/reload` Pi afterwards.

## Quick start

1. Start Pi. The provider `mistral-bridge` offers exactly the models your
   `vibe-acp` reports for your account (discovered from Vibe, never hardcoded,
   and refreshed in the background). The first start discovers them once; Pi
   keeps the list in its own model store, so every later start serves it at
   once and does not wait for `vibe-acp` (`modelCache`, default on).
2. Select a `mistral-bridge/<apiModelId>` model and chat as usual — Pi runs the
   agent loop. (Do not use `mistral/<id>`: that is Pi's builtin HTTP provider,
   not this bridge — see the warning above.)
3. To delegate a task to Vibe itself, ask the agent to use the `ask_vibe` tool
   (for example: "use ask_vibe to …"). `ask_vibe` is a tool only — there is no
   slash command for it.

## Commands

Two slash commands make the bridge's state readable inside Pi:

| Command | What it does |
| --- | --- |
| `/mistral-bridge.doctor` | One sanitized report: provider name, `vibe-acp` command, which config files exist (global and project), the effective timeouts plus the `ask_vibe` and debug state, the registered models with their Vibe aliases, where the list came from (Pi's stored snapshot or a live discovery, with its age), the `vibe-acp` version, the last discovery outcome, and a remediation hint when something is wrong. `heartbeatIntervalMs` and `providerAllowedReadPaths` are not included. Never prints tokens or prompt content. |
| `/mistral-bridge.models [refresh]` | Lists the registered models with their aliases; `refresh` runs a fresh discovery first (the same code path as the background refresh). |

Errors (not warnings) are shown through Pi's UI (`ui.notify`) once a session
is running, so they appear in the transcript; warnings go to the error log
only. Nothing is written to stderr on the runtime path. Repeated errors of
one category are rate-limited to one notification per minute per category, and
the notified message carries the running total (`(N occurrences)`); the error
log records every event unsuffixed. Warning categories include
`provider-tool-set-changed`, `provider-no-tools`, `usage-implausible` and
`vibe-compaction`. TUI and RPC modes show command output through `ui.notify`.
In print/json mode (`hasUI: false`) the bridge writes it to standard output;
Pi redirects that in these modes, so it appears on **stderr**.

## The two modes

### Provider mode

The bridge registers a Pi provider (default name `mistral-bridge`) whose models
are the ones `vibe-acp` reports. For each Pi session it holds one ACP session
at a time to a per-model `vibe-acp` process whose only MCP server is the
bridge's own loopback MCP server. A history rebuild closes the session and
opens a new one. Each ACP session gets its own listener on `127.0.0.1`
only, on its own random port, requiring its own random bearer token, and
exposing the Pi session's current tools under the `pi__` prefix. A closed
session's port refuses connections.

When Vibe wants to call a Pi tool, the call is parked and surfaced to Pi as an
ordinary tool call; Pi executes it and the bridge resolves the parked call on
the next provider request, continuing the same ACP prompt. Vibe's own builtin
tools are gated off in provider mode via an env allowlist (`VIBE_ENABLED_TOOLS`)
with one exception: the read-only `read_file` builtin, which Vibe resolves
itself, so a model's file reads no longer fail with `tool_denied`. These reads
run inside Vibe and do not appear as Pi tool calls; shell, writes, edits and
processes stay denied;
Vibe's agent / subagent / self builtins are outside this gate
([ADR-0011](docs/adr/0011-provider-mode-read-file-builtin.md)). The bridge
answers Vibe's permission requests itself — `allow_once` when the request maps
to one of the bridge's own MCP tools (through the preceding `tool_call`
update or, for Vibe subagent tool calls that arrive with no preceding update,
through the tool call carried in the request itself — decided on the same
`_meta.tool_name` field, never the display title — issue #91),
or when it is a `read_file` builtin call
whose locations are all under `providerAllowedReadPaths` and none under the
fixed deny list ([ADR-0014](docs/adr/0014-provider-mode-read-path-allowlist.md),
[ADR-0016](docs/adr/0016-read-allowlist-limited-to-read-file-builtin.md)) and
whose raw path argument (`rawInput.filePath`) is one Python would open exactly
as spelled — no `~` home expansion and no leading or trailing whitespace, both
of which Vibe applies before opening the file while every reported location
keeps the raw spelling ([ADR-0044](docs/adr/0044-automatic-permission-answers-use-exact-option-ids.md),
amended 2027-01-01); a read with no verifiable raw argument fails closed.
When the recorded tool call and the request both carry a `filePath`, the two
must be identical, and the raw `filePath` itself must pass the allowlist (a
relative one is resolved against the session cwd and checked when the request
carries no locations).
`reject_once` (and a logged anomaly) otherwise. Auto-approve is never used in provider mode.

**Per-turn time budget.** Vibe enforces a hard 60 s per-turn budget on tool
calls and it is not configurable. The bridge therefore times Pi tools out
pre-emptively at 55 s (configurable, capped at 60 s) and answers with an
error result whose text is exactly `Pi tool did not finish within <n> ms
(Vibe enforces a 60 s per-turn budget)` (`<n>` = the configured
`toolPreTimeoutMs`); repeated identical calls within one turn are
de-duplicated by a deterministic request id (each new request from Pi, a prompt
or a delivery of tool results, starts a new turn), because Vibe may retry
timed-out calls and the server-side handler keeps running after a cancel.

**Policy note (honest risk).** Mistral states that use of Mistral harnesses
via ACP with third-party tools is accepted, but does not explicitly say whether
a session with Vibe's builtin tools disabled (all but the read-only
`read_file` and Vibe's agent / subagent / self builtins, which the gate does
not cover) qualifies. If Mistral narrows
that acceptance, provider mode may stop being permitted; the bridge will then
surface the errors instead of working around them, and AskVibe (below) is the
unambiguous mode. See
[ADR-0002](docs/adr/0002-provider-mode-pi-owns-the-agent-loop.md).

### AskVibe mode — the `ask_vibe` tool

`ask_vibe` delegates a self-contained task to Vibe as a sub-agent, with Vibe's
own tools enabled and no Pi MCP server. Parameters:

| Parameter  | Required | Description                                                                            |
| ---------- | -------- | -------------------------------------------------------------------------------------- |
| `question` | yes      | The full task for Vibe — put everything Vibe needs to know into it.                    |
| `mode`     | no       | `ask` (default), `plan`, or `edit`. Defaults to `askVibe.defaultMode` from the config. |

Each call runs on a fresh ephemeral ACP session on Vibe's default model. The
requested `mode` is validated against the modes the session actually advertises:
on `vibe-acp` >= 3.0 plan mode no longer exists, so `plan` falls back to `ask`
(and `edit` falls back `accept-edits` → `ask`); the effective mode is recorded
in the tool result. Vibe's permission requests are shown in Pi's UI; "Allow always" is
remembered for the current Pi session only (never sent to Vibe, not saved);
without a UI (print mode, subagents) requests are rejected, unless
`askVibe.autoApprove` is explicitly enabled (headless only; with a UI the dialog
is still shown). The tool result includes a summary of changed files.
Errors map like in provider mode, including the `Mistral Vibe quota exceeded`
prefix for quota errors. Calls are serialized (one sub-agent at a time), the
answer is cut at 20,000 characters, and no Pi transcript is sent — the prompt
is the `question` verbatim. See
[ADR-0004](docs/adr/0004-askvibe-agent-mode-and-permission-bridge.md).
Answers the bridge gives on its own (headless, session grant, "Allow always")
use exactly Vibe's `allow_once` or `reject_once` option, so they never select
the separate outside-workspace option (provider mode's allowlisted read is the
one exception, see ADR-0014 and
[ADR-0044](docs/adr/0044-automatic-permission-answers-use-exact-option-ids.md)).
A session grant does not cover a request without `allow_once` (`vibe-acp`
3.2.10: a file path outside the workspace): the dialog is shown and you can
still pick the offered option yourself. Without a UI such a request is answered
`reject_once`; a request offering no usable option is `cancelled`.

## Limitations

- **The very first start waits for one discovery.** Until Pi's model store
  holds a snapshot, Pi's own model setup waits for the first `vibe-acp`
  model-list discovery up to `startupDiscoveryTimeoutMs` (default 10 s); on
  timeout startup continues with a quiet warning and the models appear as soon
  as the discovery finishes. After that the list comes from Pi's store at
  once (a cached start) and is re-discovered in the background every
  `modelRefreshIntervalMs` (default 30 min) and in Pi's network refresh. A
  cached start knows no Vibe alias yet: the first turn waits for one live
  discovery (at most `discoveryTimeoutMs`) before it is routed, and a model
  Vibe no longer lists fails its turn with a hint to run
  `/mistral-bridge.models refresh`. The Vibe alias is never persisted.
- **Pi 1.10.0 or newer.** The model store and the `refreshModels` hook the
  bridge uses first shipped there; the peer range says so.
- **Provider mode has a hard per-turn time budget.** Vibe enforces a 60 s
  per-turn budget on tool calls and it is not configurable; the bridge
  pre-emptively times Pi tools out at 55 s (`toolPreTimeoutMs`) and answers
  with a "did not finish within `<n>` ms" result (see Provider mode above).
- **AskVibe `plan` mode no longer exists on `vibe-acp` >= 3.0** and falls
  back to `ask` (likewise `edit` falls back `accept-edits` → `ask`).
- **A dead turn gets one corrective prompt, then fails.** A response that
  imitates a tool call as plain text and calls nothing gets exactly one fixed
  corrective prompt in the same ACP session; after it the turn fails with a
  `mistral-bridge:` error unless the corrective response issues a Pi tool call
  or calls the `read_file` builtin (ADR-0010, ADR-0039). A request without Pi
  tools (Pi's compaction and branch summaries) has no tool to call: its
  corrective prompt asks for a plain-text answer, and the turn fails if that
  answer is empty or imitates again (ADR-0042). In the delivered
  message the dead response's text is replaced by the notice
  `mistral-bridge: removed text that wrote tool calls or results as plain text. Nothing in it was executed.`
  (ADR-0041); the text is still visible while it streams, and a client that
  builds its output from the deltas (JSON, RPC) keeps it. The detector can
  flag a legitimate answer, for example one that quotes a `[bridge record]`
  line; its text is then removed from the session too. A turn that is aborted
  or fails while the response is still streaming is not checked and keeps its
  text. The
  dead response's blocks are recorded in a content-free
  `mistral-bridge.dead-turn` diagnostic and left out of rebuild transcripts.
- **Pi thinking levels come from what Vibe reports.** The levels Pi offers for
  a `mistral-bridge` model are the ones Vibe reports on the model's config
  option (`_meta.thinking_levels`, vibe-acp 3.2.0+); a model whose list is
  empty (or holds only `off`) offers no thinking-level choice. When the option
  carries no list at all (older `vibe-acp`), whether the model counts as a
  reasoning model comes from Pi's builtin registry entry with the same model id
  (without one it does not). Pi may then show its standard levels, but the
  bridge passes none of them to Vibe, which keeps its own default (ADR-0024).
- **Thinking-level turns assume Vibe's default provider.** A turn that runs at
  a Pi-chosen thinking level starts its `vibe-acp` process with a
  `VIBE_MODELS` entry that names Vibe's built-in `mistral` provider
  (ADR-0024). A catalog alias that your own Vibe TOML maps to another
  provider runs under `mistral` inside the bridge's process, so its provider
  mapping is not used for those turns. Turns without a thinking-level
  override are not affected. Not verified against such a configuration; see ADR-0024.
- **Thinking levels other than `off` have only limited evidence on `vibe-acp`
  3.2.x.** Small paid runs on 3.2.1 and 3.2.3 covered plain turns, one tool call
  and the usage reading (see "Verified against" below); the 3.2.1 run requested
  no level other than `off`. On 3.2.0, thinking output was observed at `low` and
  `max` ([thinking-levels research](docs/research/2026-12-02-thinking-levels.md)).
  On 3.2.3, a replay format comparison ran at `high`
  ([comparison run](docs/research/2026-12-27-transcript-format-comparison.md))
  and the release 0.6.1 run at `low`
  ([0.6.1 run](docs/research/2026-12-28-release-0-6-1-integration-run.md));
  neither set out to verify thinking behaviour.
  Vibe 3.2 rejects `permission = "allow"` in `~/.vibe/config.toml` (`[tools.*]`
  accepts `always`, `never` or `ask`) and then fails `session/new` with error
  `-31002`; no models appear until the value is fixed.
- **A large rebuild can be expensive.** A rebuild sends Pi's history again, up
  to a cap computed from a window: the context size Vibe reported for the new
  session (its compaction threshold), or the model's context window when it
  reported none. That window is limited by the one Pi's builtin registry lists
  for the same model id and by 400,000 tokens (ADR-0033, ADR-0035). So a
  rebuild can cost considerably more tokens than up to 0.5.1. When the history
  does not fit the cap, `usage.totalTokens` includes an estimate for the part
  that was cut (four characters per token).
- **When Vibe compacts on its own, the context reading is not a measurement.**
  Vibe replaces its history with a summary once a prompt is over its threshold.
  From then until the ACP session is rebuilt, `usage.totalTokens` reports a full
  context (at least the model's window), so that Pi compacts and the next
  rebuild brings both back to one history; Pi's footer shows a full context for
  that stretch. The turn that ran on Vibe's summary is not repeated. With Pi's
  auto-compaction disabled nothing compacts; a `vibe-compaction` warning in the
  error log remains (ADR-0035). If Pi finds nothing to compact (the history is
  within its `keepRecentTokens`), the full reading stays until the history has
  grown enough for Pi to compact or the ACP session is rebuilt for another
  reason. Pi ignores the usage of an aborted or failed message, so the raised
  reading acts only through a message that ends normally; without one before the
  next rebuild (for example a compaction between two prompts, then a model
  switch) Pi never sees it. The next bullet is a further exception. Tested
  against the in-process fake agent only, not with a real `vibe-acp` compaction.
- **After a compacted session, the next session's first prompt does not make Pi
  compact.** The rule asks only whether Vibe compacted the ACP session that the
  rebuild replaced, not whether Pi saw the raised reading or compacted: it also
  applies after an abort, a failed prompt, a crash of `vibe-acp`, a second dead
  turn, or a compaction between two prompts followed by a rebuild. During the
  new session's first prompt, its tool steps and the retry of a dead turn
  included, a compaction does not raise the reading; a `vibe-compaction` warning
  says so (ADR-0036). That session then runs on Vibe's summary while Pi keeps
  its own history, and not only for that prompt: the two differ until a later
  compaction of that session raises the reading or until the next rebuild.
- **Repeated compaction can still cost quota.** A compaction in a later prompt
  of such a session raises the reading, and so does one after a rebuild of a
  session that was not compacted, for example when its first prompt was aborted
  before Vibe compacted. A forced compaction can also repeat without user input,
  in two narrow cases:
  - A model router that picks a model per request switches between two tool
    steps from model A to a model B with a larger compaction threshold and back.
    B's session does not compact, so A's next session is not held back and its
    compaction makes Pi compact once more.
  - A session that would be held back fails before Vibe compacted it, and Pi
    retries on its own. The retry's session is not held back.

  Each such cycle pays for Vibe's compaction, Pi's summary and another rebuild
  (ADR-0035, ADR-0036).

## Diagnostics

Every assistant message of a started prompt carries one content-free
diagnostic entry `mistral-bridge.request` (ADR-0034) in the message's
`diagnostics` array — numbers and fixed categories only, never prompt or tool
content. A message that fails before its prompt starts carries none. Pi stores
the entry in the session file next to the message and copies it into bug
reports. `details`:

| Field | Meaning |
|---|---|
| `v` | Format version, `1` |
| `flow` | `delta`, `tool-results` or `rebuild` |
| `rebuildReason` | Only with `rebuild`: why the ACP session was rebuilt (`new-session`, `model-switch`, `tools-changed`, `thinking-switch`, `system-prompt-changed`, `tool-batch-unanswered`, `history-diverged`, `after-abort`, `after-dead-turn`, `after-failure`, `tool-run-ended`, `session-unusable`) |
| `sentChars` | Characters of text the bridge handed to Vibe for this message; images and the bridge's own "killed at budget" tool result are not counted |
| `omittedChars` | Characters a rebuild cut from the transcript, else `0` |
| `billed` | `{ input, output, cacheRead }`: growth of Vibe's counters since the previous message of the same ACP session, uncapped — the figure to sum for cost. `input` excludes the cached tokens; they are in `cacheRead` |
| `contextReading` | Vibe's context reading without the omitted estimate; absent while unknown |
| `omittedTokens` | The estimate for what a rebuild cut, else `0` (ADR-0033). Added to `usage.totalTokens` only when that is non-zero; recorded here also when `totalTokens` is `0` (unknown) and nothing was added |
| `vibeCompacted` | `true` when Vibe compacted the ACP session: a non-zero `usage.totalTokens` is then raised to a full context (ADR-0035), except in the first prompt after a compacted session (ADR-0036, see "Limitations"), while `contextReading` stays Vibe's value. Absent otherwise |

`after-failure` also names the rebuild of Pi's retry after a failed turn (quota,
authentication or protocol error), and `tool-run-ended` the one after Vibe ended
its turn while Pi was still running the tools, for example past the pre-emptive
tool timeout. `history-diverged` covers every other difference: an edit,
compaction or fork, and turns that another provider served in between (a router
switching away and back). While a tool batch is waiting for its results, such a
difference is reported as `tool-batch-unanswered` instead, for example when Pi
compacts between two tool steps. The `after-failure` and `tool-run-ended`
labels last until the next bridge turn ends or the session is rebuilt, so an
edit or another provider's turns right after such a turn are reported under that label. An
`after-*` rebuild of a session left unusable (by
an abort, a crash or a dead turn) also hides a model, tool-set or thinking
switch made at the same time.

Consumers must ignore unknown fields and unknown `rebuildReason` values; a
change that alters the meaning of a field raises `v`. A message whose `billed`
is all zero saw no counter growth: Vibe repeated its counters, the message
(typically a `toolUse` one) was delivered before its counters arrived (they
then count for the next message), or the prompt streamed none and its response
added nothing to `billed` (only the response of a session's first prompt can).
Its `usage.input`, `usage.output` and `usage.cacheRead` are `0`, so that Pi's
session totals do not count an earlier model call again. `usage.totalTokens` is
left as it is: the context reading, or `0` if none reached the message
(ADR-0038). Pi's footer takes its cache-hit figure (`CH%`) from the latest
assistant message, so it is not shown while that message is such a one (read in
pi 1.12.0). Summing `billed` over the messages of one ACP session never
double-counts.

`billed` is not complete in every case. Counters that arrive while a turn is
parked on a tool batch count for the next message of the same ACP session.
Counters not yet reported in `billed` when that session is closed are lost,
for example on a rebuild after `tool-run-ended`, on a model switch or on
steering.

Known limitation: `message.usage` (not `billed`) can be too high after a prompt
that streamed no counters. vibe-acp 3.2.3 answers a 2nd+ prompt of a session
with that prompt's delta and the bridge compares it as a cumulative counter.
That prompt's own message reports no `input`, `output` or `cacheRead` (see
above), but the next message then counts part of the earlier usage again
(`input` and `cacheRead` stay capped at the context reading, `output` does
not). No such prompt occurred in the checked sample.

## Configuration

The bridge reads two JSON files; the project file overrides the global one
key by key, except for security-sensitive keys (see Trust model below):

- `~/.pi/agent/mistral-bridge.json` — global (user-level)
- `.pi/mistral-bridge.json` — project-level, read from Pi's working directory when the extension loads (no upward search)

If you move Pi's agent directory (`PI_CODING_AGENT_DIR` or `--agent-dir`), the
bridge follows: the global config, the logs and the provider read allow- and
deny-lists all use that directory wherever this document says `~/.pi/agent`
(ADR-0029).

All keys are optional. Unknown keys produce a warning record in the error log (ADR-0013) and are
ignored; invalid values are a hard error that names the file and the key.

**Trust model.** The project file is repository-controlled input: it may set
non-sensitive keys, but **not** security-sensitive ones. `vibeAcpPath`
(spawned as a program), `providerAllowedReadPaths` (widens provider-mode
file reads), `askVibe.autoApprove` (answers Vibe permission requests
headless) and `debug` (persists full prompts and tool inputs/outputs to the
debug log under your home directory) are honoured **only from the global
file**. `askVibe.defaultMode` may be set from the project file only to
**tighten** it (e.g. `edit` → `ask`), never to loosen it (ADR-0022). A key
ignored in the project file produces a warning record of the form
`project config key "<key>" ignored (<reason>): <path>`, naming the key and the
project file path, never the value. `<reason>` is `global-only, ADR-0020` for
the global-only keys and `project may only tighten, ADR-0022` for an
`askVibe.defaultMode` that would loosen the mode. **The warning is written to the error log only
(`~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl`, category
`config-project-key-ignored`); it is not shown in Pi's UI.** If a project
setting seems to have no effect, look there. If you used `debug` per project,
move it to `~/.pi/agent/mistral-bridge.json`. See
[ADR-0020](docs/adr/0020-project-config-cannot-set-sensitive-keys.md) and
[ADR-0021](docs/adr/0021-debug-is-a-global-only-config-key.md).

| Key                     | Default       | What it does                                                                                                                                                              |
| ----------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vibeAcpPath`           | `"vibe-acp"`  | Command or path used to spawn the `vibe-acp` process. **Global file only** (ADR-0020); a project file setting it is ignored with a warning.                                |
| `providerName`          | `"mistral-bridge"` | Name of the Pi provider the bridge registers. Must not collide with Pi's builtin providers or `mistral` (checked at runtime against pi-ai's builtin catalog); in that case the bridge registers nothing and reports an error (`provider-name-collision`). A name already used by `models.json` or another extension is **not** detected — the bridge would replace that provider's model list. |
| `askVibe.enabled`       | `true`        | Whether the `ask_vibe` tool is registered.                                                                                                                                |
| `askVibe.defaultMode`   | `"ask"`       | Default `mode` for `ask_vibe`: one of `ask`, `plan`, `edit`.                                                                                                               |
| `askVibe.autoApprove`   | `false`       | Without a UI (print mode, subagents), answer Vibe permission requests `allow_once` instead of rejecting them; a request that offers no `allow_once` (`vibe-acp` 3.2.10: a file path outside the workspace) is still rejected. With a UI the dialog is still shown; the flag is only read headless. Off by default. **Global file only** (ADR-0020); a project file setting it is ignored with a warning. |
| `debug`                 | `false`       | Write a JSONL debug log of the raw ACP traffic to `~/.pi/agent/logs/mistral-bridge/`. Authorization and cookie values, Bearer and Basic credentials, `token`/`secret`/`password`/`api_key` assignments and properties (also compound names such as `client_secret`), URL credentials and `sk-` keys are redacted on a best-effort basis (see [Security notes](#security-notes)); any other secret is logged as it is, so check a log before sharing it. Off by default. **Global file only** (ADR-0021); a project file setting it is ignored with a warning in the error log (not shown in the UI). |
| `processIdleTimeoutMs`  | `600000`      | Idle `vibe-acp` processes in the per-model pool are reaped after this many milliseconds.                                                                                   |
| `toolPreTimeoutMs`      | `55000`       | Pre-emptive timeout for Pi tools executed in provider mode. Must not exceed `60000` (Vibe's hard per-turn budget); larger values are a config error.                        |
| `abortWatchdogMs`       | `5000`        | After an abort (`session/cancel`), a prompt still unresolved after this many milliseconds kills the `vibe-acp` child and marks the session for rebuild.                   |
| `heartbeatIntervalMs`   | `60000`       | While a Vibe tool call is in progress (e.g. the `self.wait` builtin, silent for up to 240 s), the provider stream emits an empty-delta heartbeat event every this many milliseconds so downstream inactivity detectors do not abort healthy turns. If the tool call is the first thing in the turn (no text or thinking block open yet), the first beat opens a thinking block with one visible line, "Vibe tool call still running; keeping the stream alive." (ADR-0031). With `debug` on, every beat and that indicator are recorded content-free as `ev: "heartbeat"` entries in `mcp-bridge-<pid>.jsonl`, linked to the session's `vibe-acp-*` log by `acpSessionId`. `0` disables; values 1–999 ms are a config error (minimum 1000 ms). Silence with no tool call in progress (a stalled model stream) is never masked. |
| `discoveryTimeoutMs`    | `30000`       | Timeout for the short-lived discovery `vibe-acp` process that reads the model list at startup.                                                                             |
| `startupDiscoveryTimeoutMs` | `10000`   | How long Pi's model setup waits for the first model discovery when no stored snapshot exists yet, before startup continues anyway (quiet warning; the discovery keeps running in the background, so the models still appear once it finishes). Not used while a snapshot is served. |
| `modelCache`            | `true`        | ADR-0032: keep the discovered model list in Pi's own model store and serve it at startup without spawning `vibe-acp`. `false` ignores the stored snapshot, persists nothing and discovers on every start. |
| `modelRefreshIntervalMs`| `1800000`     | Background refresh interval for the model list; when the list changes, the provider is registered again with the same configuration so Pi serves and stores the new list. |
| `providerAllowedReadPaths` | `~/.pi/agent/skills`, `~/.pi/agent/npm` | ADR-0014: absolute or `~`-relative path prefixes that provider-mode read tool calls (`kind === "read"` from Vibe's `read_file` builtin only, ADR-0016; a missing or other tool name is rejected) may touch; all reported locations must be under an allowed prefix and none under a denied one. **Global file only** (ADR-0020); a project file setting it is ignored with a warning. An empty global array disables the read exception. A fixed deny list (Pi's `logs`, `sessions`, `mcp.json`, `auth.json`, `settings.json`, `models.json`, all of `~/.vibe` and an inherited `VIBE_HOME`) always wins for every read Vibe asks the bridge about (reads that need no permission are never seen by the bridge). Limitations (ADR-0015): locations must be absolute; comparison is normalized-lexical (`..` / `.` segments are resolved; symlinks and Unicode-normalization variants such as NFC/NFD are not); denied prefixes are compared case-insensitively (not NFC/NFD-folded), allowed prefixes case-sensitively (ADR-0017); a relative `VIBE_HOME` is not denied (the bridge cannot resolve it reliably; use an absolute or `~`-relative `VIBE_HOME`); the allowlist limits Vibe's own `read_file` only and is not a credential boundary against the model, because Pi's own tools stay unrestricted in provider mode (ADR-0002); widening the list is trusted owner input from the global file only (ADR-0020). |

Example:

```json
{
  "providerName": "mistral-bridge",
  "askVibe": { "enabled": true, "defaultMode": "ask", "autoApprove": false },
  "debug": false
}
```

The bridge never writes to Pi-owned files (`models.json`, `settings.json`) or
to anything under Vibe's own directory.

## Security notes

- Each MCP bridge scope (one per ACP session) listens on **loopback only**
  (`127.0.0.1`), on its own random port, and requires its own random bearer
  token on every request; every unauthorized request, another scope's token
  included, is answered 401. It serves only the tools of the Pi
  session it belongs to.
- In provider mode, **auto-approve is never used**; permission requests are
  answered immediately (`allow_once` for the bridge's own tools and for Vibe's
  `read_file` builtin when every location is under `providerAllowedReadPaths`
  and none under the fixed deny list, ADR-0014 / ADR-0016; `reject_once` plus a
  logged anomaly otherwise) — a pending request would make `session/cancel`
  hang. Options are matched by exact id, never by kind, and a request without
  the wanted one is answered `cancelled`
  ([ADR-0044](docs/adr/0044-automatic-permission-answers-use-exact-option-ids.md)).
  One exception: for a `read_file` call that the allowlist admits, the bridge
  also accepts `allow_once_outside_workspace`, which `vibe-acp` 3.2.10 offers
  instead of `allow_once` for a path outside the workspace. Locations carried by
  the permission request must pass the allowlist too, and the outside option is
  only accepted when the request carries them. An otherwise allowed request
  that is cancelled because no accepted option is offered also leaves a
  `permission-anomaly` error record
  ([ADR-0047](docs/adr/0047-missing-exact-option-anomaly-is-operator-visible.md)).
- `providerAllowedReadPaths` limits Vibe's own `read_file` builtin only. It is
  not a credential boundary against the model: Pi's own tools stay
  unrestricted in provider mode (ADR-0002).
- The environment inherited by the `vibe-acp` child is sanitized: every
  `VIBE_*` variable is dropped except `VIBE_HOME` (the user's own Vibe
  installation location), so an inherited `VIBE_*` setting cannot re-enable
  auto-approve or tool permissions behind the bridge's back.
- The bridge never reads, copies or forwards Vibe's credentials (API keys,
  OAuth tokens, keychain entries, auth files). It identifies itself honestly in
  the ACP handshake as `pi-mistral-bridge` with its real version.
- Debug logs are written only when `debug: true`, under
  `~/.pi/agent/logs/mistral-bridge/`. Redaction is best effort and uses the same
  patterns for debug logs, error records and diagnostics on screen: the values
  of textual `…authorization` and `Cookie`/`Set-Cookie` headers; `Bearer <token>`,
  `Bearer: <token>` and `Bearer "<token>"`; assignments (with `=`, `:` or an
  encoded `%3D`) of `token`, `secret`, `secret_key`, `secret_access_key`,
  `password`, `api_key`, `access_key`, `access_key_id` and `private_key`, also
  written with `-` or without a separator and behind a prefix (`client_secret`,
  `accessToken`, `AWS_SECRET_ACCESS_KEY`); PEM and PGP private key blocks, up to
  their END line or to the end of the text; the `value` of a name/value pair
  written as text (JSON or YAML), when the name is an upper-case variable name
  ending in `API_KEY`, `TOKEN`, `SECRET`, `SECRET_KEY`, `ACCESS_KEY`,
  `PRIVATE_KEY` or `PASSWORD`, or is `x-api-key`, and `value` follows directly; a
  quoted value is redacted up to its closing quote, or to the end of the line if
  there is none; `apikey x`, `api_key x` and `Basic x` when `x` looks like a key
  (at least 8 characters with a digit, `+`, `/`, `=` or a lower-case letter
  directly followed by an upper-case one); the part of a URL in front of the
  `@` (`scheme://<redacted>@host`), unless it holds a space, `"` or a raw `/`,
  `?` or `#` (a password with one of these is not recognised unless it is
  URL-encoded); and `sk-` keys. A string containing a textual
  name/value pair for one of those headers is redacted as a whole. Debug logs
  also redact the bridge's own MCP bearer tokens, the value of a property or
  name/value pair named `…authorization` or `…cookie`, and the string value of a
  property or name/value pair (headers, environment variables) whose name ends
  in one of the assignment names above (`{ api_key: "…" }`, `accessToken`;
  `progressToken`, `nextToken` and `pageToken` are kept). Other spellings of a
  credential (for example `token x`, a textual name/value pair with another name
  or with a field between name and `value`, a key block split over several
  strings, or `apikey` followed by a tab or line break in an
  error record, which drops those), and any other secret
  in a prompt, in tool input or output or in Vibe's stderr, are logged as they
  are, so check a log before sharing it. It can also redact more than the
  credential, for example the line after a header whose value is a single word
  or the rest of a line behind `token: "`. They hold
  full prompts and tool I/O, so the bridge creates
  its log files owner-only (mode `0600`) and a log directory it creates `0700`. A
  log file that already exists (for example created with a wider mode by an
  older version under the same name) is tightened to `0600` the first time
  this process appends to it; an existing directory is left as it is.
- Error records are always written, regardless of `debug`, to
  `~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl` (ADR-0013). They hold
  a time, a severity, a fixed category and a short sanitised message only —
  no prompts, tool arguments, tool results or payloads. Errors are also shown
  in Pi's UI (at most once per category per minute); warnings go to the file
  only. Nothing is written to stderr.
- All `vibe-acp` child processes are cleaned up on Pi session shutdown, on
  abort, and on extension reload — no orphaned processes.

## Verified against

- `vibe-acp` **3.2.10** (primary verification target, 2027-01-01): checked by
  source inspection of the permission surface
  ([note](docs/research/2027-01-01-vibe-3-2-10-permission-surface.md)) and by
  the unit suite against the in-process fake agent. **No real 3.2.10 session has
  been run yet**, so nothing is verified at runtime on it.
- `vibe-acp` **3.2.3**: the release integration
  runs for 0.4.0, 0.5.1, 0.6.0 and 0.6.1 ran against it (`docs/research/`).
  Each of these runs has an entry below with its note and what it did and did
  not cover. Behaviour of Vibe versions not listed here is unverified, apart
  from limited observations explicitly cited in this README and the linked
  research notes.
- `vibe-acp` **3.1.4** (base ACP surface; 2.25.8 also exercised) —
  evidence and wire traces in
  [docs/research/2026-11-24-vibe-acp-surface.md](docs/research/2026-11-24-vibe-acp-surface.md).
  The hard 60 s per-turn budget on tool calls was observed on this version
  (ADR-0006) and has not been re-measured on a later one.
- `vibe-acp` **3.2.1** (2026-12-07): `initialize` and `session/new` succeed and
  report each model's `_meta.thinking_levels` in the form the bridge reads
  (ADR-0024), so model discovery works. A paid run of 3 prompts on one model
  ([2026-12-07 run](docs/research/2026-12-07-vibe-3-2-1-paid-turn-run.md))
  passed: plain turns, one tool call over the MCP bridge, and `usage.totalTokens`
  equal to Vibe's context reading (ADR-0026). Not verified by this run: a
  thinking level other than `off`, aborts, parallel sessions and
  `_meta.lastTurnTotalTokens` (unit-tested only).
- `vibe-acp` **3.2.3** (2026-12-12): free ACP surface check (handshake,
  `session/new`, MCP wiring, no unauthorized requests) plus a paid run of 3
  prompts on one model (`devstral-small`,
  [alignment plan](docs/plans/2026-12-12-vibe-3-2-3-alignment.md)) passed:
  plain turns, one MCP-bridged tool call, per-step usage and the thinking-level
  list. The builtin-tool visibility research
  ([docs/research/2026-12-12-vibe-builtin-tool-visibility.md](docs/research/2026-12-12-vibe-builtin-tool-visibility.md))
  found the Rust builtin mapping byte-identical between 3.2.1 and 3.2.3.
  Not verified by this run: a thinking level other than `off`, aborts, parallel
  sessions and `_meta.lastTurnTotalTokens` (unit-tested only).
- `vibe-acp` **3.2.3** (2026-12-12): release 0.4.0 run
  ([run note](docs/research/2026-12-12-release-0-4-integration-run.md)): a free
  ACP surface check and 5 paid prompts on `devstral-small`, driven by scripts
  rather than a real Pi. Covered: turns through `MistralProvider`, the immediate
  `reject_once` for a `read_file` outside the allowed prefixes, headless
  authentication with a Mistral account sign-in and the `initialize`
  identification. Not covered: Pi tools (none were offered), a forced token
  refresh and the heartbeat. The live heartbeat check was inconclusive; the
  unit tests against the in-process fake ACP agent are separate unit evidence
  and do not make the live attempt conclusive.
- `vibe-acp` **3.2.3** (2026-12-23): release 0.5.1 run
  ([run note](docs/research/2026-12-23-release-0-5-1-integration-run.md)): 3
  prompts on `devstral-small`, a script driving the ACP process, model discovery
  and the MCP bridge directly, with one call of a synthetic tool. Not covered:
  `MistralProvider`, Pi's `refreshModels`, rebuild prompts (so the run is no
  evidence for the 0.5.1 behaviour fixes) and a thinking level other than `off`.
- `vibe-acp` **3.2.3** (2026-12-28): release 0.6.1 run
  ([run note](docs/research/2026-12-28-release-0-6-1-integration-run.md)) through
  a real Pi 1.12.0 in RPC mode, 6 prompts on one model at thinking level `low`:
  tool round trip, provoked dead turn, rebuild. Not covered: the dead-again path,
  an abort, a fabricated multi-block response, compaction, AskVibe, model switch
  and the TUI. The dead turn was provoked by asking for it, and thinking
  behaviour was not specifically verified.
- Pi **1.10.0** (2026-12-12): typecheck, unit suite, build, and loading the
  bundle in the Pi 1.10.0 CLI (`--list-models` shows the provider and its
  models). No turn was run inside Pi 1.10 yet; the paid run of the 3.2.3
  alignment (2026-12-12) used Pi 1.8.0.
- Pi **1.11.0** (2026-12-23): typecheck (source and test configs), unit suite,
  coverage run and build. At that date the bundle had not been loaded in the Pi
  1.11.0 CLI and no live turn had been run inside it; see the next entry.
- `vibe-acp` **3.2.3** with Pi **1.11.0** (2026-12-26): two paid runs on one
  model through the real Pi in RPC mode, on two 0.6.0 candidates.
  - The first
    ([first run](docs/research/2026-12-26-release-0-6-0-integration-run.md),
    2 prompts) passed on `4187629`: a rebuild of a synthetic history of about
    300,000 characters (above the old cap) that arrived uncut, a delta turn, and
    the `mistral-bridge.request` diagnostic with `billed` equal to the growth of
    Vibe's counters. That candidate did not yet contain the error record for an
    unexpected `vibe-acp` exit, the handling of a Vibe compaction (ADR-0035,
    ADR-0036) or the sizing of a rebuild by the context size Vibe reports.
  - The second
    ([second run](docs/research/2026-12-26-release-0-6-0-integration-run-2.md),
    3 prompts) passed on `b961a8c`: Vibe reported a size of 200,000 for the
    session before the `session/new` response, and a rebuild of a synthetic
    history of about 450,000 characters arrived uncut (the 128,000 window
    published until then would have cut it, computed from the code, not run);
    two delta turns, the second of them ended by a planned `SIGKILL` of
    `vibe-acp`, which left exactly one `vibe-child-error` record and one
    notification; no process was left after shutting Pi down. The killed
    message's `usage` repeated the previous one, so Pi's session totals counted
    that call twice (`billed` was 0) — since fixed by ADR-0038: such a message
    is now delivered with `usage.input`/`output`/`cacheRead` = 0 (verified
    against the fake ACP agent, not re-run on real `vibe-acp`).
  - Not exercised by either run: a real Vibe compaction (so ADR-0035's raised
    reading and ADR-0036 are tested against the fake agent only) and a rebuild
    that has to cut the history. Also not covered: Pi tools and the
    `tool-results` flow, AskVibe, thinking levels other than `off`, a user
    abort, model switch, dead turns, a signal shutdown of Pi and Pi's TUI.
- Pi **1.12.0** (2026-12-26): typecheck, unit suite, coverage run and build. The
  types the bridge imports from Pi are identical to 1.11.0. No CLI load or live
  turn was part of this check; the two 0.6.0 runs used Pi 1.11.0, and the later
  0.6.1 run went through Pi 1.12.0.
- Bundled `@agentclientprotocol/sdk` 2.16.1 (unit suite and build; the
  lockfile at `7c030c2` (0.4.0 run, 2026-12-12) resolves 2.13.2; the
  lockfile at `ce2a002` (3.2.3 alignment paid run, 2026-12-12) resolves
  2.12.1, and the lockfiles at the named commits of the 3.2.1, 0.5.1, both
  0.6.0, and 0.6.1 runs resolve 2.9.1 (3.2.1 run, `12c5ab8`) and 2.15.0
  (0.5.1 run, `e2c35a3`; both 0.6.0 runs, `4187629` and `b961a8c`; 0.6.1
  run, `a8b4b7b`) — the installed `node_modules` tree was not recorded for
  the 0.4.0 run, the alignment run or those other lockfile-only runs),
  `@modelcontextprotocol/sdk` 1.32.3, Node.js >= 22.19.

## Troubleshooting

- **Start here**: `/mistral-bridge.doctor` prints the resolved config paths,
  the effective knobs, the registered models and the last discovery outcome,
  so it distinguishes "Vibe is not signed in" from "wrong config" from
  "provider name collides" without reading logs.
- **No `mistral-bridge` models in the picker**, or a `model discovery failed` /
  `vibe-acp --setup` notification (also recorded in `errors-<pid>.jsonl`): Vibe is probably not signed in. Run
  `vibe-acp --setup`, then `/reload` in Pi.
- **Errors starting with `Mistral Vibe quota exceeded`**: Vibe surfaced a
  quota/429 or rate-limit error from Mistral (Vibe's ACP error code `-31001`
  or a matching message). Check your allowance in Vibe. In provider mode the
  bridge also reports the limit to Pi through the `onResponse` stream option
  as status `429` with empty headers — no `retry-after`, because Vibe exposes
  no reset time. A router that reads limits from the response then falls back
  to its own backoff.
- **Authentication errors** from the model: run `vibe-acp --setup` — the
  bridge never handles credentials itself.
- **Vibe's `read_file` is refused for a file in a temp directory** (`/tmp`,
  `/var/folders`; a `permission-anomaly` record): this is deliberate. In
  provider mode reads inside the working directory normally need no permission;
  for a read outside it Vibe asks, and the bridge allows it only under
  `providerAllowedReadPaths` (default `~/.pi/agent/skills` and
  `~/.pi/agent/npm`). Temp directories are not in the default because they can
  hold other programs' data. The model can read such a file with Pi's
  `pi__read` tool instead. To let Vibe's `read_file` read there, set
  `providerAllowedReadPaths` in the **global** `mistral-bridge.json` (a project
  file cannot, ADR-0020). The value replaces the default, so list the default
  directories too; the fixed deny list still wins for every read Vibe asks the
  bridge about (reads that need no permission are never seen by the bridge).
  Symlinks are not resolved, and on macOS `/tmp` and `/var` are links into
  `/private`, so list both spellings.
- **Config errors** name the file and key, e.g.
  `mistral-bridge.json at …: "toolPreTimeoutMs" must not exceed 60000 ms …`.
  Unknown keys only warn, as a record in `errors-<pid>.jsonl`
  (`mistral-bridge.json: unknown key "…" (ignored)`).
- **Error log**: `~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl` is
  always written, one JSON line per error or warning
  (`t`, `severity`, `category`, `message`, optional `counters`, `notified`).
  It contains no content and is separate from the debug logs.
- **Debugging**: set `"debug": true`, reproduce, then inspect the JSONL logs
  under `~/.pi/agent/logs/mistral-bridge/` (check them before sharing, see
  [Security notes](#security-notes)). Every file name
  carries the id of the Pi process that wrote it, so concurrent Pi processes
  never share a file: `mcp-bridge-<pid>.jsonl` (MCP bridge events),
  `model-discovery-<pid>.jsonl` (model discovery) and
  `vibe-acp-<alias>-<pid>-<n>.jsonl` (raw ACP traffic of the `<n>`-th
  `vibe-acp` process that Pi process spawned for `<alias>`).
  The bridge never deletes log files, so while `debug` is on the log
  directory grows with every Pi process; remove old files by hand.
  The bridge log (`mcp-bridge-<pid>.jsonl`) records request metadata only:
  client-supplied names (JSON-RPC method, tool name) are cut to 100
  characters, a JSON-RPC batch lists at most its first 20 methods (the true
  count is logged as `rpcCount`), a Pi tool name is cut the same way, and a request target is
  logged as its path only (no query string, and for an absolute-form target
  neither host nor userinfo), also cut to 100 characters. The `callId` in it is a plain SHA-256
  over the turn, the tool name and the tool arguments: it is **not a secret**
  (a guess at low-entropy arguments can be confirmed against it), which is one
  more reason the debug logs are owner-only and should be shared with care.
  An MCP request body over 4 MiB is answered `413`; a client that keeps
  sending after that is cut off after one second instead of being drained.

## Development

- Design: `docs/plans/` in the repository (not shipped in the npm tarball)
- Architecture decisions (ADRs): [docs/adr/](docs/adr/)
- Implementation plan (T1–T8): `docs/plans/2026-11-24-implementation.md` in the repository
- Spike evidence: `docs/research/2026-11-24-vibe-acp-surface.md` in the repository

Gates before every commit: `npm run typecheck`, `npm run lint`,
`npm run format:check`, `npx vitest run`, `npm run test:coverage`,
`npm run build`, `npm run secret-scan`.

### Try a local build without releasing

```bash
npm run build
pi -ne -e ./dist/index.js          # -ne: skip installed extensions (no duplicate provider)
```

`-ne` keeps the installed npm copy from loading next to the local build;
`-e` loads exactly the built `dist/index.js`. Add `--offline` and
`--list-models` for a quick check that needs no prompt. Check
`~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl` for bridge errors; they
are written even with `debug: false`.

## Contributing

Pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: one
problem per PR, a test that failed before the fix, the gates above, and an
honest statement of whether AI tools helped.

## Acknowledgments

Modelled on [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge)
(npm: [pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge)) by
Eli Dickinson — the bridge-provider pattern (external agent as a Pi model
provider) follows that project.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Version 0.1.0
was published under MIT; 0.1.1 and later are Apache-2.0.
