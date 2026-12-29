/**
 * Provider mode: Pi owns the agent loop, `vibe-acp` drives the model (ADR-0002,
 * implementation plan T5 slice C1). `MistralProvider.streamSimple` is the
 * `streamSimple` handler registered via `pi.registerProvider` (src/index.ts):
 *
 * - One loopback MCP bridge per Pi session serves the current Pi tools as
 *   `pi__<tool>` (ADR-0002, AGENTS.md §15) with ONE scope per ACP session
 *   (ADR-0018): each `session/new` hands Vibe that scope's own listener URL + token, and
 *   before every prompt the current `Context.tools` are pushed into the
 *   owning session's scope via `setTools`.
 * - One `VibeProcessPool` per Pi session, keyed by the model alias
 *   (ADR-0007); the alias for a Pi model id comes from the discovery map
 *   (api id → alias, ADR-0005).
 * - Turn flows per `decideFlow` (ADR-0003, src/session-map.ts):
 *   - `rebuild` → new ACP session, prompt = system prompt + tool guide (ADR-0023) + HISTORY_PREAMBLE + renderTranscript;
 *   - `delta` → same ACP session, prompt = renderDelta of the new messages;
 *   - `continueToolResults` → `mcpBridge.deliverResults` for the parked batch,
 *     keep consuming the SAME still-running ACP prompt; MCP calls of a later
 *     wave that arrived while the batch was with Pi are emitted right away
 *     as the next batch (unless the bridge already answered them).
 * - While Vibe streams: text/thinking deltas become Pi events; when the bridge
 *   emits a batch, the calls become Pi `toolCall` blocks (bridge callId as the
 *   tool-call id, `pi__` prefix stripped, parsed args) and the stream ends with
 *   `stopReason: "toolUse"` WITHOUT ending the parked ACP prompt.
 * - Prompt end maps to `stop` (end_turn) / `length` (max_tokens) / `aborted`
 *   (cancelled); failures end with an `error` event carrying the classified
 *   message (quota prefix / `vibe-acp --setup` hint from acp-client, ADR-0002).
 * - Dead turn (ADR-0010, ADR-0039): a response that imitates a tool call as
 *   plain text and calls nothing gets exactly one fixed corrective prompt in
 *   the same ACP session (the corrective response continues the same Pi
 *   message, the session goes dirty). After the corrective prompt the turn
 *   ends with an `error` event and a visible `mistral-bridge:` feedback text
 *   unless the corrective response issues a Pi tool call (the turn ends at
 *   the tool batch) or calls the `read_file` builtin. A request without Pi
 *   tools (compaction, branch summary) gets a corrective prompt that asks for
 *   plain text, and its corrective response only needs text of its own
 *   (ADR-0042). A response the detector matches is still an error, and an
 *   abort keeps winning. The dead response's text is replaced by a fixed
 *   notice in the delivered message (ADR-0041); its blocks are recorded in a
 *   `mistral-bridge.dead-turn` diagnostic (indices only,
 *   src/request-diagnostics.ts) and left out of rebuild transcripts
 *   (src/transcript.ts).
 * - Abort (`options.signal`) → `session/cancel` (watchdog inside acp-client),
 *   session marked dirty, `stopReason: "aborted"` → next call rebuilds.
 * - Usage comes from the ACP side incl. cacheRead; cost is forced to 0
 *   (ADR-0003).
 * - A quota failure is reported to Pi through the `onResponse` stream option
 *   (status 429, empty headers, bounded wait) before the terminal error event.
 */
import { join } from 'node:path';
import * as acp from '@agentclientprotocol/sdk';
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import {
  AcpClientError,
  classifyAcpError,
  VibeProcessPool,
  debugLogFileName,
  defaultDebugLogDir,
  type AcpPrompt,
  type AcpSession,
  type AcpSessionEvent,
  type PromptResult,
  type SpawnChildFn,
} from './acp-client.ts';
import { DEFAULT_HEARTBEAT_INTERVAL_MS, MAX_TIMER_MS, type BridgeConfig } from './config.ts';
import {
  appendLogLine,
  ensureLogDir,
  errorNameOf,
  resolveErrorSink,
  type ErrorEvent,
  type ErrorSink,
} from './error-log.ts';
import {
  createMcpBridge,
  type BridgeScope,
  type BridgeTool,
  type BridgeToolResult,
  type CreateMcpBridgeOptions,
  type McpBridge,
  type ParkedCall,
} from './mcp-bridge.ts';
import {
  addSentChars,
  attachRequest,
  hasNoNewCounters,
  recordDeadBlocks,
  sealCost,
  type RequestInfo,
} from './request-diagnostics.ts';
import {
  SessionMap,
  decideFlow,
  hashText,
  markDirty,
  recordSentPrefix,
  sessionKey,
  type FlowDecision,
  type SessionState,
} from './session-map.ts';
import {
  HISTORY_PREAMBLE,
  PROVIDER_TOOL_GUIDANCE,
  WAIT_INDICATOR_TEXT,
  findImitatedToolCallText,
  renderDelta,
  renderTranscript,
  transcriptBudgetChars,
} from './transcript.ts';
import {
  VIBE_LARGEST_REPORTED_CONTEXT_SIZE,
  sessionMcpServerName,
  type BridgeMcpServer,
  type ThinkingOverride,
} from './vibe-protocol.ts';
import { renderToolGuide, toolSetDigest } from './tool-guide.ts';
import { FALLBACK_CONTEXT_WINDOW, isPositiveNumber } from './models.ts';

/** Options of {@link MistralProvider}. */
export interface MistralProviderOptions {
  config: BridgeConfig;
  /** The Pi session cwd, passed to `session/new`. */
  cwd: string;
  /**
   * API model id → Vibe model alias, from the discovery (`model` config
   * option: `value` = alias, `description` = API id; ADR-0005/0007). A model
   * id missing from the map is used as its own alias.
   */
  aliasByApiId?: ReadonlyMap<string, string> | undefined;
  /** Test injection: child spawn. Defaults to `node:child_process.spawn`. */
  spawnChild?: SpawnChildFn | undefined;
  /** Error sink (permission anomalies etc., ADR-0013); defaults to the error log in `logDir`. */
  onAnomaly?: ErrorSink | undefined;
  /** Debug log dir; defaults to `~/.pi/agent/logs/mistral-bridge/`. */
  logDir?: string | undefined;
  /** Test injection: the loopback MCP bridge factory. Defaults to {@link createMcpBridge}. */
  createBridge?: ((options: CreateMcpBridgeOptions) => Promise<McpBridge>) | undefined;
  /** Extra bridge options (batch window / pre-timeout); defaults from `config`. */
  bridgeOptions?: Partial<CreateMcpBridgeOptions> | undefined;
  /**
   * Runtime capability observation (T7, ADR-0005): called with the API model
   * id and `usage_update.size` (the active model's context window) whenever a
   * provider session reports one. The model catalog caches it per API id and
   * re-registers the provider when a registered model's contextWindow changed
   * (src/models.ts `noteContextSize`).
   */
  onUsageContextSize?: ((apiId: string, contextSize: number) => void) | undefined;
  /**
   * The context window Pi's builtin registry lists for an API id (ADR-0033):
   * it limits the rebuild budget when it is smaller than the model's window.
   */
  registryContextWindow?: ((apiId: string) => number | undefined) | undefined;
  /**
   * ADR-0032: set when the model list may come from Pi's persisted snapshot,
   * which carries no Vibe alias. Called at the start of every turn; returns
   * the shared live discovery to await (null once a live list exists). With
   * this set, a model the live list does not contain fails its turn with a
   * refresh hint instead of being routed under its API id.
   */
  awaitLiveModels?: (() => Promise<void> | null) | undefined;
}

/** The Pi-side view of one in-flight `streamSimple` call. */
interface TurnStream {
  stream: AssistantMessageEventStream;
  message: AssistantMessage;
  /** Content index of the currently open text block, if any. */
  openText: number | null;
  /** Content index of the currently open thinking block, if any. */
  openThinking: number | null;
  /** True while the open thinking block is the heartbeat's synthetic indicator. */
  openThinkingSynthetic: boolean;
  /** True once the terminal event was pushed (toolUse park or done/error). */
  ended: boolean;
  /** True once the dead-turn corrective prompt (ADR-0010) was sent. */
  correctiveSent: boolean;
  /**
   * True once a `read_file` builtin call (ADR-0011) arrived AFTER the
   * corrective prompt: it counts as the required tool call (ADR-0039). A call
   * of the dead response itself arrives before `correctiveSent` and does not
   * count. A request without Pi tools needs text instead (ADR-0042).
   */
  correctiveReadFileCall: boolean;
  /** Content length already checked for imitated tool-call text (ADR-0010). */
  checkedContentLength: number;
  /** The context window of the call's Pi model; 0 when it names none (ADR-0035). */
  modelWindow: number;
}

/** Everything a rebuild needs ({@link MistralProvider.startRebuild} / runRebuild). */
interface RebuildArgs {
  model: Model<Api>;
  context: TranscriptContext;
  options: SimpleStreamOptions | undefined;
  stream: AssistantMessageEventStream;
  key: string;
  state: SessionState;
  modelAlias: string;
  thinking: ThinkingOverride | undefined;
  systemPrompt: string;
  tools: Tool[];
  decision: FlowDecision;
}

/** The live ACP counterpart of one Pi session key. */
interface LiveTurn {
  key: string;
  state: SessionState;
  session: AcpSession;
  /** The ACP session's MCP scope (ADR-0018): its tools, parked calls, batches. */
  scope: BridgeScope;
  prompt: AcpPrompt;
  /**
   * Set once the Pi abort signal of this turn fired (attachAbort): a dead turn
   * that settles afterwards must not get the corrective retry (ADR-0010).
   */
  aborted: boolean;
  /**
   * Set by the heartbeat gate while it waits, cleared when the wait ends: the
   * continue branch calls it after attaching a new stream, because the gate's
   * wait is otherwise woken only by ACP events — a re-attached stream would go
   * unnoticed and a silent builtin would lose its timer.
   */
  wakeHeartbeatGate?: (() => void) | undefined;
  /**
   * Latched wake request for the heartbeat gate: set by the re-attach path
   * BEFORE it calls `wakeHeartbeatGate`, because the handle is `undefined`
   * whenever the gate is not awaiting a race (it is suspended in a yield while
   * the consumer handles an event). The gate consumes the latch at the top of
   * its next loop pass and restarts the beat window, so a wake that reaches no
   * armed wake promise is honored instead of lost.
   */
  wakeRequested?: boolean | undefined;
  /**
   * Epoch ms of the last event pushed to a Pi stream of this turn (`emit`).
   * The heartbeat gate measures silence from here, NOT from the last ACP
   * event: ACP events that map to no Pi event (Vibe's 60 s usage_update ticks)
   * must not reset the beat timer.
   */
  lastEmitAt?: number | undefined;
  /** The streamSimple call currently receiving events. */
  current: TurnStream;
  /** The context messages of the current call (for recordSentPrefix). */
  contextMessages: readonly Message[];
  /** The stream options of the current call (`onResponse` rate-limit report). */
  options: SimpleStreamOptions | undefined;
  /**
   * Raw ACP events that arrived while `current` was already ended (parked):
   * they belong to the still-running prompt and are replayed into the next
   * attached stream by the continue branch — the delivered message of an
   * ended turn is never mutated.
   */
  pendingEvents: AcpSessionEvent[];
  /**
   * MCP calls of a later wave that reached the bridge's batch handler while
   * `current` was already parked on a batch: emitted as the next batch by the
   * continue branch once the parked batch's results are delivered.
   */
  lateCalls: ParkedCall[];
}

/** Upper bound for awaiting Pi's `onResponse` before the terminal error event. */
const ON_RESPONSE_WAIT_MS = 1_000;

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * The reading Pi gets for an ACP session whose rebuild cut its history: Vibe
 * counts only what it was sent, so the omitted tokens are added to
 * `totalTokens` (ADR-0033). An all-zero usage means "unknown" and stays so.
 * Returns the input itself when there is nothing to add, otherwise a copy (the
 * ACP client reuses its usage objects).
 */
function withOmitted(usage: Usage, omitted: number): Usage {
  if (omitted === 0 || usage.totalTokens === 0) return usage;
  return { ...usage, totalTokens: usage.totalTokens + omitted };
}

/**
 * The reading Pi gets once Vibe compacted the ACP session: a full context, so
 * that Pi compacts too (ADR-0035). Unchanged for a braked compaction
 * (ADR-0036). An all-zero usage stays so. Idempotent.
 */
function withVibeCompaction(usage: Usage, live: LiveTurn): Usage {
  if (!live.session.compactionRaisesReading || usage.totalTokens === 0) return usage;
  const totalTokens = Math.max(
    usage.totalTokens,
    live.current.modelWindow,
    live.session.contextSize ?? 0
  );
  return { ...usage, totalTokens };
}

/** The `message.usage` for what the ACP session reported (ADR-0033, ADR-0035). */
function piUsage(usage: Usage, live: LiveTurn): Usage {
  return withVibeCompaction(withOmitted(usage, live.state.omittedTokens), live);
}

/**
 * Zeroes the usage parts Pi sums on a message without new counters (ADR-0038);
 * `totalTokens` stays. Assigns a copy: the ACP client reuses its usage objects,
 * which delivered messages may still hold.
 */
function dropRepeatedUsageParts(message: AssistantMessage): void {
  if (!hasNoNewCounters(message)) return;
  message.usage = { ...message.usage, input: 0, output: 0, cacheRead: 0 };
}

function newAssistantMessage(model: Model<Api>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: 'pending',
    timestamp: Date.now(),
  };
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Vibe's raw tool arguments as a Pi `ToolCall.arguments` (JsonObject). */
function toArguments(args: unknown): JsonObject {
  return isPlainObject(args) ? args : {};
}

/** True when the current call's Context offers no Pi tools (ADR-0042). */
function hasNoPiTools(live: LiveTurn): boolean {
  return getCurrentTools(live.contextMessages).length === 0;
}

/** True when `content` has a text block that is not blank (ADR-0042). */
function hasNonBlankText(content: AssistantMessage['content']): boolean {
  return content.some((block) => block.type === 'text' && block.text.trim() !== '');
}

/**
 * Indices of the text/thinking blocks of `content` from `from` on — the
 * blocks a dead response contributes to the message (ADR-0039). Tool calls
 * are never recorded: a rebuild transcript never leaves them out.
 */
function textThinkingBlockIndices(content: AssistantMessage['content'], from: number): number[] {
  const indices: number[] = [];
  for (let index = from; index < content.length; index += 1) {
    const block = content[index];
    if (block.type === 'text' || block.type === 'thinking') indices.push(index);
  }
  return indices;
}

/**
 * ADR-0041: the first text block from `from` on gets the notice, every further
 * one becomes empty. In place: block count and order stay, so the recorded
 * dead-turn indices keep pointing at the same blocks.
 */
function replaceDeadText(content: AssistantMessage['content'], from: number): void {
  let replacement = DEAD_TURN_REPLACEMENT_TEXT;
  for (const block of content.slice(from)) {
    if (block.type !== 'text') continue;
    block.text = replacement;
    replacement = '';
  }
}

function toBridgeTool(tool: Tool): BridgeTool {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

/** Maps one trailing Pi toolResult to a bridge delivery via the parked batch. */
function toBridgeResult(
  batch: readonly ParkedCall[],
  result: ToolResultMessage
): BridgeToolResult | null {
  const call = batch.find((c) => c.callId === result.toolCallId);
  if (!call) return null;
  return {
    callId: call.callId,
    content: result.content,
    isError: result.isError,
  };
}

/** ACP stop reason → Pi terminal event (ADR-0002). */
function mapStopReason(stopReason: acp.StopReason): {
  reason: Extract<StopReason, 'stop' | 'length'>;
  rawStopReason: string | undefined;
} {
  switch (stopReason) {
    case 'max_tokens':
      return { reason: 'length', rawStopReason: stopReason };
    default:
      // end_turn (and refusal / max_turn_requests, which Pi has no better
      // reason for) end the turn normally
      return { reason: 'stop', rawStopReason: stopReason === 'end_turn' ? undefined : stopReason };
  }
}

/**
 * Fixed corrective prompt for a dead turn (ADR-0010): the model wrote tool
 * calls as literal text instead of calling them. Verbatim by contract —
 * stable, machine-matchable, carries no session content.
 */
const DEAD_TURN_CORRECTION_PROMPT =
  'Your last reply contained tool calls written as plain text instead of real tool calls. Re-issue them now as real tool calls through the tool-calling interface.';

/**
 * The corrective prompt of a request without Pi tools (ADR-0042): nothing can
 * be re-issued there, so it asks for plain text. Verbatim by contract.
 */
const DEAD_TURN_NO_TOOLS_CORRECTION_PROMPT =
  'Your last reply contained tool calls or tool results written as plain text. No tools are available for this request. Answer again in plain text, without any lines that look like tool calls or tool results.';

/**
 * The notice that replaces the text of a dead response (ADR-0041): that text
 * can hold invented tool calls and results, which Pi history and every later
 * reader of it would take for real. Verbatim by contract.
 */
const DEAD_TURN_REPLACEMENT_TEXT =
  'mistral-bridge: removed text that wrote tool calls or results as plain text. Nothing in it was executed.';

/**
 * Fixed failure feedback when the response after the corrective prompt is
 * dead again (ADR-0010): end the turn as an explicit error instead of
 * silently delivering a dead message.
 */
const DEAD_TURN_FAILURE_TEXT =
  'mistral-bridge: the model wrote tool calls as plain text again after one corrective prompt; this turn ends as an error.';

/**
 * Fixed failure feedback when no tool call followed the corrective prompt of a
 * request with Pi tools (ADR-0039): the corrective response neither issued a Pi
 * tool call nor called `read_file` and the detector did not match it. Verbatim
 * by contract — stable, machine-matchable, carries no session content.
 */
const DEAD_TURN_NO_TOOL_CALL_TEXT =
  'mistral-bridge: no tool call followed the corrective prompt; this turn ends as an error.';

/**
 * Fixed failure feedback when the corrective response of a request without Pi
 * tools has no text and the detector did not match it (ADR-0042). Verbatim by
 * contract.
 */
const DEAD_TURN_NO_TEXT_TEXT =
  'mistral-bridge: the corrective response had no text; this turn ends as an error.';

/**
 * Anomaly when a provider turn arrives with an empty Pi tool list after a
 * turn that had tools (ADR-0018): the model cannot call Pi tools this turn.
 * Fixed, content-free text.
 */
const PROVIDER_NO_TOOLS_MESSAGE =
  'provider turn arrived with an empty Pi tool list after a turn with tools — the model cannot call Pi tools this turn';

/**
 * Anomaly when the non-empty Pi tool set of a session changes between turns
 * (ADR-0027): the ACP session is rebuilt so Vibe sees the current tools.
 * Fixed, content-free text (no tool names).
 */
const PROVIDER_TOOL_SET_CHANGED_MESSAGE =
  'the Pi tool set changed mid-session — the ACP session was rebuilt so Vibe sees the current tools';

/**
 * The provider-mode runtime: session map + per-Pi-session bridge/pool +
 * turn orchestration. One instance per extension load; `openSession` /
 * `dispose` follow Pi's `session_start` / `session_shutdown` (src/index.ts).
 */
export class MistralProvider {
  private readonly options: MistralProviderOptions;
  private readonly sessions = new SessionMap();
  private aliasByApiId: ReadonlyMap<string, string>;
  private readonly errorSink: ErrorSink;
  private bridge: McpBridge | null = null;
  private pool: VibeProcessPool | null = null;
  /** Debug-log sink of the bridge log file; undefined unless `config.debug` is on. */
  private debugLogger: ((line: string) => void) | undefined;
  /**
   * One memoized in-flight resource creation: concurrent first calls share it,
   * so a racing second `ensureResources` can never leak a second bridge/pool.
   */
  private resourcesPromise: Promise<void> | null = null;
  /** Bumped by every disposeResources(): a creation in flight compares it to detect that it went stale. */
  private resourcesGeneration = 0;
  private readonly live = new Map<string, LiveTurn>();
  /**
   * ACP session id → that session's MCP scope (ADR-0018). A scope is closed
   * with its session, so its listener never outlives the session it serves.
   */
  private readonly scopes = new Map<string, BridgeScope>();
  /**
   * Per-Pi-session-key rebuild serialization (Sourcery #4): maps a key to
   * the tail promise of its in-flight rebuild chain, so overlapping turns
   * on one key can no longer each open an ACP session + scope and orphan
   * the first (ADR-0018).
   */
  private readonly rebuildChains = new Map<string, Promise<void>>();
  private disposed = false;
  /** Hooks run by dispose() (e.g. abort an in-flight model discovery). */
  private readonly disposeHooks: Array<() => void> = [];

  constructor(options: MistralProviderOptions) {
    this.options = options;
    this.aliasByApiId = options.aliasByApiId ?? new Map();
    this.errorSink = resolveErrorSink(options.onAnomaly, options.logDir);
  }

  /** True once dispose() ran; the extension entry checks this before registering. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Registers a hook that {@link dispose} runs (immediately when already
   * disposed). Used by the entry point to abort an in-flight model discovery
   * so its `vibe-acp` child is killed with the provider (AGENTS.md §15).
   */
  onDispose(hook: () => void): void {
    if (this.disposed) hook();
    else this.disposeHooks.push(hook);
  }

  /** Installs the discovery result (api id → alias) once discovery finished. */
  setAliasByApiId(aliasByApiId: ReadonlyMap<string, string>): void {
    this.aliasByApiId = aliasByApiId;
  }

  /**
   * The stable API model id of a Pi model: the registered id with the
   * `<provider>/` prefix stripped (ADR-0007: Pi model ids are
   * `<providerName>/<api id>`; the API id is the catalog/cache key).
   */
  modelApiIdFor(model: Model<Api>): string {
    const prefix = `${model.provider}/`;
    return model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id;
  }

  /**
   * The Vibe model alias for a Pi model (pool key, ADR-0007): looked up in
   * the alias map by API id, so a volatile alias change between discoveries
   * re-routes existing Pi models without changing their ids.
   */
  modelAliasFor(model: Model<Api>): string {
    const apiId = this.modelApiIdFor(model);
    return this.aliasByApiId.get(apiId) ?? this.aliasByApiId.get(model.id) ?? apiId;
  }

  /**
   * The Vibe thinking level for this call (ADR-0024): Pi's requested level
   * (`off` when Pi sends none) looked up in the model's `thinkingLevelMap`,
   * which the catalog built from the levels Vibe reported. A level the map
   * marks unsupported, or a model without a map, sets no override, so Vibe
   * keeps its own default.
   */
  thinkingFor(
    model: Model<Api>,
    options: SimpleStreamOptions | undefined
  ): ThinkingOverride | undefined {
    const map = model.thinkingLevelMap;
    if (!model.reasoning || !map) return undefined;
    const level = map[options?.reasoning ?? 'off'];
    return typeof level === 'string' ? { apiId: this.modelApiIdFor(model), level } : undefined;
  }

  // ------------------------------------------------------------ resources

  private bridgeServer(bridge: McpBridge): BridgeMcpServer {
    return { name: bridge.serverName, url: bridge.url, token: bridge.token };
  }

  /** Creates the per-Pi-session bridge + process pool if absent (lazy). */
  private async ensureResources(): Promise<void> {
    if (this.disposed) throw new AcpClientError('protocol', 'MistralProvider is disposed');
    if (this.bridge && this.pool) return;
    let promise = this.resourcesPromise;
    if (!promise) {
      promise = this.createResources();
      this.resourcesPromise = promise;
      // a failed creation must not poison later calls: reset so the next call retries
      promise.catch(() => {
        if (this.resourcesPromise === promise) this.resourcesPromise = null;
      });
    }
    await promise;
    if (this.disposed) {
      // dispose() ran while the creation was in flight and may have seen null
      // before the assignment: close whatever was created now and fail the
      // call — no orphaned bridge socket or vibe-acp child (AGENTS.md §15)
      const bridge = this.bridge;
      const pool = this.pool;
      this.bridge = null;
      this.pool = null;
      if (pool) await pool.dispose().catch(() => {});
      if (bridge) await bridge.close().catch(() => {});
      throw new AcpClientError('protocol', 'MistralProvider is disposed');
    }
  }

  /** One bridge + one pool, assigned to the provider fields (memoized by ensureResources). */
  private async createResources(): Promise<void> {
    const { config } = this.options;
    const logDir = this.options.logDir ?? defaultDebugLogDir();
    const logger = config.debug
      ? (line: string): void => {
          // owner-only: the bridge debug log is as sensitive as the ACP log
          ensureLogDir(logDir);
          appendLogLine(join(logDir, debugLogFileName('mcp-bridge')), line);
        }
      : undefined;
    const createBridge = this.options.createBridge ?? createMcpBridge;
    // openSession()/dispose() may reset the resources while this creation
    // awaits: the bridge stays in a local until the creation is known to be
    // current, and a stale run closes it instead of installing anything
    const generation = this.resourcesGeneration;
    const isStale = (): boolean => generation !== this.resourcesGeneration;
    const failStale = async (bridge: McpBridge): Promise<never> => {
      await bridge.close().catch(() => {});
      throw new AcpClientError(
        'protocol',
        this.disposed
          ? 'MistralProvider is disposed'
          : 'MistralProvider resources were reset during startup'
      );
    };
    const bridge = await createBridge({
      toolPreTimeoutMs: config.toolPreTimeoutMs,
      ...this.options.bridgeOptions,
      logger,
    });
    if (isStale()) await failStale(bridge);
    // The default scope is never handed to Vibe in provider mode (only its
    // name and token are used below, for the allowlist glob and log
    // redaction): close its idle listener right away (ADR-0018).
    try {
      await bridge.closeDefaultScope();
    } catch (error) {
      await bridge.close().catch(() => {});
      throw error;
    }
    // Check and assign without an await in between: an await here would let
    // openSession()/dispose() reset the resources in the gap and this run would
    // then install a stale bridge + pool after the reset. Only the stale
    // branch awaits (closing its own bridge).
    if (isStale()) await failStale(bridge);
    // only a current creation may log: a stale run must not leave its (closed) bridge's logger set
    this.debugLogger = logger;
    this.bridge = bridge;
    // batch handlers are registered per ACP session scope in startRebuild (ADR-0018)
    this.pool = new VibeProcessPool({
      vibeAcpPath: config.vibeAcpPath,
      processIdleTimeoutMs: config.processIdleTimeoutMs,
      abortWatchdogMs: config.abortWatchdogMs,
      debug: config.debug,
      // only the server NAME is used here (VIBE_ENABLED_TOOLS allowlist,
      // ADR-0007); the server itself travels only through each
      // session/new's own scope (ADR-0018), never through the child env
      mcpServer: this.bridgeServer(bridge),
      // ADR-0014: provider-mode read allowlist from the merged config
      providerReadAllowlist: {
        allowed: config.providerAllowedReadPaths,
        denied: config.providerDeniedReadPaths,
      },
      cwd: this.options.cwd,
      logDir,
      spawnChild: this.options.spawnChild,
      onAnomaly: this.errorSink,
    });
  }

  /** `session_start`: a fresh Pi session gets a fresh bridge + pool. */
  async openSession(): Promise<void> {
    await this.disposeResources();
    this.sessions.clear();
    this.live.clear();
  }

  private async disposeResources(): Promise<void> {
    const pool = this.pool;
    const bridge = this.bridge;
    this.pool = null;
    this.bridge = null;
    this.resourcesPromise = null;
    this.debugLogger = undefined;
    this.resourcesGeneration += 1;
    // bridge.close() answers every scope's parked calls (ADR-0018)
    this.scopes.clear();
    if (pool) await pool.dispose().catch(() => {});
    if (bridge) await bridge.close().catch(() => {});
  }

  /** `session_shutdown`: no orphaned processes, sockets, or hanging streams (AGENTS.md §15). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const hook of this.disposeHooks.splice(0)) {
      try {
        hook();
      } catch {
        // a failing hook must not block the rest of the teardown
      }
    }
    // End every in-flight stream FIRST, so no caller is left waiting on a
    // stream whose consume loop may never run again after the teardown (the
    // child kill settles the prompt asynchronously — racing live.clear()).
    for (const live of this.live.values()) {
      const turn = live.current;
      if (!turn.ended) {
        this.sealTurn(live);
        this.endAborted(
          turn.stream,
          live.state,
          turn.message,
          'pi session ended (provider disposed)'
        );
        turn.ended = true;
      }
    }
    await this.disposeResources();
    this.live.clear();
    this.sessions.clear();
  }

  // ------------------------------------------------------------ streamSimple

  streamSimple(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const gate = this.options.awaitLiveModels?.() ?? null;
    if (gate === null) {
      this.beginTurn(stream, model, context, options, false);
      return stream;
    }
    // A cached start knows no Vibe alias yet (ADR-0032): wait for the live
    // discovery — bounded by its own timeout — before routing. An abort while
    // waiting hands over to the normal "aborted before the turn started" path.
    const signal = options?.signal;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<'aborted'>((resolve) => {
      if (!signal) return;
      if (signal.aborted) resolve('aborted');
      else {
        onAbort = (): void => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    void Promise.race([gate.then(() => 'live' as const), aborted]).then(
      (outcome) => {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        this.beginTurn(stream, model, context, options, outcome === 'aborted');
      },
      (error: unknown) => {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        const classified = error instanceof AcpClientError ? error : classifyAcpError(error);
        this.failBeforeTurn(
          stream,
          model,
          `model discovery failed before the first turn: ${classified.message}`
        );
      }
    );
    return stream;
  }

  /** Ends a stream with an error before any session state exists. */
  private failBeforeTurn(
    stream: AssistantMessageEventStream,
    model: Model<Api>,
    errorMessage: string
  ): void {
    const message = newAssistantMessage(model);
    message.stopReason = 'error';
    message.errorMessage = errorMessage;
    stream.push({ type: 'error', reason: 'error', error: message });
    stream.end();
  }

  private beginTurn(
    stream: AssistantMessageEventStream,
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    abortedWhileWaiting: boolean
  ): void {
    const apiId = this.modelApiIdFor(model);
    if (
      this.options.awaitLiveModels !== undefined &&
      !abortedWhileWaiting &&
      !this.aliasByApiId.has(apiId)
    ) {
      this.failBeforeTurn(
        stream,
        model,
        `model "${apiId}" is not offered by Vibe (anymore) — the model list may be stale. ` +
          `Run /mistral-bridge.models refresh, then pick a model again.`
      );
      return;
    }
    const systemPrompt = getCurrentSystemPrompt(context.messages);
    const tools = getCurrentTools(context.messages);
    const key = sessionKey(options, context.messages, systemPrompt);
    const modelAlias = this.modelAliasFor(model);
    const thinking = this.thinkingFor(model, options);
    const state = this.sessions.get(key, modelAlias);
    const decision = decideFlow(state, {
      messages: context.messages,
      modelAlias,
      thinking: thinking?.level ?? null,
      systemPrompt,
      toolsDigest: toolSetDigest(tools),
    });
    void this.runTurn({
      model,
      context,
      options,
      stream,
      key,
      state,
      modelAlias,
      thinking,
      systemPrompt,
      tools,
      decision,
    }).catch((error: unknown) => {
      // last resort: never leave a returned stream open
      void this.endWithError(stream, state, model, options, error);
    });
  }

  private async runTurn(args: {
    model: Model<Api>;
    context: TranscriptContext;
    options: SimpleStreamOptions | undefined;
    stream: AssistantMessageEventStream;
    key: string;
    state: SessionState;
    modelAlias: string;
    thinking: ThinkingOverride | undefined;
    systemPrompt: string;
    tools: Tool[];
    decision: FlowDecision;
  }): Promise<void> {
    const { model, context, options, stream, key, state, tools, decision } = args;
    await this.ensureResources();
    const bridge = this.bridge as McpBridge;
    const pool = this.pool as VibeProcessPool;

    const signal = options?.signal;
    if (signal?.aborted) {
      this.endAborted(stream, state, newAssistantMessage(model), 'aborted before the turn started');
      return;
    }

    // A turn with an EMPTY Pi tool list in a session that previously had
    // tools (ADR-0018): the model cannot call Pi tools this turn. A first
    // no-tools turn of a session is not an anomaly (nothing was lost).
    // A different non-empty tool set than the ACP session was opened with
    // (ADR-0027): decideFlow rebuilds (ADR-0023); say so, because the cause
    // (e.g. an extension swapping Pi's tool list) is otherwise invisible.
    if (
      tools.length > 0 &&
      state.toolsDigest !== null &&
      state.toolsDigest !== toolSetDigest(tools)
    ) {
      this.anomaly({
        severity: 'warning',
        category: 'provider-tool-set-changed',
        message: PROVIDER_TOOL_SET_CHANGED_MESSAGE,
      });
    }
    if (tools.length === 0) {
      if (state.hadTools) {
        this.anomaly({
          severity: 'warning',
          category: 'provider-no-tools',
          message: PROVIDER_NO_TOOLS_MESSAGE,
        });
      }
    } else {
      state.hadTools = true;
    }

    if (decision.flow === 'continueToolResults') {
      const live = this.live.get(key);
      const batch = state.pendingToolBatch;
      if (!live || live.prompt.isSettled || !batch || batch.length === 0) {
        // decideFlow saw a pending batch, but the turn already ended (e.g. the
        // bridge's pre-emptive timeout answered it): rebuild instead of hanging
        await this.startRebuild(args, bridge, pool);
        return;
      }
      // attach the new stream to the still-running parked prompt
      const turnStream = this.newTurnStream(stream, model);
      const results = decision.results
        .map((r) => toBridgeResult(batch, r))
        .filter((r): r is BridgeToolResult => r !== null);
      attachRequest(turnStream.message, {
        flow: 'tool-results',
        // ADR-0034: sentChars is the text the bridge actually handed to Vibe.
        // deliverResults ignores a result whose call it already answered (the
        // pre-emptive timeout), so only still-pending calls count.
        sentChars: results
          .filter((r) => live.scope.isPending(r.callId))
          .flatMap((r) => r.content)
          .reduce((n, c) => n + (c.type === 'text' ? c.text.length : 0), 0),
        omittedChars: 0,
      });
      live.current = turnStream;
      live.contextMessages = context.messages;
      live.options = options;
      stream.push({ type: 'start', partial: turnStream.message });
      // replay the events that arrived while the old turn was already parked:
      // they belong to this still-running prompt and must land in the new
      // stream (the old turn's delivered message is never touched again)
      for (const event of live.pendingEvents.splice(0)) this.handleAcpEvent(live, event, model);
      // the new stream is not an ACP event: wake the gate so it re-arms its
      // heartbeat timer against the stream that is now current. The latch is
      // set FIRST: the gate may be suspended in a yield (no wake promise
      // armed) - it then consumes the request on its next loop pass
      live.wakeRequested = true;
      live.wakeHeartbeatGate?.();
      this.attachAbort(live, state, signal);
      // the session's scope keeps mirroring the CURRENT Pi tool set (ADR-0002)
      live.scope.setTools(tools.map(toBridgeTool));
      live.scope.deliverResults(results);
      // New turn scope for the de-dup cache (ADR-0006): a call identical to one
      // of the answered calls must park again in this round and get the fresh
      // result, never the cached one. The turn number is part of the callId
      // hash, so callIds stay unique; repeats INSIDE one round still de-dup.
      // This also bounds the resolvedCache (no per-result retention forever).
      live.scope.newTurn();
      // a later wave of the same model step that arrived while the old turn
      // was parked becomes the next batch; calls the bridge no longer holds
      // (timed out or released) are skipped, their result would be discarded
      const lateCalls = live.lateCalls
        .splice(0)
        .filter((call) => live.scope.isPending(call.callId));
      if (lateCalls.length > 0) this.emitBatch(live, lateCalls);
      return; // the existing consume loop finishes this stream
    }

    if (decision.flow === 'delta') {
      const live = this.live.get(key);
      if (live && live.prompt.isSettled && !live.session.dirty) {
        // same ACP session, only the new message(s) as the next prompt: push
        // the current tools into the session's scope (ADR-0002) and start a
        // new de-dup turn on it (ADR-0006)
        live.scope.setTools(tools.map(toBridgeTool));
        live.scope.newTurn();
        const input = renderDelta(decision.newMessages);
        const sentChars =
          typeof input === 'string'
            ? input.length
            : input.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0);
        const prompt = live.session.prompt(input);
        this.startTurn(
          key,
          state,
          live.session,
          live.scope,
          prompt,
          context.messages,
          stream,
          model,
          options,
          { flow: 'delta', sentChars, omittedChars: 0 }
        );
        return;
      }
      // no usable live session (should not happen after decideFlow): rebuild
      await this.startRebuild(args, bridge, pool);
      return;
    }

    await this.startRebuild(args, bridge, pool);
  }

  /**
   * Serializes rebuilds per Pi session key (Sourcery #4 / ADR-0018): the
   * next rebuild on a key waits for the previous one, so overlapping turns
   * can no longer each open an ACP session + scope and orphan the first. A
   * rejected predecessor is catch-swallowed (it must not poison the chain);
   * this rebuild's own rejection still propagates to its caller.
   */
  private async startRebuild(
    args: RebuildArgs,
    bridge: McpBridge,
    pool: VibeProcessPool
  ): Promise<void> {
    const previous = this.rebuildChains.get(args.key) ?? Promise.resolve();
    const tail = previous.then(
      () => this.runRebuild(args, bridge, pool),
      () => this.runRebuild(args, bridge, pool)
    );
    this.rebuildChains.set(args.key, tail);
    try {
      await tail;
    } finally {
      // only the still-stored tail removes itself: a later rebuild owns the map
      if (this.rebuildChains.get(args.key) === tail) this.rebuildChains.delete(args.key);
    }
  }

  /** Rebuild flow: close the old ACP session, open a new one, prompt = system prompt + PROVIDER_TOOL_GUIDANCE + tool guide + HISTORY_PREAMBLE + transcript. */
  private async runRebuild(
    args: RebuildArgs,
    bridge: McpBridge,
    pool: VibeProcessPool
  ): Promise<void> {
    const {
      model,
      context,
      stream,
      key,
      state,
      modelAlias,
      thinking,
      systemPrompt,
      tools,
      options,
    } = args;
    const existing = this.live.get(key);
    if (existing) {
      this.live.delete(key);
      // abandon the parked prompt: releaseParked answers all parked calls with
      // an error (they must not land in the new stream), then cancel() asks
      // Vibe to stop the prompt, then close() cleans up the ACP session
      // (AGENTS.md §15). This prevents a late tool call from the abandoned
      // turn being attributed to the new stream.
      existing.scope.releaseParked('turn abandoned: steering or model switch (ADR-0003)');
      await existing.session.cancel().catch(() => {});
      await existing.session.close().catch(() => {});
      // read after close(): no compaction of this session can arrive anymore
      state.replacedSessionCompacted = existing.session.compacted;
    }
    // close the old ACP session's scope (ADR-0018): its listener and token die
    // with the session, so nothing can reach its tool list or parked calls anymore
    const oldSessionId = state.acpSessionId;
    if (oldSessionId !== null) {
      const oldScope = this.scopes.get(oldSessionId);
      if (oldScope) {
        this.scopes.delete(oldSessionId);
        // state closes now; the listener shutdown runs in the background so a
        // rebuild is never delayed by its grace period (bridge.close() awaits it)
        void oldScope.close();
      }
    }
    state.acpSessionId = null;
    state.pendingToolBatch = null;
    state.dirty = false;
    state.dirtyCause = null;
    state.divergenceHint = null;
    // Render the transcript before this turn's pool.get and bridge.openScope(),
    // so a rendering failure needs no cleanup for this turn's process or scope.
    // It is cut to the budget after session/new, which tells the session's
    // context size (ADR-0035). The tool guide and prompt text are built there
    // too, once the session's MCP server name is known (ADR-0019/0023, refs #102).
    const fullTranscript = renderTranscript(context.messages);
    const proc = await pool.get(modelAlias, thinking);
    // one scope per ACP session (ADR-0018): its own listener, token, tool list
    // and batch handler; the session/new entry below points Vibe at it under
    // a server name of its own (ADR-0019: Vibe keys MCP auth state by name)
    const scope = await bridge.openScope();
    const mcpServerName = sessionMcpServerName(bridge.serverName, scope.label);
    let session: AcpSession;
    try {
      session = await proc.newSession({
        cwd: this.options.cwd,
        mcpServer: { name: mcpServerName, url: scope.url, token: scope.token },
        // after a compacted session, the first prompt raises nothing, whether or not
        // Pi saw the earlier raise (ADR-0036)
        brakeCompaction: state.replacedSessionCompacted,
      });
    } catch (error) {
      // never leak a scope whose ACP session was not created
      void scope.close();
      throw error;
    }
    state.acpSessionId = session.sessionId;
    this.scopes.set(session.sessionId, scope);
    this.logSessionScope(session.sessionId, scope.label, mcpServerName);
    scope.onBatch((calls) => this.onBatch(scope, calls));
    // the session's scope serves the current Pi tools from its first prompt on
    scope.setTools(tools.map(toBridgeTool));
    // the state now belongs to the NEW model alias, so later calls on the same
    // model delta/continue instead of rebuilding on every call (ADR-0007)
    state.modelAlias = modelAlias;
    state.thinking = thinking?.level ?? null;
    state.systemPromptDigest = hashText(systemPrompt);
    state.toolsDigest = toolSetDigest(tools);
    let prompt: AcpPrompt;
    let info: RequestInfo;
    try {
      const sessionSize = session.contextSize;
      if (sessionSize !== undefined) {
        this.options.onUsageContextSize?.(this.modelApiIdFor(model), sessionSize);
      }
      const maxChars = this.rebuildBudgetChars(model, sessionSize);
      const transcript =
        fullTranscript.length <= maxChars
          ? fullTranscript
          : renderTranscript(context.messages, { maxChars });
      state.omittedTokens = Math.ceil(Math.max(0, fullTranscript.length - transcript.length) / 4);
      // Frame the rebuilt history as a read-only log (HISTORY_PREAMBLE) so the
      // model does not imitate the bridge records as text (real-run
      // finding after an abort-triggered rebuild, ADR-0003; record shape and
      // detection per ADR-0010 and ADR-0040).
      // PROVIDER_TOOL_GUIDANCE comes first: Vibe's gated builtins (bash, edit,
      // write_file, ...) stay visible to the model and always fail (ADR-0006/0011).
      // ADR-0023: the tool guide names the programmatic path of every Pi tool
      // under THIS session's per-session MCP server name (ADR-0019), not the
      // family-only spawn name (refs #102).
      const toolGuide = renderToolGuide(tools, mcpServerName);
      const framing = [PROVIDER_TOOL_GUIDANCE, toolGuide, HISTORY_PREAMBLE]
        .filter((part) => part.length > 0)
        .join('\n\n');
      const promptText = systemPrompt
        ? `${systemPrompt}\n\n${framing}\n\n${transcript}`
        : `${framing}\n\n${transcript}`;
      prompt = session.prompt(promptText);
      info = {
        flow: 'rebuild',
        rebuildReason:
          args.decision.flow === 'rebuild'
            ? args.decision.category
            : args.decision.flow === 'delta'
              ? 'session-unusable'
              : 'tool-run-ended',
        sentChars: promptText.length,
        omittedChars: Math.max(0, fullTranscript.length - transcript.length),
      };
    } catch (error) {
      // never leak the ACP session when the prompt cannot even start
      // (closed session / dead child): close it and its scope, and detach
      // the state before propagating (Sourcery #1 / ADR-0018)
      await session.close().catch(() => {});
      void scope.close();
      this.scopes.delete(session.sessionId);
      state.acpSessionId = null;
      throw error;
    }
    this.startTurn(
      key,
      state,
      session,
      scope,
      prompt,
      context.messages,
      stream,
      model,
      options,
      info
    );
  }

  /**
   * The rebuild transcript budget (ADR-0033). `window` is the context size the
   * new session reported (ADR-0035), else the model's published window; either
   * is limited by the registry window and the largest reported size.
   */
  private rebuildBudgetChars(model: Model<Api>, sessionSize: number | undefined): number {
    const modelWindow = isPositiveNumber(model.contextWindow)
      ? model.contextWindow
      : FALLBACK_CONTEXT_WINDOW;
    const window = sessionSize ?? modelWindow;
    const registryWindow = this.options.registryContextWindow?.(this.modelApiIdFor(model));
    return transcriptBudgetChars(
      Math.min(window, registryWindow ?? window, VIBE_LARGEST_REPORTED_CONTEXT_SIZE)
    );
  }

  /** Debug log (content-free): links an ACP session id to its MCP scope label and server name. */
  private logSessionScope(acpSessionId: string, scopeLabel: number, mcpServer: string): void {
    try {
      this.debugLogger?.(
        JSON.stringify({
          t: new Date().toISOString(),
          ev: 'session_scope',
          acpSessionId,
          scope: scopeLabel,
          mcpServer,
        })
      );
    } catch {
      // debug logging must never break a turn (AGENTS.md §15)
    }
  }

  /** Registers a new (prompt, stream) pair on a live turn and starts its consume loop. */
  private startTurn(
    key: string,
    state: SessionState,
    session: AcpSession,
    scope: BridgeScope,
    prompt: AcpPrompt,
    contextMessages: readonly Message[],
    stream: AssistantMessageEventStream,
    model: Model<Api>,
    options: SimpleStreamOptions | undefined,
    info: RequestInfo
  ): void {
    const turnStream = this.newTurnStream(stream, model);
    attachRequest(turnStream.message, info);
    const live: LiveTurn = {
      key,
      state,
      session,
      scope,
      prompt,
      aborted: false,
      current: turnStream,
      contextMessages,
      options,
      pendingEvents: [],
      lateCalls: [],
    };
    this.live.set(key, live);
    stream.push({ type: 'start', partial: turnStream.message });
    this.attachAbort(live, state, options?.signal);
    void this.consumeLoop(live, model)
      .catch((error: unknown) => {
        // last resort: consumeLoop already handles per-prompt errors; a throw
        // from emit/finishTurn must never become an unhandled rejection nor
        // leave the returned stream open (AGENTS.md §15)
        markDirty(live.state, 'failure');
        try {
          this.sealTurn(live);
        } catch {
          // the seal must not throw out of this last-resort handler
        }
        const turn = live.current;
        if (!turn.ended) {
          turn.message.stopReason = 'error';
          // content-free: never the raw error text (ADR-0013); the detail
          // stays out of every user-visible surface
          turn.message.errorMessage = `Mistral bridge internal error (${errorNameOf(error)}) — see the error log`;
          turn.stream.push({ type: 'error', reason: 'error', error: turn.message });
          turn.stream.end();
          turn.ended = true;
        }
        this.anomaly({
          severity: 'error',
          category: 'consume-failed',
          message: `consumeLoop failed: ${errorNameOf(error)}`,
        });
      })
      // the turn is over, its dead-turn retry and tool steps included: a later
      // compaction of this session raises the reading (ADR-0036)
      .finally(() => live.session.releaseCompactionBrake());
  }

  private newTurnStream(stream: AssistantMessageEventStream, model: Model<Api>): TurnStream {
    return {
      stream,
      message: newAssistantMessage(model),
      openText: null,
      openThinking: null,
      openThinkingSynthetic: false,
      ended: false,
      correctiveSent: false,
      correctiveReadFileCall: false,
      checkedContentLength: 0,
      modelWindow: isPositiveNumber(model.contextWindow) ? model.contextWindow : 0,
    };
  }

  /** Abort: `session/cancel` (watchdog inside acp-client) + dirty (ADR-0003). */
  private attachAbort(live: LiveTurn, state: SessionState, signal: AbortSignal | undefined): void {
    if (!signal) return;
    const onAbort = (): void => {
      live.aborted = true;
      markDirty(state, 'abort');
      live.session.markDirty();
      void live.session.cancel().catch(() => {
        // the prompt reports the outcome (aborted/cancelled/crashed) itself
      });
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  // ------------------------------------------------------------ event pump

  /**
   * Consumes ACP prompts to their end, routing events to the current stream.
   * A dead turn (ADR-0010) re-prompts the same ACP session exactly once.
   */
  private async consumeLoop(live: LiveTurn, model: Model<Api>): Promise<void> {
    for (;;) {
      let outcome: PromptResult | null = null;
      let failure: unknown = null;
      try {
        for await (const event of this.heartbeatGate(live)) this.handleAcpEvent(live, event, model);
        outcome = await live.prompt.result();
      } catch (error) {
        failure = error;
      }
      // A stale loop — its LiveTurn was replaced in the map by a newer turn
      // (steering / model-switch rebuild) — must not finishTurn: it could null
      // the new turn's pendingToolBatch or overwrite recordSentPrefix. The map
      // identity is the guard; `live.prompt` may have been reassigned by the
      // dead-turn corrective retry (ADR-0010) below, so comparing prompts
      // would not identify a stale loop.
      if (this.live.get(live.key) !== live) return;
      if (failure !== null) {
        failure = await this.reportRateLimitBeforeEnd(live, model, failure);
        // dispose()/a replacing turn may have run while the callback was awaited
        if (this.live.get(live.key) !== live) return;
      }
      if (!this.finishTurn(live, model, outcome, failure)) return;
      // Dead turn (ADR-0010): finishTurn asked for the one corrective prompt
      try {
        const correction = hasNoPiTools(live)
          ? DEAD_TURN_NO_TOOLS_CORRECTION_PROMPT
          : DEAD_TURN_CORRECTION_PROMPT;
        live.prompt = live.session.prompt(correction);
        // same message, still open (no await since finishTurn asked for this)
        addSentChars(live.current.message, correction.length);
      } catch (error) {
        // sending the corrective prompt failed: end the turn like any prompt
        // failure
        const classified = await this.reportRateLimitBeforeEnd(live, model, error);
        // dispose()/a replacing turn may have run while the callback was awaited
        // (a quota error is not expected from a synchronous prompt() throw, the
        // guard keeps this path symmetric with the main one)
        if (this.live.get(live.key) !== live) return;
        this.finishTurn(live, model, null, classified);
        return;
      }
    }
  }

  private handleAcpEvent(live: LiveTurn, event: AcpSessionEvent, model: Model<Api>): void {
    const turn = live.current;
    if (turn.ended) {
      // The terminal event (toolUse park / done / error) was already pushed:
      // the delivered message must never be mutated afterwards. Park the raw
      // event; the continue branch replays it into the next attached stream.
      live.pendingEvents.push(event);
      return;
    }
    switch (event.type) {
      case 'text_delta': {
        if (turn.openThinking !== null) this.closeThinking(live);
        if (turn.openText === null) {
          turn.message.content.push({ type: 'text', text: '' });
          turn.openText = turn.message.content.length - 1;
          this.emit(live, {
            type: 'text_start',
            contentIndex: turn.openText,
            partial: turn.message,
          });
        }
        const block = turn.message.content[turn.openText];
        if (block?.type === 'text') block.text += event.delta;
        this.emit(live, {
          type: 'text_delta',
          contentIndex: turn.openText,
          delta: event.delta,
          partial: turn.message,
        });
        return;
      }
      case 'thinking_delta': {
        if (turn.openText !== null) this.closeText(live);
        // the open block may be the heartbeat's synthetic keep-alive indicator
        // (ADR-0031): the model's own thinking must not run into it — close it
        // so the indicator stays a standalone line
        if (turn.openThinking !== null && turn.openThinkingSynthetic) {
          this.closeThinking(live);
        }
        if (turn.openThinking === null) {
          turn.message.content.push({ type: 'thinking', thinking: '' });
          turn.openThinking = turn.message.content.length - 1;
          this.emit(live, {
            type: 'thinking_start',
            contentIndex: turn.openThinking,
            partial: turn.message,
          });
        }
        const block = turn.message.content[turn.openThinking];
        if (block?.type === 'thinking') block.thinking += event.delta;
        this.emit(live, {
          type: 'thinking_delta',
          contentIndex: turn.openThinking,
          delta: event.delta,
          partial: turn.message,
        });
        return;
      }
      case 'usage': {
        // cost already forced to 0 (ADR-0003)
        turn.message.usage = piUsage(event.usage, live);
        // `usage_update.size` is the active model's context window as Vibe
        // applies it (ADR-0005 capability source): feed it to the model
        // catalog, cached per API id (T7, src/models.ts noteContextSize)
        if (event.contextSize !== undefined) {
          this.options.onUsageContextSize?.(this.modelApiIdFor(model), event.contextSize);
        }
        return;
      }
      case 'tool_activity': {
        // Vibe builtin tool activity never becomes a Pi toolCall. Only a
        // read_file call after the corrective prompt counts as the required
        // tool call (ADR-0039): discovery and compaction are no work on the
        // task.
        if (turn.correctiveSent && event.providerRead) turn.correctiveReadFileCall = true;
        return;
      }
      default:
        // tool_call / tool_call_update of bridge tools are surfaced via the
        // MCP batch (onBatch), not via these ACP notifications
        return;
    }
  }

  private closeText(live: LiveTurn): void {
    const turn = live.current;
    if (turn.openText === null) return;
    const block = turn.message.content[turn.openText];
    this.emit(live, {
      type: 'text_end',
      contentIndex: turn.openText,
      content: block?.type === 'text' ? block.text : '',
      partial: turn.message,
    });
    turn.openText = null;
  }

  private closeThinking(live: LiveTurn): void {
    const turn = live.current;
    if (turn.openThinking === null) return;
    const block = turn.message.content[turn.openThinking];
    this.emit(live, {
      type: 'thinking_end',
      contentIndex: turn.openThinking,
      content: block?.type === 'thinking' ? block.thinking : '',
      partial: turn.message,
    });
    turn.openThinking = null;
    turn.openThinkingSynthetic = false;
  }

  private emit(live: LiveTurn, event: AssistantMessageEvent): void {
    live.lastEmitAt = Date.now();
    live.current.stream.push(event);
  }

  // ------------------------------------------------------------- heartbeat

  /**
   * Heartbeat gate around the prompt's event iterator
   * (docs/plans/2026-12-12-provider-stream-heartbeat.md): while a Vibe tool
   * call is active (AcpSession.hasActiveToolCalls) and the current stream is
   * open, a silent stretch of `heartbeatIntervalMs` emits one benign stream
   * event so downstream inactivity detectors (pi-model-router's stream stall
   * window) see liveness.
   * Silence with NO tool in progress (a stalled model stream) is deliberately
   * NOT masked, and `heartbeatIntervalMs: 0` disables the gate entirely.
   */
  private async *heartbeatGate(live: LiveTurn): AsyncGenerator<AcpSessionEvent> {
    // defensive normalization: a hand-built config (older caller, plain JS) can
    // omit the key, and `undefined <= 0` is false while setTimeout(undefined)
    // fires at ~0 ms — that would flood the stream instead of pacing it
    const configured = this.options.config.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const intervalMs =
      Number.isFinite(configured) && configured > 0 ? Math.min(configured, MAX_TIMER_MS) : 0;
    if (intervalMs <= 0) {
      yield* live.prompt;
      return;
    }
    const iterator = live.prompt[Symbol.asyncIterator]();
    // one outstanding next() at a time, reused across heartbeat fires so no
    // event is lost or consumed twice
    let pending: Promise<IteratorResult<AcpSessionEvent>> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Silence is measured from the last Pi stream event or beat attempt, never
    // from the last ACP event: Vibe ticks usage_update every ~60.002 s, which
    // maps to no Pi event, and re-arming a full interval per ACP event let that
    // tick race the 60 s beat and win (live evidence 2026-12-13).
    let lastBeatAt = Date.now();
    try {
      for (;;) {
        // a wake that reached no armed wake promise (the gate was suspended
        // in a yield while the consumer handled an event) is honored here:
        // the beat window restarts against the stream that is current NOW,
        // so an already-expired window cannot fire a stale beat
        if (live.wakeRequested) {
          live.wakeRequested = false;
          lastBeatAt = Date.now();
        }
        pending ??= iterator.next();
        const eligible = !live.current.ended && live.session.hasActiveToolCalls();
        // both races share one shape: the timer resolves null (beat), a stream
        // attach resolves 'wake', the prompt delivers its next event otherwise
        const wakePromise = new Promise<'wake'>((resolve) => {
          live.wakeHeartbeatGate = (): void => {
            resolve('wake');
          };
        });
        const outcome = await Promise.race([
          pending,
          // an ineligible wait never resolves: its race ends with the event
          eligible
            ? new Promise<null>((resolve) => {
                const silentSince = Math.max(lastBeatAt, live.lastEmitAt ?? 0);
                const delay = Math.max(0, intervalMs - (Date.now() - silentSince));
                timer = setTimeout(() => resolve(null), delay);
              })
            : new Promise<null>(() => undefined),
          wakePromise,
        ]);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        live.wakeHeartbeatGate = undefined;
        if (outcome === 'wake') {
          lastBeatAt = Date.now(); // a freshly attached stream starts its own window
          continue; // re-evaluate against the new stream
        }
        if (outcome === null) {
          lastBeatAt = Date.now(); // a beat dropped by the emit-time re-check must not spin
          this.emitHeartbeat(live);
          continue; // the pending next() stays pending: no event is lost
        }
        pending = null;
        if (outcome.done) return;
        yield outcome.value;
      }
    } finally {
      live.wakeHeartbeatGate = undefined;
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * One heartbeat event: an EMPTY delta into the already-open content block —
   * appending '' changes no content, so the delivered message is identical,
   * and downstream consumers count any event as activity. With NO open block
   * (the model's first action was the tool call) there is nothing to append
   * to, so instead a thinking block with one visible keep-alive line is
   * opened (ADR-0031): the delta flips downstream first-token windows to their
   * stall window (they key on event type, not payload), shows the user the
   * wait, and gives the following beats a block to stay invisible in. The
   * line is emitted once; later beats append '' as usual. The wording is a
   * constant nothing may parse.
   */
  private emitHeartbeat(live: LiveTurn): void {
    const turn = live.current;
    if (turn.ended) return;
    // the gate's eligibility snapshot predates the timer race: the watched
    // tool call's terminal update can win that race by a hair (the pending
    // event is already resolved but not yet handled), so the session state is
    // re-checked here — no beat, and above all no indicator line, after the
    // tool phase really ended
    if (!live.session.hasActiveToolCalls()) return;
    if (turn.openText !== null) {
      this.emit(live, {
        type: 'text_delta',
        contentIndex: turn.openText,
        delta: '',
        partial: turn.message,
      });
      this.logHeartbeat(live, 'beat');
      return;
    }
    if (turn.openThinking !== null) {
      this.emit(live, {
        type: 'thinking_delta',
        contentIndex: turn.openThinking,
        delta: '',
        partial: turn.message,
      });
      this.logHeartbeat(live, 'beat');
      return;
    }
    turn.message.content.push({ type: 'thinking', thinking: '' });
    turn.openThinking = turn.message.content.length - 1;
    turn.openThinkingSynthetic = true;
    this.emit(live, {
      type: 'thinking_start',
      contentIndex: turn.openThinking,
      partial: turn.message,
    });
    const block = turn.message.content[turn.openThinking];
    if (block?.type === 'thinking') block.thinking += WAIT_INDICATOR_TEXT;
    this.emit(live, {
      type: 'thinking_delta',
      contentIndex: turn.openThinking,
      delta: WAIT_INDICATOR_TEXT,
      partial: turn.message,
    });
    this.logHeartbeat(live, 'indicator');
  }

  /**
   * Debug log (content-free): one heartbeat event of a live turn. `indicator`
   * is the one visible keep-alive line of a silent phase without an open block
   * (ADR-0031), `beat` an invisible empty delta. The ACP session id links the
   * entry to the session's `vibe-acp-*` debug log; neither the indicator
   * wording nor any prompt content is written.
   */
  private logHeartbeat(live: LiveTurn, kind: 'indicator' | 'beat'): void {
    try {
      this.debugLogger?.(
        JSON.stringify({
          t: new Date().toISOString(),
          ev: 'heartbeat',
          kind,
          acpSessionId: live.session.sessionId,
        })
      );
    } catch {
      // debug logging must never break a turn (AGENTS.md §15)
    }
  }

  // ------------------------------------------------------------ batch (park)

  /**
   * A batch of parked MCP calls of ONE ACP session's scope (ADR-0018): the
   * scope identifies its own live turn exactly, so a batch is never attributed
   * to another session's prompt. That turn takes it while its prompt is still
   * running and its stream open: Pi toolCall blocks, the stream ends with
   * `toolUse`, the ACP prompt stays parked until the next `streamSimple`
   * delivers the toolResults (ADR-0002). A later wave of the same model step
   * (it arrived after the batch window, while the batch is with Pi) is queued
   * on that turn and emitted by the continue branch. Otherwise the batch is
   * dropped.
   */
  private onBatch(scope: BridgeScope, calls: readonly ParkedCall[]): void {
    const live = [...this.live.values()].find((l) => l.scope === scope);
    if (live && !live.prompt.isSettled) {
      if (!live.current.ended) {
        this.emitBatch(live, calls);
        return;
      }
      if (live.state.pendingToolBatch !== null && live.state.pendingToolBatch.length > 0) {
        live.lateCalls.push(...calls);
        return;
      }
    }
    // No running prompt of this scope to attach the batch to (e.g. a late call
    // after the prompt settled, or after a steering rebuild released the
    // parked calls). The calls stay parked in the bridge and are answered by
    // the pre-emptive tool timeout (toolPreTimeoutMs, ~55 s against Vibe's
    // 60 s per-turn budget, ADR-0006) — never left hanging.
    this.anomaly({
      severity: 'warning',
      category: 'batch-dropped',
      message: `MCP batch of ${calls.length} call(s) with no running ACP prompt — dropped`,
      counters: { calls: calls.length },
    });
  }

  /**
   * Emits parked MCP calls as Pi toolCall blocks on the live turn's open
   * stream and ends it with `toolUse` (the ACP prompt stays parked). The
   * turn's stream must still be open; an ended one is never touched.
   */
  private emitBatch(live: LiveTurn, calls: readonly ParkedCall[]): void {
    const turn = live.current;
    if (turn.ended) {
      this.anomaly({
        severity: 'warning',
        category: 'stream-ended',
        message: 'emitBatch on an ended stream — dropped',
      });
      return;
    }
    this.closeText(live);
    this.closeThinking(live);
    live.state.pendingToolBatch = calls;
    for (const call of calls) {
      const toolCall: ToolCall = {
        type: 'toolCall',
        id: call.callId, // the bridge's deterministic de-dup id (ADR-0006)
        name: call.piToolName, // Pi tool name, `pi__` prefix stripped
        arguments: toArguments(call.args),
      };
      turn.message.content.push(toolCall);
      const contentIndex = turn.message.content.length - 1;
      this.emit(live, { type: 'toolcall_start', contentIndex, partial: turn.message });
      this.emit(live, { type: 'toolcall_end', contentIndex, toolCall, partial: turn.message });
    }
    this.sealTurn(live);
    turn.message.stopReason = 'toolUse';
    this.emit(live, { type: 'done', reason: 'toolUse', message: turn.message });
    turn.ended = true;
    turn.stream.end();
    // Pi appends this assistant message and answers with toolResults, so the
    // sent prefix now includes it (decideFlow's continueToolResults check)
    recordSentPrefix(live.state, [...live.contextMessages, turn.message]);
  }

  /**
   * Completes the current message before its delivery: the cost data (ADR-0034)
   * goes into its request diagnostic, a compaction that arrived after the last
   * usage still raises its reading (ADR-0035), and a message without new
   * counters loses its usage parts (ADR-0038). A delivered (ended)
   * message is never mutated; counters that arrive afterwards count for the
   * next message of the ACP session.
   */
  private sealTurn(live: LiveTurn): void {
    const turn = live.current;
    if (turn.ended) return;
    turn.message.usage = withVibeCompaction(turn.message.usage, live);
    sealCost(turn.message, {
      billed: live.session.takeBilled(),
      contextReading: live.session.contextReading,
      omittedTokens: live.state.omittedTokens,
      vibeCompacted: live.session.compacted,
    });
    dropRepeatedUsageParts(turn.message);
  }

  // ------------------------------------------------------------ turn end

  /**
   * Maps a settled ACP prompt onto the Pi turn: usage/stopReason and the
   * done event, or the failure path. Returns true only for a dead turn
   * (ADR-0010) whose one corrective prompt has not been sent yet.
   */
  private finishTurn(
    live: LiveTurn,
    model: Model<Api>,
    outcome: PromptResult | null,
    failure: unknown
  ): boolean {
    const turn = live.current;
    const state = live.state;
    this.sealTurn(live);
    this.closeText(live);
    this.closeThinking(live);
    // Label hint for a later history-diverged rebuild (ADR-0034). A stream
    // already ended with its batch still pending: Vibe's turn ended while Pi
    // was running the tools. A failure: Pi's retry drops the failed message.
    if (turn.ended && state.pendingToolBatch !== null) state.divergenceHint = 'tool-run-ended';
    else state.divergenceHint = failure !== null ? 'after-failure' : null;
    state.pendingToolBatch = null;

    if (failure !== null) {
      const error = failure instanceof AcpClientError ? failure : classifyAcpError(failure);
      if (error.kind === 'aborted' || error.kind === 'crashed' || live.aborted) {
        markDirty(state, error.kind === 'aborted' || live.aborted ? 'abort' : 'failure');
      }
      if (!turn.ended) {
        // Pi's abort contract wins over a failure that settled after the abort
        // (e.g. a quota error while the onResponse report was awaited)
        if (error.kind === 'aborted' || live.aborted) {
          this.endAborted(turn.stream, state, turn.message, error.message);
          turn.ended = true; // a later dispose() must not end (and rewrite) it again
        } else {
          turn.message.stopReason = 'error';
          turn.message.errorMessage = error.message; // quota prefix / auth hint (ADR-0002)
          turn.stream.push({ type: 'error', reason: 'error', error: turn.message });
          turn.stream.end();
          turn.ended = true;
        }
      }
      if (!turn.ended || live.prompt.isSettled) {
        // record what the ACP session has seen (incl. the emitted message)
        recordSentPrefix(state, [...live.contextMessages, turn.message]);
      }
      return false;
    }

    const result = outcome as PromptResult;
    if (result.stopReason === 'cancelled') {
      markDirty(state, 'abort');
      if (!turn.ended) {
        this.endAborted(turn.stream, state, turn.message, 'prompt was cancelled');
        turn.ended = true; // a later dispose() must not end (and rewrite) it again
      }
      return false;
    }
    if (!turn.ended) {
      // a parked turn's delivered message is frozen: usage/stopReason are only
      // written while the turn is still open. The usage is recorded before
      // the dead-turn check (ADR-0010) so dead and dead-again endings keep the
      // token accounting of the most recent ACP result: a corrective response
      // overwrites the dead one, a second dead response leaves its own.
      turn.message.usage = piUsage(result.usage, live);
      // the write above replaced what sealTurn zeroed
      dropRepeatedUsageParts(turn.message);
      // Dead turn (ADR-0010, ADR-0039): the response imitated a tool call as
      // plain text and called nothing — recover once, then fail explicitly.
      // Only blocks added since the last settle are checked: the first dead
      // response's blocks stay in the message after the corrective retry, and
      // they belong to that response, not to the corrective one.
      const freshStart = turn.checkedContentLength;
      const fresh = turn.message.content.slice(freshStart);
      turn.checkedContentLength = turn.message.content.length;
      if (findImitatedToolCallText(fresh)) {
        replaceDeadText(turn.message.content, freshStart);
        // ADR-0039: record the dead response's blocks (indices only) so a
        // rebuild transcript never replays them — also when the turn is
        // aborted here, or when the corrective response recovers with a tool
        // call and the turn ends at the batch
        recordDeadBlocks(turn.message, textThinkingBlockIndices(turn.message.content, freshStart));
        // aborted meanwhile (before the first or during the corrective
        // response): end the turn aborted — no corrective prompt, no failure
        // text; the abort contract wins over the dead-turn feedback
        if (live.aborted) {
          this.endAborted(turn.stream, state, turn.message, 'aborted before the corrective retry');
          turn.ended = true;
          return false;
        }
        return this.handleDeadTurn(live);
      }
      // ADR-0039: after the corrective prompt the turn ends as an error unless
      // the corrective response issued a Pi tool call (that ends the turn at
      // the batch, so this point is not reached then) or called read_file.
      // ADR-0042: a request without Pi tools needs text in the corrective
      // response's own blocks instead. The detector match above still wins, and
      // so does an abort.
      if (turn.correctiveSent) {
        const noTools = hasNoPiTools(live);
        const recovered = noTools ? hasNonBlankText(fresh) : turn.correctiveReadFileCall;
        if (!recovered) {
          if (live.aborted) {
            this.endAborted(
              turn.stream,
              state,
              turn.message,
              'aborted before the prompt completed'
            );
            turn.ended = true;
            return false;
          }
          // the failed corrective response is dead by the ADR-0039 contract:
          // record its blocks too, so a rebuild never replays them
          recordDeadBlocks(
            turn.message,
            textThinkingBlockIndices(turn.message.content, freshStart)
          );
          const { rawStopReason } = mapStopReason(result.stopReason);
          if (rawStopReason !== undefined) turn.message.rawStopReason = rawStopReason;
          // one corrective prompt per Pi message: no further prompt follows
          return this.endDeadTurnError(
            live,
            noTools ? DEAD_TURN_NO_TEXT_TEXT : DEAD_TURN_NO_TOOL_CALL_TEXT
          );
        }
      }
      if (live.aborted) {
        // the abort landed while the prompt was settling normally: Pi's abort
        // contract wins over a late `done`
        this.endAborted(turn.stream, state, turn.message, 'aborted before the prompt completed');
      } else {
        const mapped = mapStopReason(result.stopReason);
        turn.message.stopReason = mapped.reason;
        if (mapped.rawStopReason !== undefined) turn.message.rawStopReason = mapped.rawStopReason;
        turn.stream.push({ type: 'done', reason: mapped.reason, message: turn.message });
        turn.stream.end();
      }
      turn.ended = true;
    }
    recordSentPrefix(state, [...live.contextMessages, turn.message]);
    return false;
  }

  /**
   * A dead turn (ADR-0010, ADR-0039): the response imitated a tool call as
   * plain text and called nothing. The first dead response sends exactly one
   * corrective prompt into the same ACP session — its response continues the
   * same Pi stream — and marks the session dirty: the ACP side saw an
   * exchange Pi's history does not represent, so the next turn rebuilds
   * (ADR-0003). A second dead response gets no further prompt: the turn ends
   * as an explicit error with visible feedback, mirroring finishTurn's
   * failure path. finishTurn records the dead response's blocks before
   * calling this (ADR-0039). Returns true when consumeLoop must send the
   * corrective prompt.
   */
  private handleDeadTurn(live: LiveTurn): boolean {
    const turn = live.current;
    const state = live.state;
    markDirty(state, 'dead-turn');
    live.session.markDirty();
    if (turn.correctiveSent) {
      // dead again after the one corrective prompt (ADR-0010): explicit error
      return this.endDeadTurnError(live, DEAD_TURN_FAILURE_TEXT);
    }
    turn.correctiveSent = true;
    return true;
  }

  /**
   * Ends the turn as an explicit dead-turn error (ADR-0010, ADR-0039,
   * ADR-0042): the fixed failure text as a visible text block plus the
   * terminal error event, mirroring finishTurn's failure path. The failure
   * text block is recorded in the dead-turn diagnostic too, so a rebuild
   * transcript never replays it.
   */
  private endDeadTurnError(live: LiveTurn, failureText: string): false {
    const turn = live.current;
    const state = live.state;
    turn.message.content.push({ type: 'text', text: '' });
    turn.openText = turn.message.content.length - 1;
    recordDeadBlocks(turn.message, [turn.openText]);
    this.emit(live, {
      type: 'text_start',
      contentIndex: turn.openText,
      partial: turn.message,
    });
    const block = turn.message.content[turn.openText];
    if (block?.type === 'text') block.text += failureText;
    this.emit(live, {
      type: 'text_delta',
      contentIndex: turn.openText,
      delta: failureText,
      partial: turn.message,
    });
    this.closeText(live);
    turn.message.stopReason = 'error';
    turn.message.errorMessage = failureText;
    turn.stream.push({ type: 'error', reason: 'error', error: turn.message });
    turn.stream.end();
    turn.ended = true;
    recordSentPrefix(state, [...live.contextMessages, turn.message]);
    return false;
  }

  /**
   * Terminal `error` event with `aborted` (Pi's abort contract). Carries the
   * partial turn message when one exists, so content streamed before the
   * abort is preserved; a fresh empty message is only used when the turn
   * never started.
   */
  private endAborted(
    stream: AssistantMessageEventStream,
    state: SessionState,
    message: AssistantMessage,
    errorMessage: string
  ): void {
    markDirty(state, 'abort');
    message.stopReason = 'aborted';
    message.errorMessage = errorMessage;
    stream.push({ type: 'error', reason: 'aborted', error: message });
    stream.end();
  }

  /** Last-resort terminal error for a stream whose turn crashed before start. */
  private async endWithError(
    stream: AssistantMessageEventStream,
    state: SessionState,
    model: Model<Api>,
    options: SimpleStreamOptions | undefined,
    error: unknown
  ): Promise<void> {
    markDirty(state, 'failure');
    const classified = error instanceof AcpClientError ? error : classifyAcpError(error);
    await this.reportRateLimit(options, model, classified);
    const message = newAssistantMessage(model);
    message.stopReason = 'error';
    message.errorMessage = classified.message;
    stream.push({ type: 'error', reason: 'error', error: message });
    stream.end();
  }

  /**
   * Classifies a prompt failure and, while the current turn is still open,
   * reports a quota failure to Pi (see {@link reportRateLimit}) before the
   * terminal error event. A turn that already ended (parked / disposed) has no
   * terminal event to precede, and an aborted turn is not reported either, so
   * nothing is reported then. Returns the classified
   * error for finishTurn.
   */
  private async reportRateLimitBeforeEnd(
    live: LiveTurn,
    model: Model<Api>,
    failure: unknown
  ): Promise<AcpClientError> {
    const error = failure instanceof AcpClientError ? failure : classifyAcpError(failure);
    if (!live.current.ended && !live.aborted)
      await this.reportRateLimit(live.options, model, error);
    return error;
  }

  /**
   * Reports a Vibe rate limit through Pi's `onResponse` stream option (the
   * dynamic router reads limits from the response): status 429 with EMPTY
   * headers — Vibe exposes no reset time, so no `retry-after` is invented and
   * no upstream header is forwarded. Called once per failed attempt, before
   * the terminal error event. A throwing or rejecting callback never changes
   * the stream's outcome, and the wait is bounded so a hanging callback cannot
   * keep the stream open.
   */
  private async reportRateLimit(
    options: SimpleStreamOptions | undefined,
    model: Model<Api>,
    error: AcpClientError
  ): Promise<void> {
    if (error.kind !== 'quota') return;
    if (typeof options?.onResponse !== 'function') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = Promise.resolve(options.onResponse({ status: 429, headers: {} }, model));
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ON_RESPONSE_WAIT_MS);
      });
      await Promise.race([pending, timeout]);
    } catch (callbackError) {
      this.anomaly({
        severity: 'warning',
        category: 'response-callback-failed',
        message: `onResponse callback failed: ${errorNameOf(callbackError)}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private anomaly(event: ErrorEvent): void {
    this.errorSink(event);
  }
}
