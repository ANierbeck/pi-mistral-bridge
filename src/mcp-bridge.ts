/**
 * The loopback MCP bridge (implementation plan T4, ADR-0002 / ADR-0006).
 *
 * Pi's tools of ONE Pi session are served to `vibe-acp` over MCP streamable
 * HTTP so that Vibe can call them while Pi owns the agent loop:
 *
 * - Every scope listens on 127.0.0.1 only, on its own random port, and requires
 *   its own random bearer token on every request (AGENTS.md §15). Every
 *   unauthorized request is answered 401 and counted; no token ever appears in
 *   any log line (redacted defensively on top).
 * - Stateless per call: Vibe opens a FRESH MCP session for every tool call
 *   (initialize → notifications/initialized → tools/call, each on its own HTTP
 *   exchange; docs/research/2026-11-24-vibe-acp-surface.md, Decision 2), so
 *   every POST gets its own SDK server + transport with
 *   `sessionIdGenerator: undefined` — no `Mcp-Session-Id` reuse.
 * - `tools/list` mirrors the CURRENT Pi tool set as `pi__<name>` with the Pi
 *   tool's JSON schema (Pi tools carry TypeBox schemas, which are
 *   JSON-schema-shaped). The tool name arrives unchanged as `pi__<tool>`.
 * - Park/resume: a `tools/call` creates a parked call and the HTTP response is
 *   held open; `deliverResults` resolves it with an MCP tool result (text
 *   content, images pass through).
 * - Batching: calls arriving within `batchWindowMs` of each other are grouped;
 *   when the window goes quiet the bridge emits ONE batch via `onBatch` (the
 *   provider turns a batch into Pi toolCalls). Parallel calls from Vibe
 *   arrive within ~15 ms (research Decision 4).
 * - De-dup (ADR-0006): the callId is a deterministic hash of the per-turn
 *   scope + tool name + canonical JSON of the args. A repeat of an identical
 *   call while the original is parked joins the same parked call; a repeat
 *   after it was resolved within the same turn returns the cached result.
 *   `newTurn()` resets the per-turn cache. Vibe retries cancelled calls, so
 *   duplicates must be tolerated.
 * - Pre-emptive timeout (ADR-0006): Vibe enforces a hard 60 s per-turn budget,
 *   so a parked call unresolved after `toolPreTimeoutMs` (default 55 s) is
 *   answered with an isError "killed at budget" result; a late
 *   `deliverResults` for it is ignored and logged.
 * - Per-session scopes (ADR-0018): one scope per ACP session, each with its
 *   OWN loopback listener, token, tool list, turn counter and batch handler
 *   (`openScope()`). A request is authorised only against the token of the
 *   scope that owns the port, so a scope never sees another session's tools,
 *   parked calls or batches, and a closed scope's port refuses connections.
 *   The legacy bridge surface (this object) is the default scope of the
 *   initial tools.
 * - `close()` answers all parked calls of every scope with an error result
 *   and frees every port; no dangling sockets (AGENTS.md §15).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Server as McpSdkServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { DEFAULT_TOOL_PRE_TIMEOUT_MS } from './config.ts';
import { redactAuthorizationHeaderValues } from './diagnostic-text.ts';
import { PI_TOOL_PREFIX, acpClientInfo } from './vibe-protocol.ts';
import { canonicalJson } from './transcript.ts';

/** Default quiet window that groups parallel MCP calls into one batch (ADR-0006). */
export const DEFAULT_BATCH_WINDOW_MS = 100;
/** Default MCP server name (Vibe sees `{server}_pi__<tool>`; T5 may override). */
export const DEFAULT_MCP_SERVER_NAME = 'pi';
/**
 * Hard cap on the HTTP request body (4 MiB). Authorization is checked before
 * the body is read, and a body over the cap is answered 413 while the rest is
 * drained and discarded, never buffered, for at most
 * {@link OVERSIZE_DRAIN_GRACE_MS} (AGENTS.md §15).
 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/**
 * Grace for in-flight requests of a closing scope's listener: after it,
 * remaining connections are destroyed (AGENTS.md §15).
 */
export const SCOPE_CLOSE_GRACE_MS = 1_000;
/**
 * After an oversized request was answered 413, a client that keeps sending
 * gets this long to finish the body; then the request (and its connection)
 * is destroyed instead of being drained until Node's `requestTimeout`.
 */
export const OVERSIZE_DRAIN_GRACE_MS = 1_000;
/** Interval at which a closing listener drops connections that became idle. */
const IDLE_SWEEP_MS = 25;

/** A Pi tool of the owning session, as far as the MCP bridge needs it. */
export interface BridgeTool {
  readonly name: string;
  readonly description?: string;
  /**
   * JSON Schema of the tool parameters. Pi tools carry TypeBox schemas, which
   * are JSON-schema-shaped objects; published verbatim as `inputSchema`.
   */
  readonly parameters?: unknown;
}

/** Model-facing tool result content (pi-ai shapes; images pass through to MCP). */
export type BridgeToolContent = TextContent | ImageContent;

/** A parked Pi tool call, as emitted in a batch (T5 turns these into Pi toolCalls). */
export interface ParkedCall {
  /** Deterministic de-dup id: sha256 of per-turn scope + tool name + canonical args. */
  readonly callId: string;
  /** Pi tool name with the `pi__` prefix stripped. */
  readonly piToolName: string;
  /** Raw tool arguments as Vibe sent them. */
  readonly args: unknown;
}

/** One delivered result for a parked call. */
export interface BridgeToolResult {
  readonly callId: string;
  readonly content: readonly BridgeToolContent[];
  readonly isError?: boolean;
}

/** Callback receiving one batch of parked calls. */
export type BatchHandler = (calls: readonly ParkedCall[]) => void;

/** Sink for JSONL debug lines; tokens and Authorization header values are redacted before they reach the sink. */
export type McpBridgeLogger = (line: string) => void;

/** Counters; `unauthorizedRequests` counts the 401s (AGENTS.md §15). */
export interface BridgeStats {
  unauthorizedRequests: number;
}

/**
 * One ACP session's slice of the bridge (ADR-0018): its own loopback
 * listener (own random port), token, tool list, turn counter, parked calls and
 * batch handler. The listener authorises only this scope's token; after
 * `close()` its port refuses connections.
 */
export interface BridgeScope {
  /**
   * Content-free scope label for debug logs: a per-bridge sequence number
   * (0 for the default scope, then 1, 2, ... in `openScope()` order).
   */
  readonly label: number;
  /** This scope's own loopback URL (`http://127.0.0.1:<port>/mcp`). */
  readonly url: string;
  /** This scope's bearer token; required as `Authorization: Bearer <token>`. */
  readonly token: string;
  /** Replaces the served tool set of this scope (tools/list mirrors this). */
  setTools(tools: readonly BridgeTool[]): void;
  /** Registers this scope's batch handler (replaces a previous one). */
  onBatch(handler: BatchHandler): void;
  /** Resolves this scope's parked calls; unknown/late ids are ignored + logged. */
  deliverResults(results: readonly BridgeToolResult[]): void;
  /** Starts a new turn in this scope: resets its per-turn de-dup cache (ADR-0006). */
  newTurn(): void;
  /** True while the call is parked in this scope. */
  isPending(callId: string): boolean;
  /**
   * Abandons all parked calls of this scope: answers every pending call with
   * an isError result using the provided `reason`, then clears its queue
   * (a Pi turn abandoned by steering / rebuild, ADR-0003).
   */
  releaseParked(reason: string): void;
  /**
   * Closes this scope. Synchronously (before the first await): answers its
   * parked calls with an error result, drops queued batches and stops
   * accepting its token. Then shuts down its listener: stops accepting
   * connections, drops idle ones, and destroys the rest after
   * {@link SCOPE_CLOSE_GRACE_MS}, so in-flight requests still get their
   * answer. Resolves when the listener is closed. Idempotent (the same
   * promise every time) and never rejects. The bridge keeps serving its
   * other scopes.
   */
  close(): Promise<void>;
}

export interface McpBridge {
  /** The default scope's loopback URL (`http://127.0.0.1:<port>/mcp`). */
  readonly url: string;
  /** The default scope's bearer token; required as `Authorization: Bearer <token>`. */
  readonly token: string;
  readonly serverName: string;
  readonly stats: BridgeStats;
  /** Replaces the served tool set of the default scope (tools/list mirrors this). */
  setTools(tools: readonly BridgeTool[]): void;
  /** Registers the default scope's batch handler (replaces a previous one). */
  onBatch(handler: BatchHandler): void;
  /** Resolves the default scope's parked calls; unknown/late ids are ignored + logged. */
  deliverResults(results: readonly BridgeToolResult[]): void;
  /** Starts a new turn in the default scope: resets its per-turn de-dup cache (ADR-0006). */
  newTurn(): void;
  /** True while the call is parked in the default scope. */
  isPending(callId: string): boolean;
  /**
   * Opens a new per-session scope (ADR-0018): its own loopback listener on a
   * random port, its own token, tool list (initially EMPTY — the caller serves
   * tools per session), turn counter, parked calls and batch handler. Resolves
   * once the listener accepts connections. Rejects if the bridge is closed (or
   * closes while the listener is starting: no listener outlives the bridge) or
   * if listening fails; nothing is registered then.
   */
  openScope(): Promise<BridgeScope>;
  /**
   * Closes only the default scope (its listener, parked calls and token),
   * keeping every other scope and the bridge serving. Provider mode never
   * hands the default scope to Vibe (sessions get their own scopes,
   * ADR-0018; only the server name feeds the tool allowlist), so its
   * listener would sit idle for the provider's lifetime. Resolves when the
   * listener is closed; idempotent; never rejects. `url` / `token` stay
   * readable (the token stays redacted from logs).
   */
  closeDefaultScope(): Promise<void>;
  /**
   * Answers all parked calls of every scope (default included) with an error
   * result and closes every listener, including shutdowns that earlier
   * `scope.close()` calls started. Idempotent.
   */
  close(): Promise<void>;
  /**
   * Abandons all parked calls of the default scope: answers every pending call
   * with an isError result using the provided `reason`, then clears the
   * pending queue. Used when a Pi turn is abandoned (steering / rebuild) so the
   * old prompt's parked calls never land in the new stream (AGENTS.md §15,
   * ADR-0003).
   */
  releaseParked(reason: string): void;
}

export interface CreateMcpBridgeOptions {
  tools?: readonly BridgeTool[] | undefined;
  /** Pre-emptive per-call timeout; default {@link DEFAULT_TOOL_PRE_TIMEOUT_MS} (55 s, ADR-0006). */
  toolPreTimeoutMs?: number | undefined;
  /** Quiet window for batching; default {@link DEFAULT_BATCH_WINDOW_MS}. */
  batchWindowMs?: number | undefined;
  serverName?: string | undefined;
  logger?: McpBridgeLogger | undefined;
}

// ------------------------------------------------------------------ internals

/** One parked call: all HTTP requests that joined it resolve together. */
interface PendingCall {
  readonly callId: string;
  readonly piToolName: string;
  readonly args: unknown;
  readonly resolvers: Array<(result: CallToolResult) => void>;
  readonly timer: NodeJS.Timeout;
  resolved: boolean;
}

/** One scope's mutable state and listener (ADR-0018); reached only through its own port and token. */
interface ScopeState {
  /** Per-bridge sequence number, see `BridgeScope.label`. */
  readonly label: number;
  readonly token: string;
  readonly server: Server;
  url: string;
  /** Set by the first listener shutdown; the same promise is returned afterwards. */
  shutdown: Promise<void> | undefined;
  tools: readonly BridgeTool[];
  batchHandler: BatchHandler | undefined;
  turn: number;
  closed: boolean;
  readonly pending: Map<string, PendingCall>;
  readonly resolvedCache: Map<string, CallToolResult>;
  batchQueue: PendingCall[];
  batchTimer: NodeJS.Timeout | null;
}

const REDACTED = '<redacted>';
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/g;
/** Answer for a call still parked when its scope (or the whole bridge) closes. */
const CLOSED_WITH_PARKED_MESSAGE = 'MCP bridge closed while the Pi tool was still parked';
const CLOSED_BRIDGE_MESSAGE = 'bridge closed: cannot open a new scope';
/** Answer for a call that passed auth on a scope that closed before the call could park. */
const CLOSED_SCOPE_MESSAGE = 'MCP scope closed before the Pi tool call could start';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Longest JSON-RPC method / tool name copied into a log line (client-supplied text). */
const MAX_LOGGED_NAME_LENGTH = 100;
/** Entries of a JSON-RPC batch listed in one `mcp_request` log line (the true count is logged too). */
const MAX_LOGGED_BATCH_ENTRIES = 20;
/** Closed scopes whose tokens stay in the redaction set (oldest dropped first). */
const MAX_RETAINED_CLOSED_TOKENS = 256;

function loggedName(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, MAX_LOGGED_NAME_LENGTH) : null;
}

/**
 * The request target as it may appear in a log line: the path only and
 * bounded, because the client chooses it. A query string could carry a
 * secret, and an absolute-form target (`http://user:pw@host/path`) carries an
 * authority with possible userinfo: that is parsed away, never logged. A
 * target that is neither origin-form nor a parsable http(s) URL logs null.
 */
function loggedPath(url: string | undefined): string | null {
  if (url === undefined) return null;
  let path: string;
  if (url.startsWith('/')) {
    const query = url.indexOf('?');
    path = query === -1 ? url : url.slice(0, query);
  } else {
    try {
      const parsed = new URL(url, 'http://placeholder');
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  return path.slice(0, MAX_LOGGED_NAME_LENGTH);
}

/**
 * Content-free summary of a parsed JSON-RPC body for the debug log: the method
 * (for a batch the first {@link MAX_LOGGED_BATCH_ENTRIES} methods plus the
 * true entry count `rpcCount`; null when not parsable) and, for a single
 * `tools/call`, the tool name. Never arguments, ids or results.
 */
function describeRpc(body: unknown): {
  rpc: string | (string | null)[] | null;
  rpcCount?: number;
  name?: string;
} {
  if (Array.isArray(body)) {
    return {
      rpc: body
        .slice(0, MAX_LOGGED_BATCH_ENTRIES)
        .map((item) => loggedName(isPlainObject(item) ? item.method : null)),
      rpcCount: body.length,
    };
  }
  if (!isPlainObject(body)) return { rpc: null };
  const rpc = loggedName(body.method);
  if (rpc === 'tools/call' && isPlainObject(body.params)) {
    const name = loggedName(body.params.name);
    if (name !== null) return { rpc, name };
  }
  return { rpc };
}

/**
 * Deterministic de-dup id: per-turn scope + tool name + canonical args
 * (ADR-0006). The id is logged (`parked`, `batch`, ...) and is a plain SHA-256
 * of the arguments, NOT a keyed hash and NOT a secret: for low-entropy
 * arguments anyone holding the debug log could confirm a guess offline. It is
 * content-free only in the sense that it does not reveal the arguments
 * directly (ADR-0013); the debug log stays owner-only (0600) for that reason.
 */
function computeCallId(turn: number, piToolName: string, args: unknown): string {
  const payload = `v1|turn=${turn}|tool=${piToolName}|args=${canonicalJson(args)}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** The Pi tool's parameters as an MCP `inputSchema` (MCP requires `type: "object"`). */
function toInputSchema(parameters: unknown): Record<string, unknown> {
  const base = isPlainObject(parameters) ? parameters : {};
  return { ...base, type: 'object' };
}

function textResult(text: string, isError: boolean): CallToolResult {
  return { content: [{ type: 'text', text }], isError };
}

/**
 * Bearer-token check for the Authorization header. The content is compared with
 * timingSafeEqual; the byte-length check before it returns early, so the length
 * of the expected value can be inferred by timing. That length is fixed and
 * public (`Bearer ` plus a 64-hex token), the token itself is not (AGENTS.md §15).
 */
export function isAuthorizedToken(header: string | undefined, token: string): boolean {
  if (typeof header !== 'string') return false;
  const given = Buffer.from(header, 'utf8');
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

/**
 * Creates the loopback MCP bridge for one Pi session: a streamable-HTTP MCP
 * server on 127.0.0.1 with a random port and a random bearer token (AGENTS.md
 * §15), stateless per call (Vibe opens a fresh MCP session per tool call).
 * The bridge serves the default scope (the initial tools) plus any number of
 * per-ACP-session scopes opened via `openScope()` (ADR-0018).
 */
export async function createMcpBridge(options: CreateMcpBridgeOptions = {}): Promise<McpBridge> {
  const {
    tools: initialTools = [],
    toolPreTimeoutMs = DEFAULT_TOOL_PRE_TIMEOUT_MS,
    batchWindowMs = DEFAULT_BATCH_WINDOW_MS,
    serverName = DEFAULT_MCP_SERVER_NAME,
    logger,
  } = options;

  const stats: BridgeStats = { unauthorizedRequests: 0 };
  /**
   * Tokens redacted from every log line: those of open scopes plus the newest
   * {@link MAX_RETAINED_CLOSED_TOKENS} closed ones (a closed scope's token is
   * dead, but its late log lines must stay redacted).
   */
  const tokens = new Set<string>();
  /** Tokens of closed scopes in closing order; the oldest are evicted from `tokens`. */
  const closedTokens: string[] = [];
  /** Scopes with a listening, not yet closed listener. */
  const scopes = new Set<ScopeState>();
  /** Listener shutdowns still in progress; `bridge.close()` awaits all of them. */
  const shutdowns = new Set<Promise<void>>();
  /** `openScope()` calls whose listener is still starting. */
  const opening = new Set<Promise<unknown>>();
  /** Next scope label: the default scope gets 0, each `openScope()` the next number. */
  let nextScopeLabel = 0;
  let closed = false;
  let closing: Promise<void> = Promise.resolve();

  const log = (event: string, fields: Record<string, unknown> = {}): void => {
    if (!logger) return;
    try {
      let line = JSON.stringify({ t: new Date().toISOString(), ev: event, ...fields });
      for (const t of tokens) line = line.split(t).join(REDACTED);
      line = line.replace(BEARER_RE, `Bearer ${REDACTED}`);
      line = redactAuthorizationHeaderValues(line);
      logger(line);
    } catch {
      // debug logging must never break request handling (AGENTS.md §15)
    }
  };

  // ------------------------------------------------------------- park/resume

  function finishCall(state: ScopeState, call: PendingCall, result: CallToolResult): void {
    if (call.resolved) return;
    call.resolved = true;
    clearTimeout(call.timer);
    state.pending.delete(call.callId);
    state.resolvedCache.set(call.callId, result);
    for (const resolve of call.resolvers) resolve(result);
  }

  function queueForBatch(state: ScopeState, call: PendingCall): void {
    state.batchQueue.push(call);
    if (state.batchTimer) clearTimeout(state.batchTimer);
    // quiet window: the timer restarts on every new parked call, so calls
    // arriving within batchWindowMs of each other land in ONE batch
    state.batchTimer = setTimeout(() => {
      state.batchTimer = null;
      const calls = state.batchQueue;
      state.batchQueue = [];
      if (calls.length === 0 || state.closed || closed) return;
      const batch: ParkedCall[] = calls.map((c) => ({
        callId: c.callId,
        piToolName: c.piToolName,
        args: c.args,
      }));
      log('batch', {
        scope: state.label,
        count: batch.length,
        callIds: batch.map((c) => c.callId),
      });
      if (state.batchHandler) {
        try {
          state.batchHandler(batch);
        } catch (error) {
          // a throwing handler must not crash the timer callback (uncaught
          // exception); the parked calls stay pending and can still be answered
          log('batch_handler_error', {
            scope: state.label,
            count: batch.length,
            error: String(error),
          });
        }
      } else log('batch_without_handler', { scope: state.label, count: batch.length });
    }, batchWindowMs);
  }

  function handleCallTool(
    state: ScopeState,
    name: unknown,
    args: unknown
  ): Promise<CallToolResult> {
    const toolName = typeof name === 'string' ? name : '';
    // client-supplied: bounded wherever it is logged or echoed back
    const boundedName = toolName.slice(0, MAX_LOGGED_NAME_LENGTH);
    const piToolName = toolName.startsWith(PI_TOOL_PREFIX)
      ? toolName.slice(PI_TOOL_PREFIX.length)
      : '';
    if (state.closed) {
      // the call passed auth on a scope that closed in between: answer now
      // instead of parking it forever (closeScopeState only releases calls
      // parked before the close; the batch timer drops closed-scope batches
      // without answering — Sourcery #3)
      log('call_on_closed_scope', { scope: state.label, name: boundedName || null });
      return Promise.resolve(textResult(CLOSED_SCOPE_MESSAGE, true));
    }
    if (!piToolName || !state.tools.some((tool) => tool.name === piToolName)) {
      log('unknown_tool', { scope: state.label, name: boundedName || null });
      return Promise.resolve(
        textResult(
          `Unknown tool ${JSON.stringify(boundedName)} — not among the Pi session's current tools`,
          true
        )
      );
    }
    const callId = computeCallId(state.turn, piToolName, args);
    // a registered Pi tool name is unbounded too: bounded wherever it is logged
    const loggedPiToolName = loggedName(piToolName);

    const existing = state.pending.get(callId);
    if (existing) {
      // identical repeat while parked: joins the same parked call (ADR-0006)
      log('duplicate_joined', { scope: state.label, callId, piToolName: loggedPiToolName });
      return new Promise<CallToolResult>((resolve) => {
        existing.resolvers.push(resolve);
      });
    }
    const cached = state.resolvedCache.get(callId);
    if (cached) {
      // identical repeat after resolution within the same turn: cached result
      log('cached_result', { scope: state.label, callId, piToolName: loggedPiToolName });
      return Promise.resolve(cached);
    }

    log('parked', { scope: state.label, callId, piToolName: loggedPiToolName, turn: state.turn });
    return new Promise<CallToolResult>((resolve) => {
      const call: PendingCall = {
        callId,
        piToolName,
        args,
        resolvers: [resolve],
        resolved: false,
        timer: setTimeout(() => {
          // pre-emptive timeout: Vibe enforces a hard 60 s per-turn budget, so
          // the bridge answers itself at toolPreTimeoutMs (ADR-0006)
          log('timeout', {
            scope: state.label,
            callId,
            piToolName: loggedPiToolName,
            toolPreTimeoutMs,
          });
          finishCall(
            state,
            call,
            textResult(
              `Pi tool did not finish within ${toolPreTimeoutMs} ms (Vibe enforces a 60 s per-turn budget)`,
              true
            )
          );
        }, toolPreTimeoutMs),
      };
      state.pending.set(callId, call);
      queueForBatch(state, call);
    });
  }

  function releaseParkedState(state: ScopeState, reason: string): void {
    for (const call of state.pending.values()) {
      log('released_parked', {
        scope: state.label,
        callId: call.callId,
        piToolName: loggedName(call.piToolName),
        reason,
      });
      finishCall(state, call, textResult(reason, true));
    }
    state.pending.clear();
    state.batchQueue = [];
    if (state.batchTimer) {
      clearTimeout(state.batchTimer);
      state.batchTimer = null;
    }
    log('released_all_parked', { scope: state.label, reason });
  }

  /** Moves a closed scope's token into the bounded redaction retention (FIFO). */
  function retireToken(token: string): void {
    closedTokens.push(token);
    while (closedTokens.length > MAX_RETAINED_CLOSED_TOKENS) {
      tokens.delete(closedTokens.shift() as string);
    }
  }

  /** Closes one scope's state: answers its parked calls, drops its queued batches, stops accepting its token. */
  function closeScopeState(state: ScopeState): number {
    if (state.closed) return 0;
    state.closed = true;
    retireToken(state.token);
    scopes.delete(state);
    if (state.batchTimer) {
      clearTimeout(state.batchTimer);
      state.batchTimer = null;
    }
    state.batchQueue = [];
    const parked = [...state.pending.values()];
    for (const call of parked) {
      log('closed_with_parked_call', {
        scope: state.label,
        callId: call.callId,
        piToolName: loggedName(call.piToolName),
      });
      finishCall(state, call, textResult(CLOSED_WITH_PARKED_MESSAGE, true));
    }
    log('scope_closed', { scope: state.label, parked: parked.length });
    return parked.length;
  }

  // ------------------------------------------------------------------ scopes

  /**
   * Shuts down one scope's listener: stop accepting, drop idle connections
   * (swept while closing, so keep-alive sockets of answered requests do not
   * hold the close open), destroy the rest after the grace. Same promise on
   * every call; never rejects.
   */
  function shutdownListener(state: ScopeState): Promise<void> {
    if (state.shutdown) return state.shutdown;
    const done = new Promise<void>((resolve) => {
      const server = state.server;
      const sweep = setInterval(() => server.closeIdleConnections(), IDLE_SWEEP_MS);
      const grace = setTimeout(() => server.closeAllConnections(), SCOPE_CLOSE_GRACE_MS);
      const finish = (): void => {
        clearInterval(sweep);
        clearTimeout(grace);
        resolve();
      };
      try {
        server.close((error) => {
          if (error) log('listener_close_error', { scope: state.label, error: String(error) });
          finish();
        });
        server.closeIdleConnections();
      } catch (error) {
        log('listener_close_error', { scope: state.label, error: String(error) });
        finish();
      }
    });
    state.shutdown = done;
    shutdowns.add(done);
    void done.then(() => {
      shutdowns.delete(done);
    });
    return done;
  }

  function buildScopeApi(state: ScopeState): BridgeScope {
    return {
      label: state.label,
      url: state.url,
      token: state.token,
      setTools(next: readonly BridgeTool[]): void {
        state.tools = [...next];
        log('tools_updated', {
          scope: state.label,
          count: state.tools.length,
          names: state.tools.map((t) => t.name),
        });
      },
      onBatch(handler: BatchHandler): void {
        state.batchHandler = handler;
      },
      deliverResults(results: readonly BridgeToolResult[]): void {
        for (const result of results) {
          const call = state.pending.get(result.callId);
          if (!call) {
            // late delivery for a timed-out/closed call, or an unknown id: ignored
            log('delivery_ignored', { scope: state.label, callId: result.callId });
            continue;
          }
          log('resolved', {
            scope: state.label,
            callId: call.callId,
            piToolName: loggedName(call.piToolName),
            isError: result.isError ?? false,
          });
          finishCall(state, call, {
            content: result.content as CallToolResult['content'],
            isError: result.isError ?? false,
          });
        }
      },
      newTurn(): void {
        state.turn += 1;
        state.resolvedCache.clear();
        log('new_turn', { scope: state.label, turn: state.turn });
      },
      isPending(callId: string): boolean {
        return state.pending.has(callId);
      },
      releaseParked(reason: string): void {
        releaseParkedState(state, reason);
      },
      close(): Promise<void> {
        closeScopeState(state); // synchronous part, before any await
        return shutdownListener(state);
      },
    };
  }

  /**
   * Starts a scope's own loopback listener (random port) with its own random
   * token. Registers the scope only after listening succeeded; a bridge that
   * closed meanwhile gets the fresh listener closed again and the call rejected.
   */
  async function createScope(initialTools: readonly BridgeTool[]): Promise<BridgeScope> {
    if (closed) throw new Error(CLOSED_BRIDGE_MESSAGE);
    const label = nextScopeLabel++;
    const tokenValue = randomBytes(32).toString('hex');
    tokens.add(tokenValue);
    const server: Server = createServer((req, res) => {
      handleRequest(state, req, res).catch((error: unknown) => {
        log('http_error', { scope: state.label, error: String(error) });
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    const state: ScopeState = {
      label,
      token: tokenValue,
      server,
      url: '',
      shutdown: undefined,
      tools: [...initialTools],
      batchHandler: undefined,
      turn: 0,
      closed: false,
      pending: new Map(),
      resolvedCache: new Map(),
      batchQueue: [],
      batchTimer: null,
    };
    // reject on a listen error (e.g. no loopback available) instead of hanging
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          // a later listener error must not be an unhandled 'error' event (Pi host crash)
          server.on('error', (error: Error) =>
            log('listener_error', {
              scope: state.label,
              code: (error as NodeJS.ErrnoException).code ?? 'unknown',
            })
          );
          resolve();
        });
      });
    } catch (error) {
      retireToken(tokenValue); // never served: nothing else will retire it
      throw error;
    }
    if (closed) {
      // bridge.close() started while the listener was starting: it never saw
      // this scope, so close the fresh listener here (no listener outlives it)
      state.closed = true;
      retireToken(state.token);
      await shutdownListener(state);
      throw new Error(CLOSED_BRIDGE_MESSAGE);
    }
    const address = server.address();
    if (!address || typeof address === 'string') {
      state.closed = true;
      retireToken(state.token);
      await shutdownListener(state);
      throw new Error('internal error: no loopback address');
    }
    state.url = `http://127.0.0.1:${address.port}/mcp`;
    scopes.add(state);
    log('listening', {
      scope: state.label,
      url: state.url,
      serverName,
      tools: initialTools.length,
    });
    return buildScopeApi(state);
  }

  function openScopeTracked(initial: readonly BridgeTool[]): Promise<BridgeScope> {
    const starting = createScope(initial);
    opening.add(starting);
    const forget = (): void => {
      opening.delete(starting);
    };
    starting.then(forget, forget);
    return starting;
  }

  // ------------------------------------------------------------ MCP server

  /** One stateless SDK server per HTTP request (fresh MCP session per call). */
  function buildMcpServer(state: ScopeState): McpSdkServer {
    const server = new McpSdkServer(
      { name: serverName, version: acpClientInfo().version },
      { capabilities: { tools: {} } }
    );
    server.setRequestHandler(ListToolsRequestSchema, () => {
      if (state.closed) {
        // the list passed auth on a scope that closed in between: a closed
        // scope serves no tools (symmetric with handleCallTool)
        log('list_on_closed_scope', { scope: state.label });
        return { tools: [] };
      }
      log('tools_listed', { scope: state.label, count: state.tools.length });
      return {
        tools: state.tools.map((tool) => ({
          name: `${PI_TOOL_PREFIX}${tool.name}`,
          description: tool.description ?? '',
          inputSchema: toInputSchema(tool.parameters),
        })),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, (request) =>
      handleCallTool(state, request.params.name, request.params.arguments)
    );
    return server;
  }

  async function handleRequest(
    scope: ScopeState,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    // Authorization FIRST, before reading the body: an unauthorized request
    // must not make the server consume/buffer its payload (AGENTS.md §15).
    // Constant-time comparison so the token does not leak through timing.
    // Only the owning scope's token is accepted on its port (ADR-0018): any
    // other token, another scope's included, or a closed scope → 401.
    const authorization = req.headers['authorization'];
    if (scope.closed || !isAuthorizedToken(authorization, scope.token)) {
      stats.unauthorizedRequests += 1;
      const reason = scope.closed ? 'closed' : authorization === undefined ? 'missing' : 'mismatch';
      log('unauthorized', {
        scope: scope.label,
        reason,
        method: req.method,
        url: loggedPath(req.url),
        count: stats.unauthorizedRequests,
      });
      // `connection: close`: the body of an unauthorized request is never read, and
      // without it Node keeps the socket open until its request timeout (AGENTS.md §15)
      res.writeHead(401, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    // Content-free observable signal that auth passed, logged BEFORE the
    // body is read (ADR-0013: no prompts, tool args or payloads here) so the
    // close-race tests can wait for it instead of sleeping a fixed time.
    log('authorized', { scope: scope.label, method: req.method, url: loggedPath(req.url) });
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }

    // Body read under a hard cap: past MAX_BODY_BYTES the request is answered
    // 413 and the remaining chunks are drained without buffering, but only
    // for OVERSIZE_DRAIN_GRACE_MS: a client that keeps sending is then cut
    // off instead of being drained until Node's requestTimeout. The grace
    // lets a fast client finish its body and read the 413 reliably.
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let drainTimer: NodeJS.Timeout | undefined;
    try {
      for await (const chunk of req) {
        if (tooLarge) continue; // drain and discard, never buffer
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          log('body_too_large', { scope: scope.label, size, max: MAX_BODY_BYTES });
          // no `Connection: close`: Node would then drop the socket at once and
          // a client that is still writing could lose the 413 to a reset
          // (measured: flaky EPIPE); the grace timer bounds the drain instead
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `request body exceeds ${MAX_BODY_BYTES} bytes` }));
          drainTimer = setTimeout(() => req.destroy(), OVERSIZE_DRAIN_GRACE_MS);
          continue;
        }
        chunks.push(chunk as Buffer);
      }
    } catch (error) {
      // the grace timer destroyed the request while it was still draining
      if (!tooLarge) throw error;
    } finally {
      clearTimeout(drainTimer);
    }
    if (tooLarge) return;
    const raw = Buffer.concat(chunks).toString('utf8');

    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = undefined;
    }
    log('mcp_request', { scope: scope.label, http: req.method, ...describeRpc(body) });

    const server = buildMcpServer(scope);
    // `sessionIdGenerator: undefined` selects stateless mode (the SDK's own doc
    // example); the explicit `undefined` needs a cast under
    // exactOptionalPropertyTypes.
    const statelessOptions = {
      sessionIdGenerator: undefined,
    } as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0];
    const transport = new StreamableHTTPServerTransport(statelessOptions);
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  const defaultScope = await openScopeTracked(initialTools);

  // -------------------------------------------------------------- public API

  return {
    url: defaultScope.url,
    token: defaultScope.token,
    serverName,
    stats,
    setTools(tools: readonly BridgeTool[]): void {
      defaultScope.setTools(tools);
    },
    onBatch(handler: BatchHandler): void {
      defaultScope.onBatch(handler);
    },
    deliverResults(results: readonly BridgeToolResult[]): void {
      defaultScope.deliverResults(results);
    },
    newTurn(): void {
      defaultScope.newTurn();
    },
    isPending(callId: string): boolean {
      return defaultScope.isPending(callId);
    },
    openScope(): Promise<BridgeScope> {
      return openScopeTracked([]);
    },
    closeDefaultScope(): Promise<void> {
      return defaultScope.close();
    },
    releaseParked(reason: string): void {
      defaultScope.releaseParked(reason);
    },
    async close(): Promise<void> {
      if (closed) return closing;
      closed = true;
      closing = (async (): Promise<void> => {
        let parked = 0;
        for (const state of [...scopes]) {
          parked += closeScopeState(state);
          void shutdownListener(state);
        }
        log('closed', { parked });
        // an openScope() still starting closes its own fresh listener and rejects
        await Promise.allSettled([...opening]);
        await Promise.all([...shutdowns]);
      })();
      return closing;
    },
  };
}
