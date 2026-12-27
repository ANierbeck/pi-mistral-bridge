# Plan: a dead turn must not end silently

**Status:** done (2026-12-27; owner approved the proposal and accepted ADR-0039
the same day; merged with PR #132).

**Problem:** A model writes tool calls as text. The bridge detects only two
shapes (ADR-0010, ADR-0012). After the corrective prompt a response in any
other shape is delivered as a normal turn and the task stops without an error.
The dead text is replayed at the next rebuild.

**Solution:** [ADR-0039](../adr/0039-dead-turn-recovery-needs-a-tool-call.md):
require a tool call after the corrective prompt, detect the
`--- run_typescript ---` header, and leave recorded dead answers out of rebuild
transcripts.
Measurement: [dead-turn shapes](../research/2026-12-27-dead-turn-shapes.md).

**Open decisions:** none.

**Verified against:** `a01c0db`, pi 1.12.0, vibe-acp 3.2.3. No real
`vibe-acp` run: unit tests against the fake ACP agent only.

## Tasks (red first, one commit)

1. **Detector** (`src/transcript.ts`, `findImitatedToolCallText`;
   `test/transcript.test.ts`): a `--- run_typescript ---` line is detected,
   also indented and blockquoted; the same words mid-line are not; a
   `tools.mcp_…` code line is not; a real `toolCall` still guards.
2. **Corrective response** (`src/provider.ts`, `finishTurn` / `handleDeadTurn`;
   `test/provider.test.ts`):
   - plain-text corrective response → `error` event with the new failure text,
     exactly one corrective prompt;
   - corrective response with a `read_file` call and text → normal `stop`;
     other builtin activity (discovery, compaction) → error;
   - activity from the *dead* response does not count;
   - detected-again keeps the ADR-0010 text; abort still wins;
   - the two existing tests that expect a healthy plain-text corrective
     response to end `stop` are updated to the new contract.
3. **Dead-answer diagnostic** (`src/provider.ts`, `src/transcript.ts`):
   the diagnostic lists the dead response's block indices (and the failure
   text block); `renderTranscript` omits those text/thinking blocks, keeps tool
   calls, drops an emptied message; a message without the diagnostic renders
   byte-identically.
4. **Docs:** `CHANGELOG.md` (Unreleased), the module doc comments in
   `src/provider.ts` and `src/transcript.ts`, README if it describes the
   behaviour.
5. **Gates:** `npm run typecheck`, `npm run lint`, `npm run format:check`,
   `npm run test:coverage` (thresholds unchanged), `npm run build`.
