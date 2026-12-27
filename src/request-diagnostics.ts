/**
 * Request diagnostics on the assistant message (ADR-0034): one content-free
 * `mistral-bridge.request` entry per assistant message of a started prompt —
 * numbers and fixed categories only, never prompts, tool arguments, tool
 * results or error texts (AGENTS.md §8, §15).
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

/** Adds text sent later for the same, still open message (dead-turn retry, ADR-0010). */
export function addSentChars(message: AssistantMessage, chars: number): void {
  const details = message.diagnostics?.find((d) => d.type === REQUEST_DIAGNOSTIC)?.details;
  if (details) details['sentChars'] = (details['sentChars'] as number) + chars;
}

/** The cost data sealed into a message's request diagnostic (ADR-0034). */
export interface RequestCost {
  billed: { input: number; output: number; cacheRead: number };
  contextReading: number;
  omittedTokens: number;
  /**
   * Vibe compacted the ACP session, so `usage.totalTokens` is raised (ADR-0035)
   * unless the compaction was braked (ADR-0036).
   */
  vibeCompacted: boolean;
}

/**
 * Seals the cost data into the message's request diagnostic (ADR-0034).
 * Additive in `billed` because the dead-turn retry (ADR-0010) finishes one
 * message twice; a message without the diagnostic (its prompt never started)
 * is left alone.
 */
export function sealCost(message: AssistantMessage, cost: RequestCost): void {
  const details = message.diagnostics?.find((d) => d.type === REQUEST_DIAGNOSTIC)?.details;
  if (!details) return;
  const before = details['billed'] as RequestCost['billed'] | undefined;
  details['billed'] = {
    input: (before?.input ?? 0) + cost.billed.input,
    output: (before?.output ?? 0) + cost.billed.output,
    cacheRead: (before?.cacheRead ?? 0) + cost.billed.cacheRead,
  };
  if (cost.contextReading > 0) details['contextReading'] = cost.contextReading;
  details['omittedTokens'] = cost.omittedTokens;
  if (cost.vibeCompacted) details['vibeCompacted'] = true;
}

/**
 * True for a message with a request diagnostic whose `billed` is all zero: no
 * new counters, so its `usage.input`, `output` and `cacheRead` would report an
 * earlier model call again (ADR-0038). False without a diagnostic.
 */
export function hasNoNewCounters(message: AssistantMessage): boolean {
  const details = message.diagnostics?.find((d) => d.type === REQUEST_DIAGNOSTIC)?.details;
  const billed = details?.['billed'] as RequestCost['billed'] | undefined;
  if (billed === undefined) return false;
  return billed.input === 0 && billed.output === 0 && billed.cacheRead === 0;
}
