# Dead-turn recovery in a request without tools — plan

## Status

In progress (2026-12-29). ADR-0042 accepted by the owner on 2026-12-29;
implemented in `22f6ea9`. Review and PR open. Asked for before a release 0.6.1.

## Problem

A request with an empty Pi tool list, for example a compaction summary, cannot
succeed once the dead-turn detector matches: the recovery requires a tool call
([ADR-0042](../adr/0042-dead-turn-recovery-in-a-request-without-tools.md)).

## Solution

ADR-0042: for a turn without Pi tools, a corrective prompt that asks for plain
text, and success when the corrective response has text and no detector match.

## Open decisions

None.

## Verified against

`main` at `5160b8c`; Pi 1.12.0.

## Tasks

- [x] Red tests in `test/provider.test.ts` (dead-turn describe block).
- [x] Implementation in `src/provider.ts`, module comment.
- [x] ADR index.
- [ ] README, CHANGELOG.
- [x] Gates.
- [ ] Review, PR.

## Correction to the context of ADR-0042

ADR-0042 is accepted and stays as it is. One sentence of its context is
inaccurate: "Their input quotes past tool calls, so an answer that repeats a
quoted line matches the detector." Pi 1.12.0 quotes past tool calls as
`[Assistant tool calls]: …` and `[Tool result]: …`
(`core/compaction/utils.js`), and `findImitatedToolCallText` returns `false`
for both (checked 2026-12-29). A summary request matches the detector when the
quoted content itself holds one of its shapes (a `[bridge record]` or
`[tool <name> {` line), or when the model writes one. The decision does not
depend on the sentence.
