/**
 * Request diagnostics on the assistant message (ADR-0034): one content-free
 * `mistral-bridge.request` entry per assistant message of a started prompt —
 * numbers and fixed categories only, never prompts, tool arguments, tool
 * results or error texts (AGENTS.md §8, §15). The module grows with the
 * implementation tasks: the rebuild categories first, then the message
 * diagnostic itself, then the cost data.
 */
import type { AssistantMessage, JsonObject } from '@earendil-works/pi-ai';

/** Diagnostic type the bridge puts on its assistant messages (ADR-0034). */
export const REQUEST_DIAGNOSTIC = 'mistral-bridge.request';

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

/** What the bridge sent for one assistant message. Numbers and categories only. */
export interface RequestInfo {
  flow: 'delta' | 'tool-results' | 'rebuild';
  rebuildReason?: RebuildReason;
  sentChars: number;
  omittedChars: number;
}

/** Attaches the request diagnostic to a fresh assistant message (ADR-0034). */
export function attachRequest(message: AssistantMessage, info: RequestInfo): void {
  const details: JsonObject = {
    v: 1,
    flow: info.flow,
    sentChars: info.sentChars,
    omittedChars: info.omittedChars,
  };
  if (info.rebuildReason !== undefined) details['rebuildReason'] = info.rebuildReason;
  (message.diagnostics ??= []).push({
    type: REQUEST_DIAGNOSTIC,
    timestamp: Date.now(),
    details,
  });
}
