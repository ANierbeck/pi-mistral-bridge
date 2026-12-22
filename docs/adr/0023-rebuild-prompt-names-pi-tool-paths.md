# 0023 — The rebuild prompt names the path of every Pi tool

## Status

Accepted (2026-12-22, owner decision; proposed 2026-12-02).

## Context

ADR-0002 serves Pi's tools to Vibe as MCP tools and ADR-0006 denies Vibe's
own. On vibe-acp 3.2.0 MCP tools are programmatic only: the model must call
them as `tools.mcp_<server>.pi__<name>` from `run_typescript`. Measured, the
model first calls the denied builtin `bash`, then searches twice, and costs
four times the input tokens of a direct call. Evidence:
`docs/research/2026-12-02-pi-tool-path-on-vibe-3-2.md`.

## Decision Drivers

- The first call should be the right one: each detour is a full model call.
- No dependency beyond ACP and the names the bridge already pins in
  `src/vibe-protocol.ts` (AGENTS §16).
- Never name a tool the session does not have.

## Options Considered

1. **Leave it to the model.** Pros: no prompt text. Cons: the measured detour
   on every session.
2. **A fixed sentence on the `pi__` prefix.** Pros: short. Cons: the model
   still has to look up each signature (`search_tool_functions` details).
3. **A section rendered from the served schemas.** Pros: exact paths and
   signatures, no lookup; follows the tool set. Cons: longer prompt, and it
   depends on Vibe's `tools.<group>.<function>` path, which a Vibe upgrade
   could change.

## Decision

Option 3, proposed. The rebuild prompt is system prompt, tool guide, history
preamble, transcript. The preamble points at the guide.

## Consequences

- Positive: measured single direct calls on both models tried; no denied
  builtin calls.
- Negative: a few hundred prompt tokens per rebuild; the guide must change if
  Vibe renames the programmatic path.

### Review-round amendments (2026-12-07, still Proposed)

- A change of the served Pi tool set triggers a rebuild (`toolSetDigest` in `decideFlow`), so the guide cannot go stale on the delta path.
- Tool names and property keys come from extensions and servers. A tool whose name or property keys cannot be written inside a code span is not listed; the guide says how many were left out. Bracket access is used for function names that are not identifiers.
- Enum and const literals escape backticks (`\u0060`); required arguments of the example carry placeholder values.
- A session without tools still gets the section ("This session serves no Pi tools."), so the history preamble's pointer stays valid.
