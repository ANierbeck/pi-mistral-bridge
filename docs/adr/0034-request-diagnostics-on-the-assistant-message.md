# 0034 — Request diagnostics travel on the assistant message

## Status

Accepted (2026-12-26).

## Context

The router that picks models per request cannot see what a model switch costs on
this provider. A switch forces a rebuild (ADR-0007), and a rebuild may now send
much more history than before (ADR-0033). What Pi stores does not show it:

- Nothing on an assistant message says whether the turn was a delta, a
  tool-result delivery or a rebuild, or why (`decideFlow`, `src/session-map.ts`).
- `message.usage` holds the **last** model call of the message only
  (`src/provider.ts`, `usage` event). A message that covers several calls
  under-reports.
- A snapshot without new counters repeats the previous step (`repeatLastStep`,
  `src/acp-client.ts`), so a sum over messages can also count one call twice.
- After a shortened rebuild `totalTokens` holds the reading plus the omitted
  estimate (ADR-0033), and the two cannot be separated afterwards.

`AssistantMessage.diagnostics` exists for this kind of record
(`@earendil-works/pi-ai`, `utils/diagnostics`). Pi 1.11.0 stores the whole
message in the session file (`session-manager.js`, `appendMessage`), and its
bug report copies the diagnostics of every assistant message that has any into
`diagnostics.json` (`bug-report.js`, `collectBugReportDiagnostics`).

## Decision Drivers

- A consumer must be able to add up tokens over messages without double counts.
- No content: no prompts, tool arguments, results, paths or error texts
  (AGENTS.md §8, §15).
- No new file, format or cleanup to maintain.

## Options Considered

1. **Entry in `AssistantMessage.diagnostics`** — stored by Pi next to the
   message it describes; whether a proxying provider keeps it is up to that
   provider.
2. **Sidecar JSONL written by the bridge** — independent of proxies, but needs a
   correlation key, rotation and its own reader.
3. **The existing debug log** — off by default, holds the raw ACP wire with
   prompt content, one file set per process.

## Decision

Every assistant message of a started Vibe prompt carries one diagnostic:

```
{ type: 'mistral-bridge.request', timestamp, details }
```

`details`:

| Field | Meaning |
|---|---|
| `v` | Format version, `1` |
| `flow` | `delta`, `tool-results` or `rebuild` |
| `rebuildReason` | Only with `rebuild`: `new-session`, `model-switch`, `tools-changed`, `thinking-switch`, `system-prompt-changed`, `tool-batch-unanswered`, `history-diverged` (edit, compaction or fork), `after-abort`, `after-dead-turn`, `after-failure`, `tool-run-ended`, `session-unusable` |
| `sentChars` | Characters of text the bridge handed to Vibe for this message; images and the bridge's own "killed at budget" tool result are not counted |
| `omittedChars` | Characters a rebuild cut from the transcript, else `0` |
| `billed` | `{ input, output, cacheRead }`: growth of Vibe's counters since the previous message of the same ACP session, uncapped; `input` excludes the cached tokens, which are in `cacheRead` |
| `contextReading` | Vibe's context reading without the omitted estimate; absent while unknown |
| `omittedTokens` | The estimate ADR-0033 adds to `usage.totalTokens` |

`billed`, `contextReading` and `omittedTokens` are added by the second step of
the implementation plan; a message recorded by the first step alone does not
carry them.

The diagnostic is written regardless of `debug`. `billed` is the figure to sum
for cost; `usage` keeps its meaning (ADR-0026, ADR-0033). A `usage` with a
non-zero `totalTokens` next to an all-zero `billed` is a repeated step, or a
prompt that streamed no `usage_update` whose response added nothing to
`billed` (see Consequences).

`after-abort`, `after-dead-turn` and `after-failure` mean the previous turn left
the session unusable, or (`after-failure`) failed without doing so: Pi's retry
drops the failed message and the history no longer matches. `tool-run-ended`
means Vibe's turn ended while Pi was still running its tools, for example after
the pre-emptive tool timeout (ADR-0006). `history-diverged` is every other
difference from what Vibe has seen: an edit, a compaction, a fork, or turns that
another provider served in between (a router switching away and back).
`model-switch` only covers a switch between two models of the bridge.

Consumers must ignore unknown fields and unknown `rebuildReason` values. A
change that alters the meaning of a field raises `v`.

## Consequences

- Rebuild frequency, cause and token cost can be measured from session files.
- A dirty session is reported as `after-abort`, `after-dead-turn` or
  `after-failure` even if the model, the tool set, the thinking level or the
  system prompt changed at the same time, so switches can be undercounted.
  Where the session is not dirty, `after-failure` and `tool-run-ended` only
  replace `history-diverged`: a switch is then still named, but an edit or
  another provider's turns that came after that turn are not told apart.
- `billed` attributes by arrival: counters that arrive after a turn parked on a
  tool batch count for the next message. The sum per ACP session is right.
  Counters that arrive after a session's last message are not reported.
- `billed` keeps its own cumulative counter baseline, separate from the one
  behind `usage`. A prompt that streamed no counters feeds its response usage
  into `billed` only if it is the session's first prompt and nothing has been
  counted yet (no snapshot, or an all-zero one): a first prompt's response is
  cumulative from zero in every measured version. Any later response adds
  nothing, even after a first response without a `usage` object: on vibe-acp
  3.2.3 a 2nd+ prompt's response is the per-prompt delta (research note
  section 5), and storing it as a baseline would inflate the next snapshot's
  growth. The next `usage_update`'s cumulative counters cover that growth; if
  none ever arrives, it is not reported, like counters after a session's last
  message.
- A message that fails before its prompt starts carries no diagnostic.
- Every bridge message now appears in Pi's bug-report bundle. The fields are
  numbers and fixed categories only.
- Whether the diagnostic survives the router's stream proxy is **not verified**.
  If it does not and the router cannot keep it, a sidecar needs a new ADR.
