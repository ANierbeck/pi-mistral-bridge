# Architecture Decision Records

ADRs record architecture decisions as they were made. Rules (AGENTS.md §12):

- An ADR starts as **Proposed** and may be edited while proposed.
- It becomes **Accepted** when the owner agrees; the Status line names the
  date.
- An accepted ADR is **never edited again**. Corrections, clarifications and
  reversals are new ADRs that cite the old one.
- An ADR never cites forward. This index is the only place that records
  supersession.

## Index

| ADR | Title | Status | Superseded by |
|-----|-------|--------|---------------|
| [0001](0001-drive-vibe-through-acp.md) | Drive Mistral Vibe through ACP (`vibe-acp`) | Accepted | — |
| [0002](0002-provider-mode-pi-owns-the-agent-loop.md) | Provider mode: Pi owns the agent loop, Pi tools via MCP | Accepted | Partially amended by [0006](0006-provider-mode-permissions-and-tool-gating.md) (permission handling); partially amended by [0009](0009-provider-name-default-mistral-bridge.md) (default provider name); partially amended by [0018](0018-per-session-mcp-tool-scope.md) (per-ACP-session MCP scope, one loopback listener per scope) |
| [0003](0003-history-delta-with-rebuild-fallback.md) | History: delta prompts with rebuild fallback | Accepted | Partially amended by [0008](0008-implementation-deviations.md) (cwd is not a rebuild trigger; sessions keyed by Pi sessionId only); partially amended by [0033](0033-rebuild-cap-follows-the-model-window.md) (tool-output truncation replaced by the window-based cap) |
| [0004](0004-askvibe-agent-mode-and-permission-bridge.md) | AskVibe agent mode and permission bridge | Accepted | Partially amended by [0008](0008-implementation-deviations.md) — all three AskVibe deviations: tool params are `question` + `mode` only (no `model`/`continue`; Vibe's default model on a fresh ephemeral session, no resume); `mode` validated against the session's advertised `availableModes` with safe fallback (`plan`→`ask` on vibe-acp ≥ 3.0, never smart/auto-approve) and the effective mode reported in details; `allow_always*` permission options downgraded to `allow_once` + logged anomaly, never persisted; persisting options changed by [0028](0028-askvibe-always-is-a-pi-session-grant.md) (a Pi session grant, never forwarded to Vibe) |
| [0005](0005-models-and-auth-come-from-vibe.md) | Models and authentication come from Vibe | Accepted | Partially superseded by [0007](0007-process-model-and-env-based-configuration.md) (model selection via env per process instead of session/set_config_option); partially amended by [0008](0008-implementation-deviations.md) (no cache file — in-memory catalog re-discovered on every Pi start); the "no cache file" note is superseded by [0032](0032-persisted-model-catalog-cache.md) (persisted catalog through Pi's model store) |
| [0006](0006-provider-mode-permissions-and-tool-gating.md) | Provider mode: permission bridge, tool gating, 60 s effect budget | Accepted | Partially amended by [0011](0011-provider-mode-read-file-builtin.md) (the read-only `read_file` builtin is enabled); partially amended by [0014](0014-provider-mode-read-path-allowlist.md) (out-of-workspace reads allowed behind a path allowlist) |
| [0007](0007-process-model-and-env-based-configuration.md) | One process per model; configuration via process env | Accepted | Partially amended by [0018](0018-per-session-mcp-tool-scope.md) (no env-passed `VIBE_MCP_SERVERS`; MCP servers per ACP session via `session/new`); partially amended by [0019](0019-unique-mcp-server-name-per-acp-session.md) (the process env names one MCP server family; sessions use `<family>_<label>`) |
| [0008](0008-implementation-deviations.md) | Implementation-round deviations accepted as amendments to ADR-0003/0004/0005 | Accepted | §5 (in-memory catalog) revisited by [0032](0032-persisted-model-catalog-cache.md) (persisted catalog) |
| [0009](0009-provider-name-default-mistral-bridge.md) | Default provider name `mistral-bridge` (amends ADR-0002) | Accepted | — |
| [0010](0010-bridge-failure-feedback.md) | Bridge failure feedback contract (dead-turn detection, one corrective retry, `mistral-bridge:` prefix) | Accepted | Partially amended by [0012](0012-dead-turn-detector-recognises-transcript-markers.md) (detector also recognises fabricated transcript markers); amended by [0041](0041-dead-response-text-is-replaced-by-a-notice.md) (the delivered text of a matched response); amended by [0039](0039-dead-turn-recovery-needs-a-tool-call.md) (recovery needs a tool call) and by [0040](0040-past-tool-calls-are-bridge-records.md) (bridge records); amended by [0042](0042-dead-turn-recovery-in-a-request-without-tools.md) (a request without tools recovers with plain text); amended by [0043](0043-dead-turn-detector-recognises-bracketed-run-typescript.md) (the detector also recognises an exact `[run_typescript]` header line) |
| [0011](0011-provider-mode-read-file-builtin.md) | Provider mode: enable Vibe's read-only `read_file` builtin (amends ADR-0006) | Accepted | Partially amended by [0014](0014-provider-mode-read-path-allowlist.md) |
| [0012](0012-dead-turn-detector-recognises-transcript-markers.md) | Dead-turn detector also recognises fabricated transcript markers (extends ADR-0010) | Accepted | Partially amended by [0039](0039-dead-turn-recovery-needs-a-tool-call.md) (recovery needs a tool call) and by [0040](0040-past-tool-calls-are-bridge-records.md) (bridge records) |
| [0013](0013-bridge-anomalies-to-content-free-log-and-ui.md) | Bridge anomalies go to a content-free log and Pi's UI, not stderr | Accepted | — |
| [0014](0014-provider-mode-read-path-allowlist.md) | Provider mode: path-scoped read allowlist for the `read_file` builtin (amends ADR-0006/0011) | Accepted | Partially amended by [0015](0015-normalized-allowlist-matching-and-deny-list-hardening.md) (normalized path matching, deny-list hardening) and [0016](0016-read-allowlist-limited-to-read-file-builtin.md) (tool name must be `read_file`); refined by [0029](0029-follow-pis-agent-directory.md) (deny list follows Pi's agent directory) |
| [0015](0015-normalized-allowlist-matching-and-deny-list-hardening.md) | Normalized matching and deny-list hardening for the provider read allowlist (amends ADR-0014) | Accepted | Partially amended by [0016](0016-read-allowlist-limited-to-read-file-builtin.md) (the "any `kind === read` tool" limitation is removed); partially amended by [0017](0017-case-insensitive-deny-matching.md) (denied prefixes compared case-insensitively); refined by [0029](0029-follow-pis-agent-directory.md) (deny list follows Pi's agent directory) |
| [0016](0016-read-allowlist-limited-to-read-file-builtin.md) | Provider read allowlist limited to the `read_file` builtin (amends ADR-0014, narrows ADR-0015) | Accepted | — |
| [0017](0017-case-insensitive-deny-matching.md) | Case-insensitive deny matching for the provider read allowlist (amends ADR-0015) | Accepted | Partially amended by [0045](0045-unicode-folded-deny-matching.md) (Unicode-folded instead of lower-cased deny comparison) |
| [0018](0018-per-session-mcp-tool-scope.md) | Per-ACP-session MCP tool scope (amends ADR-0002 state model; removes the env-passed `VIBE_MCP_SERVERS` entry documented by ADR-0007) | Accepted (2026-12-06) | Partially amended by [0019](0019-unique-mcp-server-name-per-acp-session.md) (`session/new` carries a per-session MCP server name); note: ADR-0018 lists two concurrent sessions as unverified, they were verified by run 7, see [0019](0019-unique-mcp-server-name-per-acp-session.md) |
| [0019](0019-unique-mcp-server-name-per-acp-session.md) | Unique MCP server name per ACP session (amends ADR-0007 and ADR-0018) | Accepted (2026-12-06) | — |
| [0020](0020-project-config-cannot-set-sensitive-keys.md) | Project config cannot set security-sensitive keys | Accepted (2026-12-06) | Partially amended by [0021](0021-debug-is-a-global-only-config-key.md) (`debug` is global-only) |
| [0021](0021-debug-is-a-global-only-config-key.md) | `debug` is a global-only config key (extends ADR-0020) | Accepted (2026-12-07) | — |
| [0022](0022-askvibe-default-mode-is-global-only.md) | `askVibe.defaultMode` may only be tightened by the project config (extends ADR-0020/0021) | Accepted (2026-12-07) | — |
| [0023](0023-rebuild-prompt-names-pi-tool-paths.md) | The rebuild prompt names the path of every Pi tool (extends ADR-0002/0006) | Accepted (2026-12-22) | — |
| [0024](0024-thinking-level-per-process-via-vibe-models.md) | Thinking level per process via `VIBE_MODELS` (extends ADR-0007) | Accepted (2026-12-22) | — |
| [0025](0025-diagnostics-commands-and-warning-routing.md) | Diagnostics commands and warning routing (`/mistral-bridge.doctor`, `/mistral-bridge.models`, session notifier) | Accepted (2026-12-22) | Amended by [0037](0037-command-output-follows-pis-ui.md) (which modes have a UI, where headless output lands) |
| [0026](0026-usage-total-tokens-is-the-context-reading.md) | `usage.totalTokens` carries the context reading, not Vibe's session counter (builds on the per-step usage design) | Accepted (2026-12-22) | Amended by [0033](0033-rebuild-cap-follows-the-model-window.md) (after a shortened rebuild) and [0035](0035-vibe-compaction.md) (after a Vibe compaction); by [0038](0038-no-usage-parts-without-new-counters.md) (a message without new counters reports no usage parts) |
| [0027](0027-tool-set-change-warning.md) | A mid-session change of the Pi tool set is recorded as a warning (issue #40) | Accepted (2026-12-22) | — |
| [0028](0028-askvibe-always-is-a-pi-session-grant.md) | AskVibe: an explicit "Allow always" is a grant for the Pi session, never forwarded to Vibe | Accepted (2026-12-22) | — |
| [0029](0029-follow-pis-agent-directory.md) | The bridge follows Pi's agent directory (`PI_CODING_AGENT_DIR`) | Accepted (2026-12-22) | — |
| [0030](0030-provider-stream-heartbeat.md) | Provider stream heartbeat during silent Vibe tool phases | Accepted | Partially amended by [0031](0031-synthetic-thinking-block-first-action-wait.md) (a due beat with no open block now opens a synthetic thinking block with one visible indicator line) |
| [0031](0031-synthetic-thinking-block-first-action-wait.md) | Synthetic thinking block when a silent tool phase precedes all content (extends ADR-0030) | Accepted | — |
| [0032](0032-persisted-model-catalog-cache.md) | Persisted model catalog through Pi's own model store (fast startup) | Accepted | — |
| [0033](0033-rebuild-cap-follows-the-model-window.md) | The rebuild cap follows the model's window | Accepted | Amended by [0035](0035-vibe-compaction.md) (the cap follows the session's context size) |
| [0034](0034-request-diagnostics-on-the-assistant-message.md) | Request diagnostics travel on the assistant message | Accepted | Amended by [0038](0038-no-usage-parts-without-new-counters.md) (a message without new counters reports no usage parts) |
| [0035](0035-vibe-compaction.md) | Vibe's compaction: size rebuilds by its threshold and make Pi compact | Accepted | Amended by [0036](0036-no-second-forced-compaction.md) (when the reading is raised) |
| [0036](0036-no-second-forced-compaction.md) | No second forced compaction right after a rebuild | Accepted | — |
| [0037](0037-command-output-follows-pis-ui.md) | Command output follows Pi's UI; RPC mode has one | Accepted (2026-12-27) | — |
| [0038](0038-no-usage-parts-without-new-counters.md) | A message without new token counters reports no usage parts | Accepted (2026-12-27) | — |
| [0039](0039-dead-turn-recovery-needs-a-tool-call.md) | After the corrective prompt a dead turn is only recovered by a tool call (amends ADR-0010, ADR-0012) | Accepted (2026-12-27) | Partially amended by [0041](0041-dead-response-text-is-replaced-by-a-notice.md) (the text of a matched response no longer stays visible); amended by [0042](0042-dead-turn-recovery-in-a-request-without-tools.md) (a request without tools needs no tool call); amended by [0043](0043-dead-turn-detector-recognises-bracketed-run-typescript.md) (the detector also recognises an exact `[run_typescript]` header line) |
| [0040](0040-past-tool-calls-are-bridge-records.md) | Past tool calls are replayed as bridge records (amends ADR-0010, ADR-0012) | Accepted (2026-12-27) | — |
| [0041](0041-dead-response-text-is-replaced-by-a-notice.md) | A dead response's text is replaced by a notice (amends ADR-0010, ADR-0039) | Accepted (2026-12-28) | — |
| [0042](0042-dead-turn-recovery-in-a-request-without-tools.md) | A request without tools recovers from a dead turn with plain text (amends ADR-0010, ADR-0039) | Accepted (2026-12-29) | — |
| [0043](0043-dead-turn-detector-recognises-bracketed-run-typescript.md) | Dead-turn detector recognises a bracketed run_typescript header (amends ADR-0010, ADR-0039) | Accepted (2026-12-29) | — |
| [0044](0044-automatic-permission-answers-use-exact-option-ids.md) | Automatic permission answers use exact option IDs | Accepted (2027-01-01) | — |
| [0045](0045-unicode-folded-deny-matching.md) | Unicode-folded deny matching for the provider read allowlist (amends ADR-0017) | Accepted (2027-01-01) | — |
| [0046](0046-msys-drive-paths-rejected-on-win32.md) | MSYS drive-form read paths are rejected on win32 (cites ADR-0044) | Proposed (2027-01-02) | — |
| [0047](0047-missing-exact-option-anomaly-is-operator-visible.md) | Missing exact permission option leaves an operator-visible anomaly (cites ADR-0044) | Accepted (2027-01-02) | — |
| [0048](0048-inherited-vibe-env-case-sanitizing.md) | Inherited `VIBE_*` env keys are sanitized case-insensitively; `VIBE_HOME` passes through in every casing, is never set by the bridge, and is denied in every casing for provider reads | Proposed (2027-01-02) | — |

## Template

```markdown
# NNNN — <Title>

## Status

Proposed (YYYY-MM-DD).        <!-- or: Accepted (YYYY-MM-DD). -->

## Context

What forces are at play; what problem needs a decision. Facts are checked
against code, tool versions or sources, and the source is named.

## Decision Drivers

- ...

## Options Considered

1. **Option A** — pros / cons
2. **Option B** — pros / cons

## Decision

What we do, stated so that a reviewer can check code against it.

## Consequences

What becomes easier, what becomes harder, what risk we accept, what must be
verified later.
```
