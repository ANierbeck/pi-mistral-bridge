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
