/**
 * Pi-session → ACP-session map and the turn-flow state machine (ADR-0003,
 * implementation plan T5 slice B). Pure: no ACP, no I/O — the provider
 * (src/provider.ts) holds the live `AcpSession`/`McpBridge` objects and only
 * consults this module for the decision.
 *
 * Key derivation ({@link sessionKey}): Pi's agent loop passes its session id
 * in the provider call options (`options.sessionId`), which is the primary
 * key. Callers that omit it (direct `streamSimple` uses such as summaries or
 * subagents) are keyed by a content hash of the system prompt + the first
 * user message, so the same conversation start shares an ACP session and a
 * different one does not. Exception: two sessionless conversations with an
 * identical system prompt and first user message share the key, however they
 * continue.
 *
 * Flow decision ({@link decideFlow}), given the recorded state and the
 * current Pi context:
 *
 * - `continueToolResults` — a tool batch is pending and the trailing messages
 *   are exactly the `toolResult`s answering its callIds: deliver them to the
 *   MCP bridge and keep streaming the SAME parked ACP prompt (ADR-0002).
 * - `delta` — the digest of the first `sentCount` messages still matches
 *   `digestOfSentPrefix` and only new user message(s) follow: send just
 *   {@link renderDelta} of them (ADR-0003).
 * - `rebuild` — anything else (no session yet, dirty after abort/crash/
 *   steering, model or thinking switch, changed system prompt or tool set,
 *   edited/compacted history): new ACP session, prompt = system prompt +
 *   tool guide + HISTORY_PREAMBLE + transcript (ADR-0003, ADR-0023).
 */
import { createHash } from 'node:crypto';
import type { Message, ToolResultMessage } from '@earendil-works/pi-ai';
import type { ParkedCall } from './mcp-bridge.ts';
import type { RebuildReason } from './request-diagnostics.ts';
import { digestMessages } from './transcript.ts';

/** Why a session went dirty — the cause behind an `after-*` rebuild category (ADR-0034). */
export type DirtyCause = 'abort' | 'dead-turn' | 'failure';

/** What the previous turn says about a later `history-diverged` rebuild (ADR-0034). */
export type DivergenceHint = 'tool-run-ended' | 'after-failure';

/** Recorded state of one Pi session's ACP counterpart. */
export interface SessionState {
  /** ACP session id of the live session; null before the first one is created. */
  acpSessionId: string | null;
  /** Model alias the ACP session runs (process-pool key, ADR-0007). */
  modelAlias: string;
  /** Vibe thinking level the session's process runs at; null = Vibe's own default (ADR-0024). */
  thinking: string | null;
  /** {@link digestMessages} of the message prefix the ACP session has seen. */
  digestOfSentPrefix: string;
  /** Length of that prefix (context messages + the assistant message emitted last turn). */
  sentCount: number;
  /** sha256 of the system prompt the session was built with; a change forces a rebuild. */
  systemPromptDigest: string | null;
  /** Digest of the Pi tool set the ACP session's tool guide was rendered from (ADR-0023). */
  toolsDigest: string | null;
  /** Parked Pi tool batch awaiting toolResults (bridge callIds), null when none. */
  pendingToolBatch: readonly ParkedCall[] | null;
  /** True after an abort/crash/steering — the next turn must rebuild (ADR-0003). */
  dirty: boolean;
  /** Why the session is dirty; null while it is clean (ADR-0034). */
  dirtyCause: DirtyCause | null;
  /**
   * Names a `history-diverged` rebuild that the previous turn explains
   * (ADR-0034). A label only: it never changes the flow.
   */
  divergenceHint: DivergenceHint | null;
  /** True once a turn served a non-empty Pi tool list (provider-no-tools anomaly, ADR-0018). */
  hadTools: boolean;
  /**
   * Estimated tokens of Pi's history that the last rebuild cut and the ACP
   * session therefore never saw; added to every reading of that session so
   * Pi still compacts (ADR-0033).
   */
  omittedTokens: number;
  /**
   * True when Vibe compacted the ACP session the last rebuild released: a
   * compaction in the first prompt of the next one then does not raise the
   * reading (ADR-0036), whether or not Pi saw the earlier raise. Kept until a
   * later rebuild releases a live session, so a rebuild that fails in between
   * does not lose it.
   */
  replacedSessionCompacted: boolean;
}

/** The three turn flows of ADR-0003. */
export type FlowDecision =
  | { flow: 'continueToolResults'; results: readonly ToolResultMessage[] }
  | { flow: 'delta'; newMessages: readonly Message[] }
  | { flow: 'rebuild'; reason: string; category: RebuildReason };

export interface DecideFlowInput {
  /** The Pi context messages of this streamSimple call. */
  messages: readonly Message[];
  /** Model alias this call routes to (pool key, ADR-0007). */
  modelAlias: string;
  /** Vibe thinking level this call asks for; absent or null = Vibe's own default (ADR-0024). */
  thinking?: string | null | undefined;
  /** Current effective system prompt. */
  systemPrompt: string;
  /** Digest of the current Pi tool set (`toolSetDigest`, ADR-0023); omitted by callers without tools. */
  toolsDigest?: string;
}

/** Fresh state for a Pi session (no ACP session yet). */
export function createSessionState(modelAlias: string): SessionState {
  return {
    acpSessionId: null,
    modelAlias,
    thinking: null,
    digestOfSentPrefix: '',
    sentCount: 0,
    systemPromptDigest: null,
    toolsDigest: null,
    pendingToolBatch: null,
    dirty: false,
    dirtyCause: null,
    divergenceHint: null,
    hadTools: false,
    omittedTokens: 0,
    replacedSessionCompacted: false,
  };
}

/**
 * Marks the session dirty with its cause (ADR-0003, ADR-0034). Every site that
 * dirties a session goes through here so the rebuild category stays named.
 */
export function markDirty(state: SessionState, cause: DirtyCause): void {
  state.dirty = true;
  state.dirtyCause = cause;
}

/** sha256 hex of an arbitrary string (system prompts, fallback session keys). */
export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Records what the ACP session has now seen after a prompt completed: the
 * context messages of the call plus the assistant message the provider
 * emitted (Pi appends it right after streamSimple returns).
 */
export function recordSentPrefix(state: SessionState, sentMessages: readonly Message[]): void {
  state.sentCount = sentMessages.length;
  state.digestOfSentPrefix = digestMessages(sentMessages);
}

function isToolResult(message: Message): message is ToolResultMessage {
  return message.role === 'toolResult';
}

/**
 * Decides the flow for one `streamSimple` call (ADR-0003). See the module
 * doc for the branch order; every branch is unit-tested in
 * test/session-map.test.ts.
 */
export function decideFlow(state: SessionState, input: DecideFlowInput): FlowDecision {
  const rebuild = (category: RebuildReason, reason: string): FlowDecision => ({
    flow: 'rebuild',
    category,
    reason,
  });

  if (state.dirty) {
    return rebuild(
      `after-${state.dirtyCause ?? 'failure'}`,
      'session is dirty (abort/crash/steering) — rebuild (ADR-0003)'
    );
  }
  if (state.acpSessionId === null) return rebuild('new-session', 'no ACP session yet');
  if (input.modelAlias !== state.modelAlias) {
    return rebuild(
      'model-switch',
      `model switch ${state.modelAlias} -> ${input.modelAlias} (ADR-0007)`
    );
  }
  if (input.toolsDigest !== undefined && state.toolsDigest !== input.toolsDigest) {
    return rebuild(
      'tools-changed',
      'Pi tool set changed since the ACP session was opened — rebuild so the tool guide is current (ADR-0023)'
    );
  }
  const thinking = input.thinking ?? null;
  if (thinking !== state.thinking) {
    // the level is fixed per vibe-acp process (ADR-0024), so a new level is a new process
    return rebuild(
      'thinking-switch',
      `thinking switch ${state.thinking ?? 'default'} -> ${thinking ?? 'default'} (ADR-0024)`
    );
  }
  if (state.systemPromptDigest !== hashText(input.systemPrompt)) {
    return rebuild('system-prompt-changed', 'system prompt changed (ADR-0003)');
  }

  // A parked tool batch must be answered exactly by trailing toolResults;
  // anything else (e.g. a steering user message while tools are parked) is a
  // rebuild (ADR-0003: steering aborts the prompt and forces a rebuild).
  const batch = state.pendingToolBatch;
  if (batch && batch.length > 0) {
    const n = batch.length;
    const results = input.messages.slice(-n);
    const batchIds = new Set(batch.map((call) => call.callId));
    const answered =
      results.length === n &&
      results.every(isToolResult) &&
      new Set(results.map((r) => r.toolCallId)).size === n &&
      results.every((r) => batchIds.has(r.toolCallId)) &&
      input.messages.length - n === state.sentCount &&
      digestMessages(input.messages.slice(0, input.messages.length - n)) ===
        state.digestOfSentPrefix;
    if (answered) return { flow: 'continueToolResults', results };
    return rebuild(
      'tool-batch-unanswered',
      'pending tool batch not answered exactly by trailing toolResults (steering/divergence)'
    );
  }

  // Delta: the sent prefix is unchanged and only new user message(s) follow.
  if (
    input.messages.length > state.sentCount &&
    digestMessages(input.messages.slice(0, state.sentCount)) === state.digestOfSentPrefix &&
    input.messages.slice(state.sentCount).every((m) => m.role === 'user')
  ) {
    return { flow: 'delta', newMessages: input.messages.slice(state.sentCount) };
  }

  return rebuild(
    state.divergenceHint ?? 'history-diverged',
    'history diverged from the sent prefix (edit/compaction/fork) — rebuild (ADR-0003)'
  );
}

// ------------------------------------------------------------------ session key

export interface SessionKeyOptions {
  /** Pi session id from the provider call options, when the caller passes one. */
  sessionId?: string | undefined;
}

/**
 * The map key for one Pi session: `options.sessionId` when the agent loop
 * provides it, otherwise a sha256 over the system prompt + the first user
 * message (content-canonical, so regenerated ids/timestamps do not matter).
 *
 * Note the fallback key is SHARED: two sessionless callers that start with an
 * identical system prompt + first user message map to the same entry (and
 * thus the same ACP session / turn state) — that is intentional, they are
 * indistinguishable from one session's successive calls.
 */
export function sessionKey(
  options: SessionKeyOptions | undefined,
  messages: readonly Message[],
  systemPrompt: string
): string {
  if (options?.sessionId) return options.sessionId;
  const firstUser = messages.find((m) => m.role === 'user');
  return hashText(`${hashText(systemPrompt)}\n${firstUser ? digestMessages([firstUser]) : ''}`);
}

/** Map of Pi-session key → {@link SessionState} (one entry per Pi session). */
export class SessionMap {
  private readonly states = new Map<string, SessionState>();

  get size(): number {
    return this.states.size;
  }

  /** The state for `key`, created (with `modelAlias`) on first use. */
  get(key: string, modelAlias: string): SessionState {
    let state = this.states.get(key);
    if (!state) {
      state = createSessionState(modelAlias);
      this.states.set(key, state);
    }
    return state;
  }

  delete(key: string): void {
    this.states.delete(key);
  }

  clear(): void {
    this.states.clear();
  }
}
