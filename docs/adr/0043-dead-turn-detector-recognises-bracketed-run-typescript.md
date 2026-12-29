# 0043 — Dead-turn detector recognises a bracketed run_typescript header (amends ADR-0010, ADR-0039)

## Status

Accepted (2026-12-29).

## Context

ADR-0010 defines a dead response as one with no real `toolCall` block and text
matching the imitated-tool-call detector, and states that changing the detector
semantics needs a new ADR. ADR-0039 added an exact `--- run_typescript ---`
header line to that detector.

On 2026-12-29 an assistant message from `mistral-large-4-0` contained an
exact line-initial `[run_typescript]` header and code-shaped text, but no real
tool call. The current detector returned false, no dead-turn diagnostic was
recorded, and the message was delivered as a normal stop. A local probe matched
the stored text with an exact bracketed-header expression once and with the
existing dash expression zero times. Evidence and limits are in
[the incident research](../research/2026-12-29-run-typescript-bracket-imitation.md).

## Decision Drivers

- A silent dead turn is the worst outcome ADR-0010 exists to prevent.
- The new shape must be narrow enough that legitimate code explanations do not
  become dead turns merely because they contain `tools.mcp_…` lines.
- ADR-0039 warns that chasing every imitation spelling does not converge; this
  change therefore adds only the observed header shape.
- False positives already cost one corrective turn under ADR-0010 and ADR-0012.

## Options Considered

1. **Add the exact bracketed header** — catches the observed shape with the same
   line-boundary rules as the dash header; recommended.
2. **Detect every bracketed tool-like header or code-like line** — broader, but
   couples the detector to a changing tool catalog and raises false positives
   for legitimate explanations.
3. **Change only the history preamble** — might reduce imitation, but its effect
   is unmeasured and it would not catch this occurrence.
4. **Exclude or reroute a model** — the evidence is correlational, and AGENTS.md
   §9 forbids hardcoded model admission or exclusion in shipped bridge source.

## Decision

1. `findImitatedToolCallText` additionally treats a line exactly
   `[run_typescript]` as imitation evidence in a response with no real
   `toolCall` block. Leading whitespace and markdown blockquote prefixes are
   allowed, as are trailing spaces, tabs and CR; nothing else may be on the
   line.
2. The existing `--- run_typescript ---` shape and all other detector shapes
   stay unchanged. Inline or mid-line mentions, a bracketed header with trailing
   prose, and plain `tools.mcp_…` code lines remain undetected.
3. Corrective retry, dead-text replacement, dead-block recording and error
   feedback remain exactly as specified by ADR-0010, ADR-0039, ADR-0041 and
   ADR-0042.

## Consequences

- The observed bracketed shape now enters the existing corrective flow instead
  of being delivered silently.
- A healthy answer that quotes an exact `[run_typescript]` line has its text
  replaced by the notice (ADR-0041) and gets one corrective prompt. In a request
  with Pi tools it then ends as an error unless a tool call or `read_file`
  follows (ADR-0039). Without Pi tools it ends as an error if the second answer
  is empty or matches again (ADR-0042). This false-positive exposure is
  accepted.
- The change does not prevent the model's initial confusion and does not detect
  other imitation spellings. The trigger remains outside this ADR.
- Further detector semantics changes require another new ADR.
