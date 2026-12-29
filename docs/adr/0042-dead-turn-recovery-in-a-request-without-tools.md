# 0042 — A request without tools recovers from a dead turn with plain text (amends ADR-0010, ADR-0039)

## Status

Accepted (2026-12-29).

## Context

The dead-turn detector (ADR-0010, ADR-0012, ADR-0040) does not look at whether
the request offered tools (`findImitatedToolCallText`, `src/transcript.ts`).
When it matches, the corrective prompt asks for real tool calls, and ADR-0039
ends the turn as an error unless a tool is called. A request with an empty Pi
tool list has no tool to call, so such a request fails once the detector
matches, unless the model calls the `read_file` builtin.

Pi's compaction and branch summaries are such requests (Pi 1.12.0,
`core/compaction/compaction.js` and `branch-summarization.js`: a system prompt
and messages, no tools). Their input quotes past tool calls, so an answer that
repeats a quoted line matches the detector. How often this happens has not been
measured.

## Decision Drivers

- A request that cannot succeed by construction is a bug.
- Fabricated tool results must not reach a summary (ADR-0041).
- No change to the handling of requests with tools.

## Options Considered

1. **Skip the detector without tools** — no failure, but fabricated records
   would be delivered verbatim, and a summary would carry them on.
2. **Ask for plain text instead of tool calls** — the detector stays; the
   request can succeed.
3. **Leave it** — the request keeps failing whenever the detector matches.

## Decision

Option 2. It applies to a turn whose current `Context` has no Pi tools.

1. The detector and the replacement of the dead text (ADR-0041) work as for any
   other request.
2. The one corrective prompt is, verbatim:
   `Your last reply contained tool calls or tool results written as plain text. No tools are available for this request. Answer again in plain text, without any lines that look like tool calls or tool results.`
3. The corrective response is delivered as a normal turn when the detector does
   not match it and it has text that is not blank. No tool call is required;
   ADR-0039 point 1 does not apply.
4. Otherwise the turn ends as an error: with the failure text of ADR-0010 when
   the detector matches, and with
   `mistral-bridge: the corrective response had no text; this turn ends as an error.`
   when it has no text.
5. An abort keeps winning. Dead blocks are recorded as before.

A turn with tools is handled as before.

## Consequences

- A tool-less request can recover instead of always failing.
- The delivered message of a recovered request still starts with the ADR-0041
  notice, so a summary made this way contains that line before the summary.
- A corrective answer that imitates in a shape the detector does not recognise
  is delivered as a normal turn, as a first response of that shape already is.
- A recovery costs one further prompt.
