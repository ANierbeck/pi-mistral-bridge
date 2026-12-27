# Dead turns: shapes, correction outcome and correlation with replayed history

Measured 2026-12-27 on the bridge's debug logs of one machine (metadata only:
markers, stop reasons, tool-call presence; no content quoted). One machine and
small samples: read the numbers as indications.

## Undetected shapes

For `mistral-large-4-0`, about a third (11 of 31) of the text segments in an
imitation shape are not detected by ADR-0012: a `--- run_typescript ---`
header, or a bare `tools.mcp_…` code line.

## Effect of the corrective prompt

Of 7 corrective responses that ran to `end_turn`, 1 made a tool call, 2 were
plain text and 4 used an undetected imitation shape (3 with the
`--- run_typescript ---` header, 1 with a code line). Cancelled turns are not
counted.

## Correlation with replayed tool records

Share of turns with an imitation shape, by whether the ACP session had already
received past-tool records as text (a rebuild transcript):

| Model | without records | with records |
|-------|-----------------|--------------|
| `mistral-large-4-0` | 0 % | about 46 % |
| `mistral-5-0-flash` | under 1 % | under 2 % |

For `mistral-large-4-0` this is a strong association. It is a correlation, not
a shown cause: sessions with records are also longer and were rebuilt.

## Method

`vibe-acp-*.jsonl` debug logs. A turn is one `session/prompt` and its response;
only `agent->client` updates count as model output. Shapes: line-initial
`[tool <name> {`, `--- past tool call/result pi__<name>`,
`--- run_typescript ---`, and `tools.mcp_…pi__<name>(` code lines.
