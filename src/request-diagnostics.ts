/**
 * Request diagnostics on the assistant message (ADR-0034): one content-free
 * `mistral-bridge.request` entry per assistant message of a started prompt —
 * numbers and fixed categories only, never prompts, tool arguments, tool
 * results or error texts (AGENTS.md §8, §15). The module grows with the
 * implementation tasks: the rebuild categories first, then the message
 * diagnostic itself, then the cost data.
 */

/** Why a rebuild happened — the `rebuildReason` values of ADR-0034. */
export type RebuildReason =
  | 'new-session'
  | 'model-switch'
  | 'tools-changed'
  | 'thinking-switch'
  | 'system-prompt-changed'
  | 'tool-batch-unanswered'
  | 'history-diverged'
  | 'after-abort'
  | 'after-dead-turn'
  | 'after-failure'
  | 'tool-run-ended'
  | 'session-unusable';
