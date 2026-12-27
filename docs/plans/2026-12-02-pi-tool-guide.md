# Pi tool guide: tell the model the exact path of every Pi tool

## Status

Done (2026-12-02). Checked against Vibe 3.2.0 and Pi 1.7.0. Decision in
ADR-0023 (Accepted 2026-12-22). The per-session MCP server name follow-up was
delivered in `36edb81` (PR #109, refs #102); plan
`docs/plans/2026-12-23-fix-102-tool-guide-mcp-scope.md`.
Evidence in `docs/research/2026-12-02-pi-tool-path-on-vibe-3-2.md`.

## Problem

On Vibe 3.2.0 the bridge's MCP tools are reachable only from
`run_typescript`. The rebuild prompt said they were ordinary tools "with the
`pi__` prefix", Pi's own prompt names them bare, and Vibe still lists its
own `bash`. The model therefore calls the denied `bash`, searches for the
tool twice, and only then calls it: four model calls and four times the input
tokens for one command.

## Solution

1. `src/tool-guide.ts` renders a section from the tool schemas the bridge
   serves: one `tools.mcp_<server>.pi__<name>({ … })` signature per tool, an
   example, and a sentence that the builtins are denied and no search is
   needed. The latter holds when every served tool is listed.
2. The rebuild prompt carries it between the system prompt and the history
   preamble. A delta turn does not repeat it.
3. `HISTORY_PREAMBLE` points at that section instead of "the normal
   tool-calling interface".

## Open decisions

- Resolved in the review round (ADR-0023): the section is rendered at rebuild,
  and a change of the served tool set (`toolSetDigest`) now triggers a rebuild,
  so the section never goes stale on the delta path.

## Verified against

Vibe 3.2.0, Pi 1.7.0, base `2b13a0a`.

Not checked: the installed vibe-acp is 3.1.4, so the prompt effect (token counts,
first-call behaviour) was not re-measured here; the numbers in the commit message are
the PR author's live runs on 3.2.0. `spikes/catch-up-paid.ts` still builds its prompts
without the guide by design (throw-away spike, not shipped, replays the pre-guide prompt).
