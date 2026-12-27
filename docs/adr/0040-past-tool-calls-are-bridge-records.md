# 0040 — Past tool calls are replayed as bridge records (amends ADR-0010, ADR-0012)

## Status

Accepted (2026-12-27).

## Context

A rebuild prompt (ADR-0003) replays earlier tool calls inside the
`[assistant]` turn as `--- past tool call pi__<name> ---` sections (ADR-0010).
Models write this shape back as text instead of calling a tool. It replaced
`[tool <name> {…}]`, which was imitated for the same reason.

Measured 2026-12-27
([research](../research/2026-12-27-dead-turn-shapes.md)): on the model most
affected, imitation appears in about 46 % of turns after records were
replayed and in none without. This is a correlation; that the format causes
it is an assumption.

## Decision Drivers

- The assistant's own voice should not contain something that looks like a
  tool call it typed.
- The model still needs to know which call produced which output.
- Untrusted content must not be able to forge a record.

## Options Considered

1. **One record per call, in the bridge's voice** — keeps all information;
   the record is still text a model could copy.
2. **Outputs only, no arguments** — nothing call-shaped left, but the model no
   longer knows which command produced an output.
3. **Keep the format** — relies on ADR-0039 to catch the failures.

## Decision

Option 1.

1. A rebuild transcript renders each past tool call, after the assistant
   message that made it, as

   ```
   [bridge record]
   The bridge ran pi__<name> for the assistant (call <id>).
   Arguments: <canonical JSON on one line>
   Output:
   > <every output line quoted>
   ```

   A call without a result is not said to have run: its first line is
   `The assistant requested pi__<name> (call <id>).` and it says
   `Output: none recorded (the call may not have run).` A result without its
   call has no `Arguments:` line. An assistant message with nothing but tool
   calls gets no `[assistant]` header.
2. A line in untrusted content that starts with `[bridge record]` is quoted
   like the other headers. Forged old delimiters stay quoted too.
3. The dead-turn detector also matches a `[bridge record]` line. It keeps
   matching the old shapes.
4. `HISTORY_PREAMBLE` describes the new record.

Vibe's session, the MCP tool results of a running turn and the delta flow for
user messages are not affected.

## Consequences

- The effect on imitation is unproven. A
  [comparison run](../research/2026-12-27-transcript-format-comparison.md)
  of 10 prompts per format saw a real tool call and no imitation in all 20, so
  it could not tell the formats apart.
- A model may copy the new record as text; ADR-0039 and point 3 catch that.
- An answer that quotes a `[bridge record]` line without calling a tool is
  treated as a dead response.
- Records use a few more characters than before, so slightly less history
  fits the rebuild budget.
