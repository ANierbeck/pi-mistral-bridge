# Pi tool guide: tell the model the exact path of every Pi tool

## Status

Done (2026-12-02). Checked against Vibe 3.2.0 and Pi 1.7.0. Decision in
ADR-0016 (Proposed). Evidence in
`docs/research/2026-12-02-pi-tool-path-on-vibe-3-2.md`.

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
   needed.
2. The rebuild prompt carries it between the system prompt and the history
   preamble. A delta turn does not repeat it.
3. `HISTORY_PREAMBLE` points at that section instead of "the normal
   tool-calling interface".

## Open decisions

- The section is rendered at rebuild only. A tool set that changes without a
  system-prompt change keeps the old section until the next rebuild.

## Verified against

Vibe 3.2.0, Pi 1.7.0, base `2b13a0a`.
