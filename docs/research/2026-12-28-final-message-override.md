# Spike: a final AssistantMessage that differs from the streamed deltas

Date: 2026-12-28. Base commit: `1a4f305`. Versions: `@earendil-works/pi-ai`,
`pi-agent-core`, `pi-coding-agent` and `pi-tui` 1.12.0. No `vibe-acp`, no
network.

## Question

When a response is dead (ADR-0010, ADR-0039), its fabricated text stays in the
delivered message. If the provider changes the content of the final message
(`done` or `error` event) after that text was already streamed as `text_delta`
events, who sees the changed content and who the streamed one?

## Method

`spikes/final-message-override.ts` (run: `npx tsx
spikes/final-message-override.ts`) drives a real `AgentSession` through Pi's
public API with a fake in-process provider, a temporary `HOME` and
`PI_CODING_AGENT_DIR`, and `fetch` disabled (0 calls attempted). Turn 1 streams
two text blocks, then the provider changes them. Variants:

- terminal event `done` or `error`, each with: a new message object; the same
  object with each text replaced; the same object with the notice in the first
  block and `''` in the second; the same object with both blocks spliced into
  one;
- the shared partial mutated mid-stream (block 0, before block 1 streams),
  with paced events and in one burst.

## Result

`error` behaved like `done`, and every way of changing the content behaved
alike, unless the table says otherwise.

| Consumer | Sees | Evidence |
|---|---|---|
| 1. Agent state and the next provider request | **changed** | observed |
| 2. Session file (`message_end` persistence) | **changed**; the streamed text occurs nowhere in the file | observed |
| 3. Compaction summarizer (`session.compact()`) | **changed** | observed |
| 4. TUI component (`AssistantMessageComponent`) after `message_end` | **changed** (streamed text while streaming) | observed, component only |
| 4. Interactive mode, including lines already scrolled away | **changed** | inferred |
| 5. Extension `message_end`, `session.subscribe` `message_end` | **changed** | observed |
| Extension `message_update`: `assistantMessageEvent.delta` | streamed | observed |
| Clients that accumulate deltas (JSON mode, RPC) until `message_end` | streamed | inferred |
| Print mode, text output (reads the agent state) | changed | inferred |

Where this comes from:

- The agent loop takes `response.result()`, which is the message of the
  terminal event, puts it in place of the partial and emits it as
  `message_end` (`pi-agent-core/dist/agent-loop.js:313-326`,
  `pi-ai/dist/utils/event-stream.js:91-100`).
- `AgentSession` emits to extensions, then to listeners, then persists
  `event.message` (`pi-coding-agent/dist/core/agent-session.js:857-873`).
- The summarizer gets the session entries' messages and serializes text blocks
  and tool calls (`core/compaction/compaction.js:637`,
  `core/compaction/utils.js:108-131`; `contentText` in
  `pi-ai/dist/utils/text.js` keeps only text blocks).
- Interactive mode re-renders the component from `event.message` at
  `message_end` (`modes/interactive/interactive-mode.js:3069-3083`). The main
  screen renderer redraws everything, scrollback included, when a changed line
  is above the viewport (`pi-tui/dist/tui-main-screen.js:323-325` and
  `486-489`).
- Print mode reads `state.messages`
  (`pi-coding-agent/dist/modes/print-mode.js:119`).

### Mutating the partial during the stream

Every event carries the same message object, and Pi's `message_update`
snapshot is a shallow copy (`agent-loop.js:309`), so blocks are shared. A
mutation is kept in the final message and everywhere downstream (observed).
Events that are still queued show the changed text in `message` although their
`delta` string is the streamed one (observed in the burst variant); how much of
the streamed text a listener ever sees in `message` depends on timing.

## Bridge state (point 6)

- **History digest (ADR-0003).** `digestMessages` covers text and thinking.
  `recordSentPrefix` receives the delivered object (`src/provider.ts:1671`,
  `1741`, `1817`, `1889`), so a change made before those calls gives the same
  digest as Pi's next request (observed for every variant). A change after
  them would read as `history-diverged`.
- **After a dead turn the flow is a rebuild anyway.** `handleDeadTurn` marks
  the session dirty, and `decideFlow` checks that first
  (`src/session-map.ts:166`). The digest cannot turn a delta into something
  else there.
- **`recordDeadBlocks`** stores block indices. In-place replacement keeps them
  valid. `renderTranscript` still drops a recorded block, so a rebuild does not
  contain the notice either (observed); a message with only recorded blocks and
  no tool call is left out whole. The compaction summarizer does not read the
  diagnostic and gets the notice.
- **Dead-turn check.** `finishTurn` sets `checkedContentLength` to the block
  count and later checks only `content.slice(it)`
  (`src/provider.ts:1769-1772`). Replacing in place does not disturb that.
  Removing blocks does: the corrective response's first blocks would fall below
  the old count and escape the check, and recorded indices would point at the
  wrong blocks, which a rebuild would then drop (inferred).
- **`openText`** is an index into `content`. It is null at the detection point
  (`finishTurn` closes the open blocks first), so in-place replacement does not
  touch it; removal while a block is open would leave it stale (inferred).
- `findImitatedToolCallText` only reads the new blocks, so it never re-reads a
  replaced one.

## Consequences for the fix

1. Changing the delivered content is enough for Pi's context, session file,
   compaction, extensions and the TUI after the message ends. No Pi change is
   needed. The text was still shown while streaming and was sent in the deltas.
2. **Replace in place, do not remove.** Same block count, same indices: the
   notice in the first dead text block, `''` in further ones (observed).
3. Do it where the dead blocks are recorded (`src/provider.ts:1784`, `1799`).
   All later exits (`done`, `toolUse` batch, `error`, abort) deliver the same
   object. The failure text block of `endDeadTurnError` is also recorded as
   dead and must stay.
4. The notice must not itself look like a tool call or a bridge record.
5. For the design: a dead response that is aborted before `recordDeadBlocks`
   runs (`src/provider.ts:1776-1780`) would keep its text; and the notice
   reaches the model through compaction summaries but not through rebuild
   transcripts.

## Limits

- Interactive mode was not run; only its assistant-message component was.
- JSON, RPC and print modes and HTML export were not run.
- Pi's auto-retry and auto-compaction were off. A retryable `error` message is
  omitted from context by Pi; that path was not run.
- The fake provider uses `registerProvider(name, config)` with `streamSimple`;
  the bridge's `MistralProvider` was not executed.
- Extensions that keep references to earlier events were not considered beyond
  the `message_update` observation above.
- How other providers treat an empty text block after a model switch was not
  checked.
