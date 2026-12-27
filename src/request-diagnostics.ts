/**
 * Diagnostics on the assistant message, content-free in both kinds (AGENTS.md
 * §8, §15) — numbers, indices and fixed categories only, never prompts, tool
 * arguments, tool results or error texts:
 *
 * - `mistral-bridge.request` (ADR-0034): one entry per assistant message of a
 *   started prompt — what the bridge sent and what it cost.
 * - `mistral-bridge.dead-turn` (ADR-0039): the content-block indices of a dead
 *   response, so a rebuild transcript can leave them out (src/transcript.ts).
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

/** Diagnostic type recording a dead response's content blocks (ADR-0039). */
export const DEAD_TURN_DIAGNOSTIC = 'mistral-bridge.dead-turn';

/**
 * Records content-block indices of a dead response on the assistant message
 * (ADR-0039): content-free — indices only, never the blocks' text, so a
 * rebuild transcript can leave the recorded blocks out without the
 * diagnostic itself carrying any content (AGENTS.md §8, §15). Repeated
 * recordings merge into the one diagnostic's `blocks` list.
 */
export function recordDeadBlocks(message: AssistantMessage, indices: readonly number[]): void {
  if (indices.length === 0) return;
  const existing = message.diagnostics?.find((d) => d.type === DEAD_TURN_DIAGNOSTIC);
  if (existing) {
    const details = (existing.details ??= {});
    const blocks = details['blocks'];
    const prior = Array.isArray(blocks) ? (blocks as number[]) : [];
    details['blocks'] = [...prior, ...indices];
    return;
  }
  (message.diagnostics ??= []).push({
    type: DEAD_TURN_DIAGNOSTIC,
    timestamp: Date.now(),
    details: { v: 1, blocks: [...indices] },
  });
}

/**
 * The recorded dead-turn block indices of a message (ADR-0039), or null when
 * it carries no dead-turn diagnostic (or an empty one).
 */
export function deadTurnBlocks(message: AssistantMessage): readonly number[] | null {
  const details = message.diagnostics?.find((d) => d.type === DEAD_TURN_DIAGNOSTIC)?.details;
  const blocks = details?.['blocks'];
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  return blocks as number[];
}
