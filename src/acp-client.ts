/**
 * ACP client + `vibe-acp` process pool (implementation plan T3).
 *
 * - {@link VibeProcessPool} keeps one `vibe-acp` child per model alias
 *   (ADR-0007), lazily spawned with the provider-mode env from
 *   `vibe-protocol.ts` (ADR-0006), reaped after `processIdleTimeoutMs` and
 *   killed on dispose — no orphaned processes (AGENTS.md §15).
 * - {@link VibeAcpProcess} owns the ndjson ACP connection over the child's
 *   stdio (SDK 2.9.1: `client().onRequest(...).connect(stream)` with
 *   `ndJsonStream`), the honest `initialize` handshake (AGENTS.md §14), the
 *   `session/request_permission` bridge (ADR-0006) and crash handling.
 * - {@link AcpSession} wraps one ACP session: `session/new`, `session/prompt`
 *   with mapped events + final `{stopReason, usage}`, `session/cancel` with
 *   the abort watchdog, `session/close`.
 *
 * Event mapping (pi-ai semantics; T5 builds the `AssistantMessage` partials):
 * `agent_message_chunk` → text delta, `agent_thought_chunk` → thinking
 * delta, bridge `tool_call`/`tool_call_update` (`_meta.tool_name` starting
 * with the bridge server's `mcp_<server>.pi__` prefix) → parked tool call;
 * builtin tool-call activity carries no Pi mapping and becomes a
 * `tool_activity` marker (heartbeat gate). Usage comes from `usage_update` /
 * the prompt response, cost is
 * forced to 0 (ADR-0003).
 *
 * Wire shapes verified against `vibe-acp` 3.1.4 (base surface; later additions
 * name their own version in place) — docs/research/2026-11-24-vibe-acp-surface.md.
 */
import { spawn } from 'node:child_process';
import { join, posix } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import type { Usage } from '@earendil-works/pi-ai';
import {
  isCompactionToolCall,
  ACP_CLIENT_NAME,
  MODEL_CONFIG_OPTION_ID,
  PERMISSION_OPTION_ALLOW_ONCE,
  PERMISSION_OPTION_ALLOW_ONCE_OUTSIDE_WORKSPACE,
  PERMISSION_OPTION_REJECT_ONCE,
  buildBridgeToolMetaPrefix,
  buildMcpDisplayNamePrefix,
  PROMPT_RESPONSE_USAGE,
  TOOL_CALL_META_TOOL_NAME,
  USAGE_UPDATE_META,
  VIBE_RATE_LIMIT_ERROR_CODE,
  acpClientInfo,
  buildAcpMcpServerEntry,
  buildProviderProcessEnv,
  NEVER_SET_ENV_KEYS,
  PROVIDER_ENABLED_BUILTIN_TOOLS,
  RUST_RUNTIME_READ_FILE_TOOL,
  sanitizeInheritedEnv,
  type BridgeMcpServer,
  type ThinkingOverride,
} from './vibe-protocol.ts';
import { bridgeLogDir } from './pi-paths.ts';
import { appendLogLine, ensureLogDir, resolveErrorSink, type ErrorSink } from './error-log.ts';
import { stringifyRedactedRecord } from './diagnostic-text.ts';

// ------------------------------------------------------------------- errors

export type AcpErrorKind = 'auth' | 'quota' | 'aborted' | 'crashed' | 'protocol';

/** Stable prefix for quota/429 errors so callers can match it (T5). */
export const QUOTA_ERROR_PREFIX = 'Mistral Vibe quota exceeded';
/** The remediation hint auth errors carry (Vibe owns authentication, §14). */
export const AUTH_ERROR_HINT = 'vibe-acp --setup';

export class AcpClientError extends Error {
  readonly kind: AcpErrorKind;
  constructor(kind: AcpErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AcpClientError';
    this.kind = kind;
  }
}

// Fallback matching: Vibe surfaces quota/429 and auth failures as plain
// JSON-RPC error messages whose wording varies by version.
const QUOTA_RE =
  /quota|allowance|\b429\b|rate.?limit|too many requests|insufficient (?:credits|balance)/i;
const AUTH_RE =
  /auth|unauthori[sz]ed|\b401\b|not signed in|sign[ -]?in|log[ -]?in|api[_ -]?key|credentials|access token/i;

/** True for a JSON-RPC error carrying Vibe's rate-limit code (`RequestError.code`). */
function hasRateLimitCode(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === VIBE_RATE_LIMIT_ERROR_CODE
  );
}

/**
 * Maps any error from an ACP request to an {@link AcpClientError} with a
 * stable kind: `quota` (Vibe's rate-limit error code or a matching message;
 * the message starts with {@link QUOTA_ERROR_PREFIX}),
 * `auth` (the message matches `AUTH_RE`; the resulting text then names
 * `vibe-acp --setup`), otherwise `protocol`. An {@link AcpClientError} passes
 * through unchanged.
 */
export function classifyAcpError(error: unknown): AcpClientError {
  if (error instanceof AcpClientError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (hasRateLimitCode(error) || QUOTA_RE.test(message)) {
    return new AcpClientError('quota', `${QUOTA_ERROR_PREFIX}: ${message}`, { cause: error });
  }
  if (AUTH_RE.test(message)) {
    return new AcpClientError(
      'auth',
      `Mistral Vibe authentication is required — run \`${AUTH_ERROR_HINT}\` to sign in, then retry. ` +
        `Underlying error: ${message}`,
      { cause: error }
    );
  }
  return new AcpClientError('protocol', message, { cause: error });
}

// ------------------------------------------------------------- child process

/** Minimal structural type of the spawned `vibe-acp` child (test-injectable). */
export interface VibeChildProcess {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr?: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  kill(signal?: string): boolean;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  /**
   * A failed spawn (ENOENT/EACCES) arrives asynchronously as `'error'`; an
   * unhandled one is thrown out of the event loop (AGENTS.md §15).
   */
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
}

export type SpawnChildFn = (
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd?: string
) => VibeChildProcess;

const defaultSpawnChild: SpawnChildFn = (command, args, env, cwd) =>
  spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    cwd,
  }) as unknown as VibeChildProcess;

// --------------------------------------------------------------- debug log

/**
 * Default debug log dir: `<Pi agent dir>/logs/mistral-bridge/` (AGENTS.md §15;
 * `~/.pi/agent` unless `PI_CODING_AGENT_DIR` moves it, ADR-0029).
 */
export function defaultDebugLogDir(): string {
  return bridgeLogDir();
}

/**
 * Debug log file name `<base>-<pid>[-<sequence>].jsonl`. The process id keeps
 * concurrent Pi processes (main session, subagents) out of each other's files;
 * a shared file interleaves their JSON-RPC ids and turn counters. The optional
 * sequence numbers several files of one process with the same base (the pool's
 * spawn counter).
 */
export function debugLogFileName(
  base: string,
  pid: number = process.pid,
  sequence?: number
): string {
  return sequence === undefined ? `${base}-${pid}.jsonl` : `${base}-${pid}-${sequence}.jsonl`;
}

/**
 * Append-only JSONL log of raw JSON-RPC lines, written only when `debug` is
 * enabled. Registered secrets (the MCP bearer token), `Bearer <token>` values
 * and Authorization values are redacted on a best-effort basis
 * ({@link stringifyRedactedRecord}, AGENTS.md §15). The file is created 0600
 * and a new log directory 0700: the log holds full prompts and tool I/O.
 */
export class AcpDebugLog {
  private readonly path: string;

  constructor(
    dir: string,
    fileName: string,
    private readonly secrets: Set<string>
  ) {
    ensureLogDir(dir);
    this.path = join(dir, fileName);
  }

  /**
   * Registers a secret learned at runtime (a per-session scope token,
   * ADR-0018): it is redacted from every line written from now on.
   */
  addSecret(secret: string): void {
    if (secret) this.secrets.add(secret);
  }

  /** Synchronous append: a crash must not lose already-logged lines. */
  write(direction: 'client->agent' | 'agent->client' | 'system', message: unknown): void {
    const record = { t: new Date().toISOString(), direction, message };
    appendLogLine(this.path, stringifyRedactedRecord(record, this.secrets));
  }

  close(): void {
    // synchronous writes need no teardown
  }
}

/** Tees every JSON-RPC message into the debug log without altering it. */
function teeStream(stream: acp.Stream, log: AcpDebugLog): acp.Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream<acp.AnyMessage, acp.AnyMessage>({
      transform(message, controller): void {
        log.write('agent->client', message);
        controller.enqueue(message);
      },
    })
  );
  const out = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    transform(message, controller): void {
      log.write('client->agent', message);
      controller.enqueue(message);
    },
  });
  void out.readable.pipeTo(stream.writable).catch(() => {
    // the child died mid-write; the exit handler reports that
  });
  return { readable, writable: out.writable };
}

// ------------------------------------------------------------ events & usage

/** A Pi tool call parked by Vibe: handed to the bridge-facing callback. */
export interface ParkedToolCall {
  toolCallId: string;
  /** MCP request name behind the `mcp_<server>.` title (`pi__`-prefixed). */
  name: string;
  title: string;
  rawInput: unknown;
  rawOutput?: unknown;
  status: acp.ToolCallStatus | null | undefined;
}

/** One mapped ACP session update (pi-ai stream semantics; T5 builds partials). */
export type AcpSessionEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'tool_call'; toolCall: ParkedToolCall }
  | { type: 'tool_call_update'; toolCall: ParkedToolCall }
  | { type: 'usage'; usage: Usage; contextSize?: number; contextUsed?: number }
  // builtin tool-call activity that carries no Pi mapping: it wakes the
  // provider's heartbeat gate to re-check `hasActiveToolCalls()` — a builtin
  // (self.wait, the gated-in read_file) runs silently, and only this marker
  // tells the gate that the silence that follows is expected
  // (docs/plans/2026-12-12-provider-stream-heartbeat.md).
  // `providerRead` marks the read_file builtin, the only such activity that
  // recovers a dead turn (ADR-0039)
  | { type: 'tool_activity'; providerRead?: true };

export interface PromptResult {
  stopReason: acp.StopReason;
  /** pi-ai usage incl. cached tokens; cost is forced to 0 (ADR-0003). */
  usage: Usage;
}

function zeroCost(): Usage['cost'] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function toUsage(input: number, output: number, cacheRead: number, totalTokens: number): Usage {
  return { input, output, cacheRead, cacheWrite: 0, totalTokens, cost: zeroCost() };
}

/**
 * Growth of the cumulative counters from `base` to `cumulative`; if any counter
 * decreased, they were reset and `cumulative` counts from zero.
 */
function counterGrowth(base: Usage, cumulative: Usage): Usage {
  const reset =
    cumulative.input < base.input ||
    cumulative.output < base.output ||
    cumulative.cacheRead < base.cacheRead ||
    cumulative.totalTokens < base.totalTokens;
  if (reset) return cumulative;
  return toUsage(
    cumulative.input - base.input,
    cumulative.output - base.output,
    cumulative.cacheRead - base.cacheRead,
    cumulative.totalTokens - base.totalTokens
  );
}

/** Wire shape of the unstable `session/prompt` response `usage` field. */
interface WirePromptUsage {
  totalTokens?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  cachedReadTokens?: unknown;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapWireUsage(raw: unknown, fallback: Usage | null): Usage {
  if (!isPlainObject(raw)) return fallback ?? toUsage(0, 0, 0, 0);
  const wire = raw as WirePromptUsage;
  return toUsage(
    num(wire.inputTokens),
    num(wire.outputTokens),
    num(wire.cachedReadTokens),
    num(wire.totalTokens)
  );
}

/** The session's context size of a `usage_update`, when it carries a positive one. */
function reportedSize(update: acp.SessionUpdate): number | undefined {
  if (update.sessionUpdate !== 'usage_update') return undefined;
  return num(update.size) > 0 ? update.size : undefined;
}

function mapUsageUpdate(update: acp.UsageUpdate): {
  usage: Usage;
  /** False when the update carries no token counters (`_meta.promptTokens`): it must not move the baseline. */
  hasCounters: boolean;
  /** Tokens in context now (ADR-0026): `used`, else `_meta.lastTurnTotalTokens`, else 0 (unknown). */
  reading: number;
  contextSize: number;
  contextUsed: number;
} {
  const meta = isPlainObject(update._meta) ? update._meta : {};
  return {
    hasCounters: typeof meta[USAGE_UPDATE_META.promptTokens] === 'number',
    usage: toUsage(
      num(meta[USAGE_UPDATE_META.promptTokens]),
      num(meta[USAGE_UPDATE_META.completionTokens]),
      num(meta[USAGE_UPDATE_META.cachedTokens]),
      num(meta[USAGE_UPDATE_META.totalTokens])
    ),
    reading: contextReading(update.used, meta),
    contextSize: update.size,
    contextUsed: update.used,
  };
}

/**
 * Tokens currently in context (ADR-0026): ACP's `used`; `_meta.lastTurnTotalTokens`
 * (Vibe 3.2.0+) repeats it and covers a `0` that Vibe sends before it has
 * measured a call. 0 means unknown. Never the session counter `_meta.totalTokens`.
 */
function contextReading(used: unknown, meta: Record<string, unknown>): number {
  if (num(used) > 0) return num(used);
  const lastTurn = num(meta[USAGE_UPDATE_META.lastTurnTotalTokens]);
  return lastTurn > 0 ? lastTurn : 0;
}

// ------------------------------------------------------------- event mapping

/**
 * A tool call is a bridge (Pi) tool iff its `_meta.tool_name` starts with the
 * bridge server's own `mcp_<server>.pi__` prefix — the exact form vibe-acp
 * 3.1.4 puts on MCP tool calls (wire evidence `spikes/out/*-acp-raw.jsonl`,
 * e.g. `mcp_pi.pi__echo`; docs/research/2026-11-24-vibe-acp-surface.md). A
 * `pi__`-prefixed tool of any OTHER MCP server (e.g. `mcp_evil.pi__steal`,
 * which the user's own Vibe config can contribute to every session) is
 * rejected, as is the bare `pi__<tool>` form.
 *
 * Safety argument behind mapping by tool name at all (ADR-0011, amending
 * ADR-0006): (a) `VIBE_ENABLED_TOOLS` admits the bridge server's tool display
 * names plus exactly one builtin, the read-only `read_file`
 * (`PROVIDER_ENABLED_BUILTIN_TOOLS`), which Vibe resolves itself; every
 * other builtin that Vibe maps through `RUST_BUILTIN_TOOL_SOURCES` is
 * policy-denied and never raises a
 * `session/request_permission` (Vibe's agent / subagent / self builtins are
 * outside this gate, ADR-0011 Consequences; docs/research/2026-11-24-vibe-acp-surface.md,
 * paid run prompt 2: `tool_denied` / `approvalSource:"never"` without any
 * request to the client). (b) Permission requests are granted once for bridge
 * tools and for allowed `read_file` calls (ADR-0014, ADR-0044); a request for
 * any other toolCallId — a read Vibe flagged outside the allowlist, or an
 * anomaly — is answered `reject_once` and logged.
 */
export function isBridgeToolName(
  toolName: unknown,
  mcpServerName: string | undefined
): toolName is string {
  return (
    typeof toolName === 'string' &&
    mcpServerName !== undefined &&
    toolName.startsWith(buildBridgeToolMetaPrefix(mcpServerName))
  );
}

/**
 * The MCP request name behind a bridge `_meta.tool_name`
 * (`mcp_<server>.pi__<tool>` → `pi__<tool>`), i.e. the name the bridge's MCP
 * server published for the tool.
 */
export function bridgeToolRequestName(toolName: string, mcpServerName: string): string {
  const displayPrefix = buildMcpDisplayNamePrefix(mcpServerName);
  return toolName.startsWith(displayPrefix) ? toolName.slice(displayPrefix.length) : toolName;
}

function readToolName(meta: { [key: string]: unknown } | null | undefined): unknown {
  return meta?.[TOOL_CALL_META_TOOL_NAME];
}

/**
 * Extracts the `model` select options from a `session/new` response (T7 reads
 * the model list from here; alias = `value`, API model id = `description`).
 */
export function extractModelOptions(
  configOptions: acp.SessionConfigOption[] | null | undefined
): acp.SessionConfigSelectOption[] {
  const option = configOptions?.find((o) => o.id === MODEL_CONFIG_OPTION_ID);
  if (option?.type !== 'select') return [];
  const options = option.options;
  if (options.length > 0 && options.every((o) => 'options' in o)) {
    return options.flatMap((o) => o.options);
  }
  return options as acp.SessionConfigSelectOption[];
}

// ------------------------------------------------------------------ AcpPrompt

/**
 * One `session/prompt` turn: an async iterable of mapped
 * {@link AcpSessionEvent}s plus {@link result} for the final
 * `{stopReason, usage}` (rejected with an {@link AcpClientError} on failure).
 */
export class AcpPrompt implements AsyncIterable<AcpSessionEvent> {
  private readonly queue: AcpSessionEvent[] = [];
  private wakeups: Array<() => void> = [];
  private resultWaiters: Array<{
    resolve: (result: PromptResult) => void;
    reject: (error: unknown) => void;
  }> = [];
  private settled = false;
  private failure: AcpClientError | null = null;
  private value: PromptResult | null = null;

  get isSettled(): boolean {
    return this.settled;
  }

  push(event: AcpSessionEvent): void {
    if (this.settled) return;
    this.queue.push(event);
    this.wake();
  }

  finish(result: PromptResult): void {
    if (this.settled) return;
    this.settled = true;
    this.value = result;
    this.settle();
  }

  fail(error: AcpClientError): void {
    if (this.settled) return;
    this.settled = true;
    this.failure = error;
    this.settle();
  }

  private settle(): void {
    this.wake();
    const waiters = this.resultWaiters;
    this.resultWaiters = [];
    for (const waiter of waiters) {
      if (this.failure) waiter.reject(this.failure);
      else waiter.resolve(this.value as PromptResult);
    }
  }

  private wake(): void {
    const pending = this.wakeups;
    this.wakeups = [];
    for (const wake of pending) wake();
  }

  result(): Promise<PromptResult> {
    if (this.settled) {
      return this.failure
        ? Promise.reject(this.failure)
        : Promise.resolve(this.value as PromptResult);
    }
    return new Promise<PromptResult>((resolve, reject) => {
      this.resultWaiters.push({ resolve, reject });
    });
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AcpSessionEvent> {
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.settled) return; // a failure is reported via result()
      await new Promise<void>((resolve) => this.wakeups.push(resolve));
    }
  }
}

// --------------------------------------------------------------- AcpSession

export interface NewSessionParams {
  cwd: string;
  /**
   * The bridge MCP server of the owning Pi session. Omit for a
   * discovery-only session (ADR-0005) or an AskVibe session (ADR-0004 —
   * Vibe runs WITHOUT the Pi MCP server): `session/new` then gets
   * `mcpServers: []` and the child serves no Pi tools.
   */
  mcpServer?: BridgeMcpServer | undefined;
  /** Bridge-facing callback invoked for every parked Pi tool call (ADR-0002). */
  onParkedToolCall?: (call: ParkedToolCall) => void;
  /**
   * AskVibe sessions (ADR-0004) map EVERY tool call to an event — Vibe's own
   * builtins included — so the tool can render progress; provider sessions
   * only map the bridge's own MCP tools (ADR-0006). Default false.
   */
  mapAllToolCalls?: boolean | undefined;
  /**
   * A compaction does not raise the context reading until
   * {@link AcpSession.releaseCompactionBrake} (ADR-0036). Default false.
   */
  brakeCompaction?: boolean | undefined;
}

export interface ToolCallInfo {
  title: string;
  toolName: unknown;
  rawInput: unknown;
  /**
   * Accumulated `kind` of the tool call, captured from `tool_call` /
   * `tool_call_update` (ACP patch semantics); `undefined` when unknown.
   */
  kind?: acp.ToolKind | undefined;
  /**
   * Accumulated reported locations (absolute file paths) of the tool call,
   * captured like {@link kind}; `undefined` when the agent reported none.
   */
  locations?: acp.ToolCallLocation[] | undefined;
}

/**
 * ADR-0014 provider-mode read allowlist: resolved absolute path prefixes
 * (from src/config.ts). `denied` always wins over `allowed`, even when
 * a path is under both.
 */
export interface ProviderReadAllowlist {
  allowed: readonly string[];
  denied: readonly string[];
}

/**
 * True when the absolute, already normalized `path` is `prefix` itself or
 * lies underneath it. `prefix` is normalized here and its trailing slashes are
 * ignored (a lone `/` stays), so `/x/vibe/` also matches the directory
 * `/x/vibe` (ADR-0017). The comparison is case-sensitive.
 */
function isUnderPathPrefix(path: string, prefix: string): boolean {
  const normalizedPrefix = posix.normalize(prefix).replace(/(?<=.)\/+$/, '');
  if (path === normalizedPrefix) return true;
  return path.startsWith(normalizedPrefix === '/' ? '/' : `${normalizedPrefix}/`);
}

/**
 * ADR-0045: maps the spellings a case- and normalisation-insensitive filesystem
 * (macOS APFS default) treats as one name to one string, e.g. U+017F and `s`.
 * The first lower-casing is needed for U+1E9E, which upper-casing alone leaves
 * unexpanded. Only for the deny comparison: it over-matches by design.
 */
function foldDeniedPath(path: string): string {
  return path.normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFD');
}

/**
 * ADR-0017, ADR-0045: like {@link isUnderPathPrefix} but Unicode-folded. Used
 * only for the deny comparison; on a case-sensitive filesystem it merely
 * over-denies.
 */
function isUnderDeniedPathPrefix(path: string, prefix: string): boolean {
  return isUnderPathPrefix(foldDeniedPath(path), foldDeniedPath(prefix));
}

/** ADR-0016: true only for the builtins in {@link PROVIDER_ENABLED_BUILTIN_TOOLS}. */
function isProviderReadBuiltin(toolName: unknown): boolean {
  return PROVIDER_ENABLED_BUILTIN_TOOLS.some((builtin) => builtin === toolName);
}

/** The `tool_activity` marker of one non-bridge tool call in provider mode. */
function toolActivity(toolName: unknown): AcpSessionEvent {
  return isProviderReadBuiltin(toolName) || toolName === RUST_RUNTIME_READ_FILE_TOOL
    ? { type: 'tool_activity', providerRead: true }
    : { type: 'tool_activity' };
}

/**
 * Issue #91: a Vibe subagent tool call arrives with the tool call ONLY inside
 * the permission request - no preceding `tool_call` session update exists to
 * map the id (wire evidence:
 * docs/research/2026-12-14-subagent-permission-requests.md). Rebuilds the
 * decision input from the request's own `toolCall` with the SAME shape and
 * the same fields `AcpSession.handleUpdate` records: the tool name comes
 * from `_meta.tool_name` (`TOOL_CALL_META_TOOL_NAME`, src/vibe-protocol.ts)
 * exactly like a `tool_call` update - the human-readable `title` is never
 * a decision input, and a request without `_meta.tool_name` fails closed.
 * Locations are forwarded too: vibe-acp 3.2.10 sends them on every request,
 * so a subagent read is decided by the ADR-0014 allowlist; 3.2.3 sends none,
 * and such a read fails closed.
 */
function permissionRequestToolCallInfo(params: acp.RequestPermissionRequest): ToolCallInfo {
  return {
    title: params.toolCall.title ?? '',
    toolName: readToolName(params.toolCall._meta),
    rawInput: params.toolCall.rawInput,
    kind: params.toolCall.kind ?? undefined,
    locations: params.toolCall.locations ?? undefined,
  };
}

/**
 * ADR-0014: true only for a `kind === "read"` tool call of the `read_file`
 * builtin (ADR-0016; a missing or foreign tool name fails closed) whose reported
 * locations are ALL under an allowed prefix and NONE under a denied prefix
 * (denied always wins). Reads without a reported location cannot be verified
 * and are not allowed. The caller still answers with a one-time grant — never
 * `allow_always` / `allow_always_permanent` — and never leaves the
 * request pending (ADR-0006).
 *
 * ADR-0015: locations are taken from Vibe's tracked `tool_call` /
 * `tool_call_update` payloads (from the request itself for a subagent call);
 * ADR-0044 additionally runs this check on the request's own locations.
 * A non-absolute location is rejected (fail closed). Matching is
 * normalized-lexical: location and prefixes are compared after
 * `path.posix.normalize`, so `..` / `.` segments cannot escape a prefix;
 * symlinks are not resolved. ADR-0017/0045: the denied comparison is
 * Unicode-folded, the allowed comparison stays exact (fail closed on both
 * sides).
 */
export function isAllowedProviderRead(
  info: ToolCallInfo | undefined,
  allowlist: ProviderReadAllowlist | undefined
): boolean {
  if (allowlist === undefined || info?.kind !== 'read') return false;
  if (!isProviderReadBuiltin(info.toolName)) return false;
  const locations = info.locations ?? [];
  if (locations.length === 0) return false;
  return locations.every((location) => {
    if (!posix.isAbsolute(location.path)) return false;
    const path = posix.normalize(location.path);
    return (
      !allowlist.denied.some((prefix) => isUnderDeniedPathPrefix(path, prefix)) &&
      allowlist.allowed.some((prefix) => isUnderPathPrefix(path, prefix))
    );
  });
}

/**
 * Python `str.strip()` whitespace (str.isspace()), which Vibe's path
 * normalization applies to the model-supplied read path before resolving it
 * (vibe/utils/paths.py `normalize_windows_path`, identical in vibe-acp 3.2.3
 * and 3.2.10). JavaScript `trim()` must not be used here: Python also strips
 * U+001C-U+001F and U+0085, while JS also strips U+FEFF, which Python keeps.
 * Written as code points rather than a regex because the set contains control
 * characters on purpose.
 */
function isPythonStripWhitespace(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code >= 0x09 && code <= 0x0d) ||
    (code >= 0x1c && code <= 0x20) ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

/**
 * True when Python `str.strip()` would change `value` at either end.
 * All Python whitespace code points are in the BMP, so `charAt` on the
 * final UTF-16 code unit is sufficient — no surrogate-pair handling needed.
 */
function pythonStripChanges(value: string): boolean {
  return (
    value.length > 0 &&
    (isPythonStripWhitespace(value.charAt(0)) ||
      isPythonStripWhitespace(value.charAt(value.length - 1)))
  );
}

/**
 * True when Python's `pathlib.PurePath.expanduser()` would home-expand
 * `rawPath`. It expands only when the path has no root and no drive and its
 * first parsed part starts with `~`, and parsing drops empty and `.` segments
 * (so `./~/x` and `.//~/x` expand, while `/~/x` and `a/../~/x` do not;
 * verified against CPython 3.12). Both `/` and `\\` are treated as
 * separators: that matches pathlib on Windows, and on POSIX - where a
 * backslash is a plain character Python would not expand after - it only
 * over-rejects (fail closed).
 */
function isHomeExpandedByPython(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const firstSegment = rawPath.split(/[/\\]/).find((segment) => segment !== '' && segment !== '.');
  if (!firstSegment?.startsWith('~')) return false;
  return platform === 'win32' ? !/^[A-Za-z]:|^[/\\]/.test(rawPath) : !rawPath.startsWith('/');
}

/**
 * True when `rawPath` matches Vibe 3.2.10's MSYS drive form
 * (`vibe/utils/paths.py` L12, `_MSYS_DRIVE = re.compile(r"/([A-Za-z])([/\\].*)?", re.DOTALL)`):
 * a leading slash, one ASCII drive letter, then optionally a separator and the
 * rest. On win32 Vibe folds these to native drive paths before opening
 * (`/c/tmp/x` → `C:/tmp/x`, `/c` → `C:/`, `/c\\tmp` → `C:/tmp`), so the string
 * the bridge checks is not the string Vibe opens (Sourcery 5117155382,
 * Proposed ADR-0046). On POSIX the same string is an ordinary absolute path
 * and Vibe does not fold it (`paths.py` L47 gates the fold on `is_windows()`).
 */
function isMsysDrivePath(rawPath: string): boolean {
  return /^\/[A-Za-z]([/\\][\s\S]*)?$/.test(rawPath);
}

/**
 * ADR-0044 (amended 2027-01-01): true when `rawPath` is a read path Python
 * would open exactly as spelled - no leading or trailing Python whitespace
 * (Vibe's permission resolver strips it before opening the file) and no home
 * expansion. Proposed ADR-0046 adds the win32-only MSYS drive-form rejection:
 * on win32 a raw path that Vibe would fold to a native drive path before
 * opening fails closed (Sourcery 5117155382, Fix A).
 */
export function isStableProviderReadPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return (
    rawPath.length > 0 &&
    !pythonStripChanges(rawPath) &&
    !isHomeExpandedByPython(rawPath, platform) &&
    !(platform === 'win32' && isMsysDrivePath(rawPath))
  );
}

/**
 * The `filePath` string a rawInput carries, or undefined when the rawInput is
 * absent, not a plain object, or carries no `filePath` string (the wire key
 * is `filePath`; see {@link isStableProviderReadRawInput}).
 */
function providerReadRawInputFilePath(rawInput: unknown): string | undefined {
  if (!isPlainObject(rawInput)) return undefined;
  const filePath = rawInput['filePath'];
  return typeof filePath === 'string' ? filePath : undefined;
}

/**
 * ADR-0044 (amended 2027-01-01) plus Proposed ADR-0046 (win32 MSYS drive-form
 * rejection): true when the `rawInput` of a `read_file` call carries a
 * `filePath` string that {@link isStableProviderReadPath} accepts. Vibe
 * reports the read argument under the wire key `filePath`
 * (ProtocolModel's `to_camel` alias generator; `effect_input_json` dumps
 * `by_alias=True` - verified by running the models of vibe-acp 3.2.3 and
 * 3.2.10). A rawInput without a `filePath` string fails closed: a read-kind
 * `read_file` effect always carries one (`FileReadEffectInput.file_path` is
 * required), so its absence means the call cannot be verified.
 *
 * Why this check exists: Vibe builds every reported location from the raw
 * argument (`Path(raw).resolve()` - `~` unexpanded, whitespace kept), while
 * its permission resolver strips Python whitespace and home-expands before
 * opening the file. A raw path that either transformation would change can
 * therefore open a different file than every reported location suggests.
 */
export function isStableProviderReadRawInput(rawInput: unknown): boolean {
  const filePath = providerReadRawInputFilePath(rawInput);
  return filePath !== undefined && isStableProviderReadPath(filePath);
}

/** One ACP session inside a {@link VibeAcpProcess}. */
export class AcpSession {
  readonly sessionId: string;
  readonly modes: acp.SessionModeState | null | undefined;
  readonly configOptions: acp.SessionConfigOption[] | null | undefined;
  /**
   * This session's own bridge MCP server name (`<family>_<label>`, ADR-0019);
   * undefined without a bridge server (discovery / AskVibe) — then no tool
   * maps to a bridge tool.
   */
  readonly mcpServerName: string | undefined;
  /**
   * The session cwd passed to `session/new`. The Vibe process runs in the
   * same directory (src/provider.ts passes one value to both the spawn and
   * session/new), and it is the base `Path(raw).resolve()` joins relative
   * read arguments to when building the reported locations (ADR-0044).
   */
  readonly cwd: string;
  private readonly process: VibeAcpProcess;
  private readonly onParkedToolCall: ((call: ParkedToolCall) => void) | undefined;
  private readonly mapAllToolCalls: boolean;
  private readonly toolCalls = new Map<string, ToolCallInfo>();
  /**
   * Tool calls of the ACTIVE prompt that have not reached a terminal status.
   * Scoped per prompt on purpose: an unterminated call must not make a later
   * prompt's genuine model silence look like expected silence (the provider
   * heartbeat gate keys on this set).
   */
  private readonly activeToolCalls = new Set<string>();
  private activePrompt: AcpPrompt | null = null;
  private dirtyFlag = false;
  private reportedContextSize: number | undefined;
  private compactedFlag = false;
  private compactionRaisesFlag = false;
  /** While true a compaction leaves the reading as measured (ADR-0036). */
  private compactionBraked: boolean;
  /**
   * `usage_update._meta` and the prompt-response `usage` are CUMULATIVE per ACP
   * session (Vibe 3.1.4); the bridge reports the usage of the last model call
   * (a delta against this baseline) so Pi sees the real context size instead
   * of a sum that grows by a full context per step.
   */
  private usageBaseline: Usage = toUsage(0, 0, 0, 0);
  private lastStepUsage: Usage | null = null;
  /** The last context reading Vibe sent, kept across prompts (ADR-0026); 0 = none seen yet. */
  private lastReading = 0;
  /**
   * Uncapped counter growth per usage step, summed since the last
   * {@link takeBilled} (ADR-0034 `billed`). Fed per counter snapshot against
   * the billed baseline below — separate from `usageBaseline`, which only
   * serves message.usage (ADR-0026) — so a counter reset between two takes
   * can neither lose nor double-count growth. `billedPrompt` includes the
   * cached tokens Vibe's `promptTokens` includes.
   */
  private billedPrompt = 0;
  private billedCompletion = 0;
  private billedCached = 0;
  /**
   * The cumulative counter baseline of `billed` alone; null while no counter
   * snapshot was seen. The prompt-response fallback feeds it only on the
   * session's first prompt and only while nothing was counted (null or an
   * all-zero snapshot): that response is cumulative from zero in every
   * measured version. Any later response adds nothing — on vibe-acp 3.2.3 a
   * 2nd+ prompt's response is the per-prompt DELTA
   * (docs/research/2026-12-26-vibe-acp-usage-telemetry.md section 5), and
   * storing it as a baseline would inflate the next snapshot's growth. The
   * next usage_update's cumulative counters then cover the growth.
   */
  private billedBaseline: Usage | null = null;
  private promptsStarted = 0;
  /** True once a usage_update of the ACTIVE prompt was mapped (the response usage is then ignored). */
  private stepSeenInPrompt = false;
  private usageWarned = false;
  private closed = false;

  constructor(
    process: VibeAcpProcess,
    response: acp.NewSessionResponse,
    params: NewSessionParams,
    earlyContextSize?: number
  ) {
    this.process = process;
    this.reportedContextSize = earlyContextSize;
    this.sessionId = response.sessionId;
    this.modes = response.modes;
    this.configOptions = response.configOptions;
    this.mcpServerName = params.mcpServer?.name;
    this.cwd = params.cwd;
    this.onParkedToolCall = params.onParkedToolCall;
    this.mapAllToolCalls = params.mapAllToolCalls ?? false;
    this.compactionBraked = params.brakeCompaction ?? false;
  }

  /**
   * The latest positive `usage_update.size` of this session: Vibe's compaction
   * threshold (ADR-0035); undefined while none was reported.
   */
  get contextSize(): number | undefined {
    return this.reportedContextSize;
  }

  /**
   * True once Vibe compacted this session (ADR-0035). Set when the
   * notification arrives, not when its event is consumed, so it also holds for
   * a compaction between two prompts or while a turn is parked. Never set on
   * an AskVibe session.
   */
  get compacted(): boolean {
    return this.compactedFlag;
  }

  /**
   * True once a compaction of this session must raise the context reading
   * (ADR-0035): any compaction but a braked one (ADR-0036).
   */
  get compactionRaisesReading(): boolean {
    return this.compactionRaisesFlag;
  }

  /** Ends the brake of {@link NewSessionParams.brakeCompaction}: the first prompt is over. */
  releaseCompactionBrake(): void {
    this.compactionBraked = false;
  }

  /** True after a crash or a watchdog kill — the next turn must rebuild (ADR-0003). */
  get dirty(): boolean {
    return this.dirtyFlag;
  }

  get hasActivePrompt(): boolean {
    return this.activePrompt !== null;
  }

  markDirty(): void {
    this.dirtyFlag = true;
  }

  /**
   * Counter growth since the previous call, uncapped (ADR-0034 `billed`): the
   * summed per-step deltas, cleared by the call. `input` excludes the cached
   * tokens that Vibe's `promptTokens` counter includes.
   */
  takeBilled(): { input: number; output: number; cacheRead: number } {
    const prompt = this.billedPrompt;
    const completion = this.billedCompletion;
    const cached = this.billedCached;
    this.billedPrompt = 0;
    this.billedCompletion = 0;
    this.billedCached = 0;
    return {
      input: Math.max(0, prompt - cached),
      output: completion,
      cacheRead: cached,
    };
  }

  /** Vibe's last context reading (ADR-0026); 0 while unknown. */
  get contextReading(): number {
    return this.lastReading;
  }

  /**
   * Feeds one cumulative counter snapshot into the billed accumulators
   * (ADR-0034): the uncapped growth against the billed baseline.
   */
  private feedBilled(cumulative: Usage): void {
    const growth = counterGrowth(this.billedBaseline ?? toUsage(0, 0, 0, 0), cumulative);
    this.billedPrompt += growth.input;
    this.billedCompletion += growth.output;
    this.billedCached += growth.cacheRead;
    this.billedBaseline = cumulative;
  }

  /** All toolCallIds seen on this session (permission mapping, ADR-0006). */
  knownToolCallIds(): string[] {
    return [...this.toolCalls.keys()];
  }

  toolCallInfo(toolCallId: string): ToolCallInfo | undefined {
    return this.toolCalls.get(toolCallId);
  }

  /**
   * True while at least one tool call of the active prompt has not reached a
   * terminal status: builtins like self.wait run with no further session
   * updates in between, so this is the heartbeat gate's signal that stream
   * silence is expected (docs/adr/0030-provider-stream-heartbeat.md).
   */
  hasActiveToolCalls(): boolean {
    return this.activeToolCalls.size > 0;
  }

  /** The `model` config options of this session (alias + API model id) for T7. */
  modelOptions(): acp.SessionConfigSelectOption[] {
    return extractModelOptions(this.configOptions);
  }

  /**
   * `session/set_mode` (standard ACP; on vibe-acp 3.1.4 it switches the
   * session's approval policy 1:1 — research doc §"Approval policy vs
   * agent"). AskVibe uses it to select the requested mode before prompting
   * (ADR-0004; the mode ids come from `vibeModeIdFor`, src/vibe-protocol.ts).
   */
  async setMode(modeId: string): Promise<void> {
    if (this.closed)
      throw new AcpClientError('protocol', `ACP session ${this.sessionId} is closed`);
    await this.process.request(acp.AGENT_METHODS.session_set_mode, {
      sessionId: this.sessionId,
      modeId,
    });
  }

  /** Sends `session/prompt`; returns the event stream immediately. */
  prompt(input: string | acp.ContentBlock[]): AcpPrompt {
    if (this.closed)
      throw new AcpClientError('protocol', `ACP session ${this.sessionId} is closed`);
    if (!this.process.alive) {
      throw new AcpClientError(
        'crashed',
        `vibe-acp for model ${this.process.modelLabel} is dead — respawned on next use; session is dirty (ADR-0003)`
      );
    }
    if (this.activePrompt) {
      throw new AcpClientError(
        'protocol',
        `a prompt is already in flight on ACP session ${this.sessionId}`
      );
    }
    const blocks: acp.ContentBlock[] =
      typeof input === 'string' ? [{ type: 'text', text: input }] : input;
    const prompt = new AcpPrompt();
    this.activePrompt = prompt;
    this.promptsStarted += 1;
    this.stepSeenInPrompt = false;
    // a fresh prompt starts with no tool call in flight
    this.activeToolCalls.clear();
    void this.runPrompt(prompt, blocks);
    return prompt;
  }

  private async runPrompt(prompt: AcpPrompt, blocks: acp.ContentBlock[]): Promise<void> {
    try {
      const response = await this.process.request<acp.PromptResponse>('session/prompt', {
        sessionId: this.sessionId,
        prompt: blocks,
      });
      const rawUsage = (response as unknown as Record<string, unknown>)[PROMPT_RESPONSE_USAGE];
      // The response usage semantics are version-dependent (measured in the
      // debug logs, docs/research/2026-12-26-vibe-acp-usage-telemetry.md
      // section 5): up to vibe-acp 3.2.1 the response counters are cumulative
      // across the prompts of one ACP session like the usage_updates; on
      // 3.2.3 the response of a 2nd+ prompt carries the per-prompt delta
      // instead (1st prompts read the same in both).
      // The last step seen on the stream wins; only a prompt without any
      // usage_update derives its step from the response, as a delta.
      const usage =
        this.stepSeenInPrompt && this.lastStepUsage
          ? this.lastStepUsage
          : this.stepFromResponse(mapWireUsage(rawUsage, null));
      prompt.finish({ stopReason: response.stopReason, usage });
    } catch (error) {
      prompt.fail(this.process.classifyError(error));
    } finally {
      if (this.activePrompt === prompt) this.activePrompt = null;
      // activity is scoped to the prompt: whatever is still open belongs to a
      // prompt that is over (its metadata stays for a late permission request)
      this.activeToolCalls.clear();
    }
  }

  /**
   * `session/cancel` plus the abort watchdog: if the prompt does not resolve
   * within `abortWatchdogMs`, the child is killed and the session marked
   * dirty (a pending `session/request_permission` makes `session/cancel` hang
   * on Vibe 3.1.4 — ADR-0006; rebuild per ADR-0003).
   */
  async cancel(): Promise<void> {
    const prompt = this.activePrompt;
    // Armed BEFORE `session/cancel`: if the notification itself rejects while
    // the child is still alive (broken stdin, hung write), the turn must still
    // be failed and the child killed — the caller cannot rely on a throw
    // reaching anyone (abort handlers swallow it), which used to leave the
    // prompt hung with no watchdog.
    const watchdog =
      prompt !== null && !prompt.isSettled
        ? setTimeout(() => this.failHungPrompt(prompt), this.process.abortWatchdogMs)
        : null;
    try {
      await this.process.notify('session/cancel', { sessionId: this.sessionId });
    } catch (error) {
      if (!this.process.alive) return; // the prompt fails through the exit path
      if (watchdog !== null) {
        clearTimeout(watchdog);
        if (prompt !== null) this.failHungPrompt(prompt);
      }
      throw this.process.classifyError(error);
    }
    if (watchdog === null || prompt === null) return;
    try {
      await prompt.result();
    } catch {
      // the outcome (cancelled / aborted / crashed) is reported via result()
    } finally {
      clearTimeout(watchdog);
    }
  }

  /**
   * Fails a prompt that `session/cancel` could not settle in time (or at all)
   * and kills the child: pending-permission cancel-hang on Vibe 3.1.4
   * (ADR-0006) plus the session marked dirty for a rebuild (ADR-0003).
   */
  private failHungPrompt(prompt: AcpPrompt): void {
    if (this.activePrompt !== prompt || prompt.isSettled) return;
    this.markDirty();
    prompt.fail(
      new AcpClientError(
        'aborted',
        `session/cancel did not resolve within ${this.process.abortWatchdogMs} ms — killed the vibe-acp ` +
          `child (pending-permission cancel-hang on Vibe 3.1.4, ADR-0006); session marked dirty (ADR-0003)`
      )
    );
    this.process.killNow();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.process.forgetSession(this.sessionId);
    if (this.activePrompt && !this.activePrompt.isSettled) {
      this.activePrompt.fail(
        new AcpClientError(
          'protocol',
          `ACP session ${this.sessionId} was closed with a prompt in flight`
        )
      );
    }
    if (!this.process.alive) return;
    try {
      await this.process.request('session/close', { sessionId: this.sessionId });
    } catch (error) {
      if (this.process.alive) throw this.process.classifyError(error);
    }
  }

  /** Routes one `session/update` notification (called by the owning process). */
  handleUpdate(update: acp.SessionUpdate): void {
    this.reportedContextSize = reportedSize(update) ?? this.reportedContextSize;
    if (!this.mapAllToolCalls && isCompactionToolCall(update)) {
      this.compactedFlag = true;
      this.compactionRaisesFlag ||= !this.compactionBraked;
      this.process.reportVibeCompaction(this.compactionBraked);
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const info: ToolCallInfo = {
        title: update.title ?? '',
        toolName: readToolName(update._meta),
        rawInput: update.rawInput,
        kind: update.kind ?? undefined,
        locations: update.locations ?? undefined,
      };
      const existing = this.toolCalls.get(update.toolCallId);
      this.toolCalls.set(
        update.toolCallId,
        existing ? { ...existing, ...definedOnly(info) } : info
      );
    }
    const event = this.mapUpdate(update);
    // A terminal update is the last event for that tool call id: no permission
    // request or Pi mapping can need its metadata anymore, so drop it. Without
    // this a long-lived session retained every id + rawInput until it closed.
    // A usage snapshot is NOT a terminal marker: it can arrive while a call is
    // still running, and clearing on it would lose the id a later permission
    // request maps against (ADR-0006).
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (update.status === 'completed' || update.status === 'failed') {
        this.toolCalls.delete(update.toolCallId);
        this.activeToolCalls.delete(update.toolCallId);
      } else {
        this.activeToolCalls.add(update.toolCallId);
      }
    }
    if (!event) return;
    if (event.type === 'tool_call') this.onParkedToolCall?.(event.toolCall);
    this.activePrompt?.push(event);
  }

  /**
   * The step of a prompt that streamed no usage_update, derived from the
   * prompt response. message.usage keeps the ADR-0026 computation; billed is
   * fed from the first prompt's response only (see {@link billedBaseline}).
   */
  private stepFromResponse(cumulative: Usage): Usage {
    const nothingCounted = (this.billedBaseline?.totalTokens ?? 0) === 0;
    if (this.promptsStarted === 1 && nothingCounted) this.feedBilled(cumulative);
    return this.stepUsage(cumulative, undefined, this.lastReading);
  }

  /**
   * Usage of the last model call from a cumulative snapshot: the difference to
   * the previous snapshot of this ACP session (`input` excludes the cached
   * tokens that `promptTokens` includes). An unchanged snapshot (Vibe repeats
   * updates) keeps the previous step; a decreasing counter is a reset and is
   * taken as it is. One content-free warning when a step is larger than the
   * context window the same update reports (counter semantics changed).
   */
  private stepUsage(cumulative: Usage, contextSize: number | undefined, reading: number): Usage {
    const growth = counterGrowth(this.usageBaseline, cumulative);
    const { input: prompt, output: completion, cacheRead: cached, totalTokens: total } = growth;
    this.usageBaseline = cumulative;
    if (prompt === 0 && completion === 0 && cached === 0 && total === 0) {
      return this.repeatLastStep();
    }
    // ADR-0026: Pi reads `totalTokens` as the context size and `input + cacheRead`
    // as the size of one request. The reading replaces the counter delta, and an
    // interval that covers several calls is capped at it (cached part first).
    // Without any reading the delta stays, as before.
    if (reading > 0) this.lastReading = reading;
    const cap = this.lastReading > 0 ? this.lastReading : Number.POSITIVE_INFINITY;
    const cacheRead = Math.min(cached, cap);
    const input = Math.max(0, Math.min(prompt, cap) - cacheRead);
    const step = toUsage(
      input,
      completion,
      cacheRead,
      this.lastReading > 0 ? this.lastReading : total
    );
    this.lastStepUsage = step;
    this.stepSeenInPrompt = true;
    if (!this.usageWarned && contextSize !== undefined && contextSize > 0 && total > contextSize) {
      this.usageWarned = true;
      this.process.reportUsageImplausible();
    }
    return step;
  }

  /** An unchanged or counter-less snapshot: the previous step stays (and counts as seen for this prompt). */
  private repeatLastStep(): Usage {
    if (this.lastStepUsage) this.stepSeenInPrompt = true;
    return this.lastStepUsage ?? toUsage(0, 0, 0, 0);
  }

  private mapUpdate(update: acp.SessionUpdate): AcpSessionEvent | null {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const content = update.content;
        if (content?.type !== 'text') return null;
        return update.sessionUpdate === 'agent_message_chunk'
          ? { type: 'text_delta', delta: content.text }
          : { type: 'thinking_delta', delta: content.text };
      }
      case 'tool_call': {
        const toolName = readToolName(update._meta);
        if (this.mapAllToolCalls) {
          // AskVibe session (ADR-0004): every tool call — Vibe's own builtins
          // included — is surfaced for progress rendering; `name` is the raw
          // `_meta.tool_name` (e.g. "file_system.bash"), no bridge stripping.
          return {
            type: 'tool_call',
            toolCall: {
              toolCallId: update.toolCallId,
              name: typeof toolName === 'string' ? toolName : (update.title ?? ''),
              title: update.title,
              rawInput: update.rawInput,
              rawOutput: update.rawOutput,
              status: update.status,
            },
          };
        }
        // builtins and the search_tool_functions discovery pseudo-tool are
        // ignored for Pi mapping. The enabled read_file builtin may execute
        // inside Vibe (ADR-0011), but it stays off the Pi stream: Pi would
        // try to execute an unknown tool (ADR-0002, ADR-0003). The tool
        // activity marker still reaches the provider (heartbeat gate).
        if (!isBridgeToolName(toolName, this.mcpServerName)) return toolActivity(toolName);
        return {
          type: 'tool_call',
          toolCall: {
            toolCallId: update.toolCallId,
            name: bridgeToolRequestName(toolName, this.mcpServerName ?? ''),
            title: update.title,
            rawInput: update.rawInput,
            rawOutput: update.rawOutput,
            status: update.status,
          },
        };
      }
      case 'tool_call_update': {
        const info = this.toolCalls.get(update.toolCallId);
        if (!info) return null;
        if (!this.mapAllToolCalls && !isBridgeToolName(info.toolName, this.mcpServerName))
          return toolActivity(info.toolName);
        const name = this.mapAllToolCalls
          ? typeof info.toolName === 'string'
            ? info.toolName
            : info.title
          : bridgeToolRequestName(info.toolName as string, this.mcpServerName ?? '');
        return {
          type: 'tool_call_update',
          toolCall: {
            toolCallId: update.toolCallId,
            name,
            title: info.title,
            rawInput: update.rawInput !== undefined ? update.rawInput : info.rawInput,
            rawOutput: update.rawOutput !== undefined ? update.rawOutput : undefined,
            status: update.status !== undefined ? update.status : null,
          },
        };
      }
      case 'usage_update': {
        const mapped = mapUsageUpdate(update);
        if (mapped.hasCounters) this.feedBilled(mapped.usage);
        return {
          type: 'usage',
          usage: mapped.hasCounters
            ? this.stepUsage(mapped.usage, mapped.contextSize, mapped.reading)
            : this.repeatLastStep(),
          contextSize: mapped.contextSize,
          contextUsed: mapped.contextUsed,
        };
      }
      default:
        return null;
    }
  }
}

function definedOnly(info: ToolCallInfo): Partial<ToolCallInfo> {
  const result: Partial<ToolCallInfo> = {};
  if (info.title !== '') result.title = info.title;
  if (info.toolName !== undefined) result.toolName = info.toolName;
  if (info.rawInput !== undefined) result.rawInput = info.rawInput;
  if (info.kind !== undefined) result.kind = info.kind;
  if (info.locations !== undefined) result.locations = info.locations;
  return result;
}

// ----------------------------------------------------------- VibeAcpProcess

/** How many sizes of not yet registered sessions one process keeps (concurrent `session/new`). */
const MAX_EARLY_CONTEXT_SIZES = 32;

export interface VibeAcpProcessOptions {
  /**
   * Model alias for `VIBE_ACTIVE_MODEL`. Omit for a discovery-only process
   * (ADR-0005): Vibe runs on its own default model.
   */
  modelAlias?: string | undefined;
  /** The thinking level this process runs at, as a `VIBE_MODELS` entry (ADR-0024). */
  thinking?: ThinkingOverride | undefined;
  vibeAcpPath: string;
  cwd?: string | undefined;
  /**
   * The bridge MCP server of the owning Pi session: its name builds the
   * `VIBE_ENABLED_TOOLS` allowlist (ADR-0007). The server itself travels
   * only through each `session/new` mcpServers entry (ADR-0018). Omit for
   * a discovery-only process: no Pi tools are served.
   */
  mcpServer?: BridgeMcpServer | undefined;
  /**
   * ADR-0014 provider-mode read allowlist (resolved absolute prefixes from
   * src/config.ts): a non-bridge `kind === "read"` tool call whose
   * locations are all allowed (none denied) is granted once (ADR-0044).
   * Without it the ADR-0006 gate applies unchanged. Omit for AskVibe and
   * discovery-only processes.
   */
  providerReadAllowlist?: ProviderReadAllowlist | undefined;
  abortWatchdogMs: number;
  debug: boolean;
  logDir: string;
  spawnChild?: SpawnChildFn | undefined;
  /** Error sink (ADR-0013); defaults to the error log in `logDir`. */
  onAnomaly?: ErrorSink | undefined;
  /** Debug log file base, named per process by {@link debugLogFileName}. */
  logFileBase: string;
  /** Optional per-process sequence number of the debug log file (pool spawn counter). */
  logFileSequence?: number | undefined;
  /**
   * Abort hook: when the signal fires, the child is killed immediately (even
   * mid-`initialize`), which unblocks every pending ACP request through the
   * exit path. Used by model discovery so `dispose()`/timeout can kill a
   * wedged discovery child (no orphan, AGENTS.md §15).
   */
  signal?: AbortSignal | undefined;
  /**
   * Custom `session/request_permission` handler (AskVibe mode, ADR-0004:
   * bridged to Pi's UI / rejected headless / autoApprove opt-in — see
   * src/ask-vibe.ts). When omitted, the provider-mode ADR-0006 handler runs
   * (allow_once for bridge MCP tools, reject_once + anomaly otherwise).
   * May be async (UI dialogs); every request must still be answered — never
   * left pending (ADR-0006 cancel-hang on Vibe 3.1.4).
   */
  permissionHandler?:
    | ((
        params: acp.RequestPermissionRequest,
        proc: VibeAcpProcess
      ) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>)
    | undefined;
}

function describeExit(exit: { code: number | null; signal: string | null } | null): string {
  return `code ${exit?.code ?? 'null'}, signal ${exit?.signal ?? 'none'}`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Every spawned child that has not exited yet (AGENTS.md §15). The pool's
 * process-exit hook kills them all, including children whose process was
 * already marked dead (watchdog, child error) and are therefore no longer in
 * the pool.
 */
const liveChildren = new Set<VibeChildProcess>();

/** SIGKILLs every child still running. Called from the pool's process-exit hook. */
export function killLiveChildren(): void {
  for (const child of liveChildren) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** One spawned `vibe-acp` process and its ACP connection. */
export class VibeAcpProcess {
  readonly modelAlias: string | undefined;
  /**
   * Spawn-time bridge MCP server name, if any: the server FAMILY behind the
   * `VIBE_ENABLED_TOOLS` glob. Tool-call and permission mapping use each
   * session's own `<family>_<label>` name ({@link AcpSession.mcpServerName},
   * ADR-0019), never this one.
   */
  readonly mcpServerName: string | undefined;
  readonly child: VibeChildProcess;
  readonly abortWatchdogMs: number;
  alive = true;
  /** The agent version from the `initialize` result (`agentInfo.version`); undefined when absent. */
  agentVersion: string | undefined = undefined;

  /** Set by the pool; called when the child exits (crash or kill). */
  onExit: ((proc: VibeAcpProcess) => void) | null = null;

  private readonly conn: acp.ClientConnection;
  private readonly ctx: acp.ClientContext;
  private readonly sessions = new Map<string, AcpSession>();
  /** `usage_update.size` of session ids that are not registered yet (ADR-0035). */
  private readonly earlyContextSizes = new Map<string, number>();
  private readonly debugLog: AcpDebugLog | null;
  private readonly onAnomaly: ErrorSink;
  private readonly permissionHandler: VibeAcpProcessOptions['permissionHandler'];
  private readonly providerReadAllowlist: ProviderReadAllowlist | undefined;
  private exitInfo: { code: number | null; signal: string | null } | null = null;

  private constructor(
    options: VibeAcpProcessOptions,
    child: VibeChildProcess,
    conn: acp.ClientConnection,
    debugLog: AcpDebugLog | null
  ) {
    this.modelAlias = options.modelAlias;
    this.mcpServerName = options.mcpServer?.name;
    this.child = child;
    this.conn = conn;
    this.ctx = conn.agent;
    this.debugLog = debugLog;
    this.abortWatchdogMs = options.abortWatchdogMs;
    this.onAnomaly = resolveErrorSink(options.onAnomaly, options.logDir);
    this.permissionHandler = options.permissionHandler;
    this.providerReadAllowlist = options.providerReadAllowlist;
  }

  /** Spawns the child, wires the ACP client and performs the `initialize` handshake. */
  static async start(options: VibeAcpProcessOptions): Promise<VibeAcpProcess> {
    // Inherited env is sanitized first (AGENTS.md §15): every inherited
    // `VIBE_*` key except `VIBE_HOME` is dropped so nothing from the Pi
    // process (e.g. `VIBE_TOOLS={"x":{"permission":"always"}}` or
    // `VIBE_ENABLE_AUTO_APPROVE=true`) can auto-approve tools in the child;
    // the bridge's own provider env is layered on top (ADR-0006).
    const env = sanitizeInheritedEnv(process.env);
    Object.assign(
      env,
      buildProviderProcessEnv({
        modelAlias: options.modelAlias,
        mcpServer: options.mcpServer,
        thinking: options.thinking,
      })
    );
    // Real invariant (AGENTS.md §14): the bridge never SETS a
    // NEVER_SET_ENV_KEY on the child, in any casing. An inherited `VIBE_HOME`
    // (the user's own Vibe installation, where their auth lives) passes through
    // unchanged; a new or different value here means the bridge itself set it.
    for (const [key, value] of Object.entries(env)) {
      const upper = key.toUpperCase();
      if (NEVER_SET_ENV_KEYS.includes(upper) && value !== process.env[key]) {
        throw new Error(`internal error: the bridge must never set ${upper} (AGENTS.md §14)`);
      }
    }
    const spawnChild = options.spawnChild ?? defaultSpawnChild;
    const child = spawnChild(options.vibeAcpPath, [], env, options.cwd);
    liveChildren.add(child);
    child.once('exit', () => liveChildren.delete(child));
    // A spawn failure (missing `vibe-acp`, EACCES) arrives asynchronously as a
    // child 'error' event. An unhandled 'error' on an EventEmitter is thrown
    // out of the event loop and would take the Pi host down, so during startup
    // it rejects this promise; once running it marks the process dead like an
    // exit does (AGENTS.md §15: no orphan, no uncaught error).
    const procRef: { current: VibeAcpProcess | null } = { current: null };
    let started = false;
    const spawn = Promise.withResolvers<never>();
    const spawnFailed = spawn.promise;
    spawnFailed.catch(() => {
      // only ever observed through the startup race below
    });
    child.on('error', (error: Error): void => {
      if (!started) {
        spawn.reject(error);
        return;
      }
      procRef.current?.handleChildError(error);
    });
    // Abort hook: kill the child the moment the signal fires — even while
    // `initialize` is still in flight — so a wedged child can never outlive
    // its owner (discovery timeout / provider dispose, AGENTS.md §15). The
    // exit then fails every pending request through the connection-close path.
    if (options.signal) {
      const onAbort = (): void => {
        child.kill('SIGKILL');
      };
      if (options.signal.aborted) onAbort();
      else {
        options.signal.addEventListener('abort', onAbort, { once: true });
        // the hook only matters while this child lives: drop it at exit so a
        // long-lived signal does not keep one listener per process (AGENTS.md §15)
        child.once('exit', () => options.signal?.removeEventListener('abort', onAbort));
      }
    }
    try {
      const debugLog = options.debug
        ? new AcpDebugLog(
            options.logDir,
            debugLogFileName(options.logFileBase, process.pid, options.logFileSequence),
            new Set(options.mcpServer ? [options.mcpServer.token] : [])
          )
        : null;
      if (!child.stdin || !child.stdout) {
        throw new AcpClientError('protocol', `${options.vibeAcpPath} did not provide stdio pipes`);
      }
      const base = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      );
      const stream = debugLog ? teeStream(base, debugLog) : base;

      // Handlers only fire once the peer sends something, which happens after
      // the initialize request below — by then procRef.current is set.
      const app = acp
        .client({ name: ACP_CLIENT_NAME })
        .onRequest(acp.CLIENT_METHODS.session_request_permission, ({ params }) => {
          const proc = procRef.current;
          if (!proc) throw acp.RequestError.internalError('ACP client is not connected yet');
          return proc.handlePermissionRequest(params);
        })
        .onRequest('*', ({ method }) => {
          debugLog?.write('system', { unexpected_client_request: method });
          throw acp.RequestError.methodNotFound(method);
        })
        .onNotification(acp.CLIENT_METHODS.session_update, ({ params }) => {
          procRef.current?.routeSessionUpdate(params.sessionId, params.update);
        })
        .onNotification('*', () => {
          // Unknown extension notifications (e.g. _config/changed) are ignored (AGENTS.md §16).
        });
      const conn = app.connect(stream);
      const proc = new VibeAcpProcess(options, child, conn, debugLog);
      procRef.current = proc;
      child.on('exit', (code, signal) => {
        // a failed start is reported by its rejection, an abort is the bridge's own kill
        proc.handleChildExit(code, signal, started && !options.signal?.aborted);
      });
      if (child.stderr) {
        if (debugLog) {
          child.stderr.on('data', (chunk: Buffer) =>
            debugLog.write('system', { stderr: String(chunk) })
          );
        } else {
          child.stderr.resume();
        }
      }
      try {
        // Honest client identification (AGENTS.md §14); no fs/terminal/elicitation
        // capabilities, so Vibe never calls back into us beyond permissions.
        // Raced against a spawn failure: a child that never started cannot
        // answer `initialize`, and waiting for the connection to close would
        // hang startup (the 'error' handler above rejects instead).
        const init = await Promise.race([
          proc.request<acp.InitializeResponse>('initialize', {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientInfo: acpClientInfo(),
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          }),
          spawnFailed,
        ]);
        // standard ACP `agentInfo` (not a Vibe extension): shown by the doctor, ADR-0032
        const version: unknown = init?.agentInfo?.version;
        if (typeof version === 'string' && version.length > 0) proc.agentVersion = version;
        started = true;
      } catch (error) {
        await proc.terminate('initialize-failed').catch(() => {
          // the original error matters more
        });
        throw error;
      }
      return proc;
    } catch (error) {
      // No orphan window (AGENTS.md §15): any throw inside this try (debug-log
      // mkdir, stream setup, connect, initialize) must not leak a running
      // child. The listener and abort wiring between spawnChild and the try is
      // outside it.
      child.kill('SIGKILL');
      throw error;
    }
  }

  /** A prompt is running on one of this process's sessions. */
  get busy(): boolean {
    for (const session of this.sessions.values()) {
      if (session.hasActivePrompt) return true;
    }
    return false;
  }

  /** Display form of {@link modelAlias} for error messages ('default' when unset, ADR-0005). */
  get modelLabel(): string {
    return this.modelAlias ?? 'default';
  }

  async newSession(params: NewSessionParams): Promise<AcpSession> {
    // the per-session scope token travels in the request below and must never
    // appear in the debug log (ADR-0018, AGENTS.md §15)
    if (params.mcpServer) this.debugLog?.addSecret(params.mcpServer.token);
    const response = await this.request<acp.NewSessionResponse>('session/new', {
      cwd: params.cwd,
      mcpServers: params.mcpServer ? [buildAcpMcpServerEntry(params.mcpServer)] : [],
    });
    const session = new AcpSession(
      this,
      response,
      params,
      this.earlyContextSizes.get(response.sessionId)
    );
    this.earlyContextSizes.delete(response.sessionId);
    this.sessions.set(response.sessionId, session);
    return session;
  }

  /**
   * Hands a `session/update` to its session. vibe-acp sends the first
   * `usage_update` before the `session/new` response, so the size of a session
   * that is not registered yet is kept for {@link newSession} (ADR-0035).
   */
  private routeSessionUpdate(sessionId: string, update: acp.SessionUpdate): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.handleUpdate(update);
      return;
    }
    const size = reportedSize(update);
    if (size === undefined) return;
    this.earlyContextSizes.set(sessionId, size);
    // ids that never get registered (closed or unknown sessions) must not pile up
    if (this.earlyContextSizes.size > MAX_EARLY_CONTEXT_SIZES) {
      const oldest = this.earlyContextSizes.keys().next().value;
      if (oldest !== undefined) this.earlyContextSizes.delete(oldest);
    }
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** The session with this id, if any (permission handlers use it for tool-call context). */
  getSession(sessionId: string): AcpSession | undefined {
    return this.sessions.get(sessionId);
  }

  async request<Response>(method: string, params?: unknown): Promise<Response> {
    try {
      return await this.ctx.request<Response, unknown>(method, params);
    } catch (error) {
      throw this.classifyError(error);
    }
  }

  async notify(method: string, params?: unknown): Promise<void> {
    try {
      await this.ctx.notify(method, params);
    } catch (error) {
      throw this.classifyError(error);
    }
  }

  /** Classifies an ACP error; dead child ⇒ `crashed` (respawn on next use). */
  classifyError(error: unknown): AcpClientError {
    if (!this.alive) {
      return new AcpClientError(
        'crashed',
        `vibe-acp (model ${this.modelLabel}) exited ${describeExit(this.exitInfo)} — the process is respawned ` +
          `on next use and affected sessions are dirty for rebuild (ADR-0003)`,
        { cause: error }
      );
    }
    return classifyAcpError(error);
  }

  /** One content-free warning: a model call reported more tokens than the context window (ADR-0013). */
  reportUsageImplausible(): void {
    this.onAnomaly({
      severity: 'warning',
      category: 'usage-implausible',
      message:
        'a model call reported more tokens than the context window — usage counters may have changed meaning',
    });
  }

  /**
   * One content-free warning per compaction of a provider session (ADR-0013,
   * ADR-0035); `braked`: the reading stays as measured (ADR-0036).
   */
  reportVibeCompaction(braked: boolean): void {
    this.onAnomaly({
      severity: 'warning',
      category: 'vibe-compaction',
      message: braked
        ? 'Vibe compacted the replaced session and, in its first prompt, the new one — Pi is not asked to compact; histories can differ until a later raised compaction or the next rebuild'
        : 'Vibe compacted its history — the context reading is reported as full so that Pi compacts',
    });
  }

  /**
   * `session/request_permission` dispatch: a custom {@link permissionHandler}
   * (AskVibe mode, ADR-0004) wins; otherwise the provider-mode ADR-0006 bridge
   * below runs. Every request is answered — never left pending (a pending
   * request makes `session/cancel` hang on Vibe 3.1.4).
   */
  private handlePermissionRequest(
    params: acp.RequestPermissionRequest
  ): acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse> {
    if (this.permissionHandler) return this.permissionHandler(params, this);
    return this.providerPermissionRequest(params);
  }

  /**
   * ADR-0006 permission bridge: resolve the `toolCallId` to the preceding
   * `tool_call`; `allow_once` for the bridge's own MCP tools and for
   * ADR-0014 read-kind tool calls of the `read_file` builtin (ADR-0016) whose
   * reported locations are all under an allowed prefix (none denied),
   * otherwise `reject_once` + anomaly log.
   * Never `allow_always` / `allow_always_permanent`.
   *
   * ADR-0044: options are matched by exact optionId, never by kind; without
   * the wanted id the answer is `cancelled`. Only an allowlisted read may take
   * `allow_once_outside_workspace` when `allow_once` is not offered.
   *
   * ADR-0047: an otherwise allowed request whose options omit the wanted exact
   * optionId keeps the `cancelled` outcome but leaves exactly one sanitised
   * error `permission-anomaly` record with constant text; a rejected request
   * keeps its single rejection anomaly and is not logged twice.
   *
   * ADR-0044: locations carried by the request must pass the allowlist too, and
   * the outside option needs them. Every reported location is built from the
   * raw model argument (`~` unexpanded, whitespace kept, joined to the cwd) —
   * on local sessions the request locations are too, because the local runtime
   * never populates resolved_path — so they can all differ from the file Vibe
   * actually opens. The raw argument itself is therefore checked as well
   * (amended 2027-01-01): every rawInput that carries the call must show a
   * filePath Python opens exactly as spelled, and none at all fails closed.
   * Every present filePath is itself the path Vibe opens: an ABSOLUTE one
   * must pass the same allowlist check as the reported locations, with or
   * without request locations; a RELATIVE one is resolved with
   * `posix.resolve(session cwd, filePath)` and checked the same way when the
   * request carries no locations (amended 2027-01-01, Sourcery 5117155379).
   * Carrier equality (amended 2027-01-01): when both the recorded tool_call
   * rawInput and the request rawInput carry a filePath string, the two strings
   * must be exactly identical — every reported location derives from one of
   * the two raw arguments, so the location allowlist cannot catch a divergent
   * pair; only comparing the raw arguments does.
   *
   * A Vibe SUBAGENT tool call (Vibe's agent builtin, outside the env
   * gate - ADR-0011 Consequences, issue #91) arrives with the tool call
   * ONLY inside the request: no preceding `tool_call` update exists to map
   * the id. The fallback then maps the request's own `toolCall` - same
   * checks, same trust level: both paths decide on the Vibe-reported
   * `_meta.tool_name`, never on the display `title`.
   */
  private providerPermissionRequest(
    params: acp.RequestPermissionRequest
  ): acp.RequestPermissionResponse {
    const session = this.sessions.get(params.sessionId);
    const recorded = session?.toolCallInfo(params.toolCall.toolCallId);
    // issue #91: a subagent call has no recorded tool_call update - decide
    // on the request's own tool call instead
    const info = recorded ?? permissionRequestToolCallInfo(params);
    // the session's own server name (ADR-0019): a pi__ tool of another
    // session's server on the same process is not this session's bridge tool
    const bridge = isBridgeToolName(info.toolName, session?.mcpServerName);
    // ADR-0014: an allowed read is debug-log-only — no anomaly, no error record.
    const requested = params.toolCall.locations ?? [];
    // ADR-0044 (amended 2027-01-01): every rawInput that carries the call — the
    // recorded tool_call and the request itself — must show a filePath Python
    // opens exactly as spelled; when neither carries one the read fails closed.
    // Request-carried locations do not close this gap on local sessions (the
    // local runtime never populates resolved_path, so they are built from the
    // same raw argument), which is why the raw argument itself is checked.
    const rawInputs =
      recorded === undefined
        ? [params.toolCall.rawInput]
        : [recorded.rawInput, params.toolCall.rawInput];
    const presentRawInputs = rawInputs.filter((rawInput) => rawInput !== undefined);
    const rawInputStable =
      presentRawInputs.length > 0 && presentRawInputs.every(isStableProviderReadRawInput);
    // ADR-0044 (carrier equality, amended 2027-01-01): when BOTH the recorded
    // tool_call rawInput and the request rawInput are present and both carry a
    // filePath string, the two strings must be exactly identical — every
    // reported location derives from one of the two raw arguments, so the
    // location allowlist cannot catch a divergent pair. With only one rawInput
    // present, that one decides; a present rawInput without a filePath string
    // is rejected by the stability check above.
    const recordedFilePath =
      recorded === undefined ? undefined : providerReadRawInputFilePath(recorded.rawInput);
    const requestFilePath = providerReadRawInputFilePath(params.toolCall.rawInput);
    const carriersAgree =
      recordedFilePath === undefined ||
      requestFilePath === undefined ||
      recordedFilePath === requestFilePath;
    // ADR-0044 (amended 2027-01-01, Sourcery 5117155379): a present rawInput
    // filePath is itself the path Vibe opens. An ABSOLUTE filePath must pass
    // the same allowlist check as the reported locations, with or without
    // request locations. A RELATIVE filePath is opened relative to the session
    // cwd: when the request carries no locations nothing reported covers it,
    // so it is resolved with posix.resolve(session cwd, filePath) and must
    // pass the same check — without a session cwd it fails closed. With
    // request locations present the location checks cover it and it is not
    // matched against them (residual of the location-trust model). Lexical
    // like the location check (no symlink resolution): a mismatch can only
    // over-reject, never auto-allow.
    const carriersAllowlisted = presentRawInputs
      .map(providerReadRawInputFilePath)
      .filter((filePath): filePath is string => filePath !== undefined)
      .every((filePath) => {
        if (posix.isAbsolute(filePath)) {
          return isAllowedProviderRead(
            { ...info, locations: [{ path: filePath }] },
            this.providerReadAllowlist
          );
        }
        if (requested.length > 0) return true;
        if (session === undefined) return false;
        return isAllowedProviderRead(
          { ...info, locations: [{ path: posix.resolve(session.cwd, filePath) }] },
          this.providerReadAllowlist
        );
      });
    const readAllowed =
      !bridge &&
      rawInputStable &&
      carriersAgree &&
      carriersAllowlisted &&
      isAllowedProviderRead(info, this.providerReadAllowlist) &&
      (requested.length === 0 ||
        isAllowedProviderRead({ ...info, locations: requested }, this.providerReadAllowlist));
    const allowed = bridge || readAllowed;
    const wantedId = allowed ? PERMISSION_OPTION_ALLOW_ONCE : PERMISSION_OPTION_REJECT_ONCE;
    const offered = (optionId: string): acp.PermissionOption | undefined =>
      params.options.find((o) => o.optionId === optionId);
    const option =
      offered(wantedId) ??
      (readAllowed && requested.length > 0
        ? offered(PERMISSION_OPTION_ALLOW_ONCE_OUTSIDE_WORKSPACE)
        : undefined);
    if (!allowed) {
      // constant text (ADR-0013): neither the Vibe-supplied title nor ids/tool names
      this.onAnomaly({
        severity: 'error',
        category: 'permission-anomaly',
        message: 'rejected session/request_permission for a non-Pi tool call — ADR-0006 anomaly',
      });
    }
    this.debugLog?.write('system', {
      permission_decision: {
        toolCallId: params.toolCall.toolCallId,
        bridge,
        readAllowed,
        rawInputStable,
        carriersAgree,
        carriersAllowlisted,
        fromRequest: recorded === undefined,
        optionId: option?.optionId ?? null,
      },
    });
    if (!option) {
      // ADR-0047: an otherwise allowed request whose options omit the wanted
      // exact optionId is no longer silent — exactly one sanitised error
      // anomaly with constant text (ADR-0013: no tool names, request ids,
      // option ids, paths, arguments, results or payloads). A rejected request
      // already left its single rejection anomaly above and is not logged again.
      if (allowed) {
        this.onAnomaly({
          severity: 'error',
          category: 'permission-anomaly',
          message:
            'cancelled session/request_permission because the wanted exact optionId was not offered — ADR-0047 anomaly',
        });
      }
      // still an answer — never leave the request pending
      return { outcome: { outcome: 'cancelled' } };
    }
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }

  /**
   * `report`: an exit of a process still marked alive was not caused by the
   * bridge (every stop of its own marks it dead first) and leaves an error
   * record, whether or not the prompt already failed with the closed pipe.
   */
  private handleChildExit(code: number | null, signal: string | null, report: boolean): void {
    // Record the real exit even when markDead() already ran (terminate() marks
    // the process unavailable before the child exits, killNow() marks it at
    // watchdog time): classifyError() must report the actual code/signal, not
    // the placeholder stored at that first call.
    this.exitInfo = { code, signal };
    if (this.alive && report) {
      this.onAnomaly({
        severity: 'error',
        category: 'vibe-child-error',
        message: `vibe-acp exited unexpectedly (${describeExit(this.exitInfo)})`,
      });
    }
    this.markDead(code, signal, 'exit');
  }

  /**
   * A child `error` event after startup (broken pipe while writing to a child
   * that vanished, EPIPE on kill): mark the process dead the same way an exit
   * does, so pending requests fail through the connection-close path instead
   * of the error escaping the event loop (AGENTS.md §15).
   */
  handleChildError(error: Error): void {
    // only the error code: the message can carry a path, and records stay content-free (ADR-0013)
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    this.onAnomaly({
      severity: 'error',
      category: 'vibe-child-error',
      message: `vibe-acp child process error (${code}) — marking the process dead (AGENTS.md §15)`,
    });
    this.markDead(null, null, 'child-error');
    // an EPIPE does not stop the child: kill it, or it outlives the dropped pool entry (AGENTS.md §15)
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
  }

  private markDead(code: number | null, signal: string | null, reason: string): void {
    if (!this.alive) return;
    this.alive = false;
    this.exitInfo ??= { code, signal };
    this.debugLog?.write('system', { event: 'child_exit', code, signal, reason });
    // Deliberately no conn.close() here: the child's stdout EOF closes the
    // connection from the peer side, which still dispatches notifications
    // already received and rejects pending requests. Closing locally would
    // drop a buffered update that arrived just before the crash.
    for (const session of this.sessions.values()) session.markDirty();
    this.onExit?.(this);
  }

  /** Watchdog kill after a hung `session/cancel`. */
  killNow(): void {
    this.markDead(null, 'watchdog', 'abort-watchdog');
    this.child.kill('SIGTERM');
    const escalate = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null)
        this.child.kill('SIGKILL');
    }, 1000);
    escalate.unref();
  }

  /** Synchronous kill for the process-exit hook (no orphans, AGENTS.md §15). */
  killSync(): void {
    try {
      this.child.kill('SIGKILL');
    } catch {
      // already dead
    }
  }

  /** Graceful shutdown: close the connection, SIGTERM, escalate to SIGKILL. */
  async terminate(reason: string): Promise<void> {
    this.markDead(this.child.exitCode, this.child.signalCode, reason);
    this.child.kill('SIGTERM');
    const exited = new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) resolve();
      else this.child.once('exit', () => resolve());
    });
    await Promise.race([exited, sleep(1000)]);
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
    this.debugLog?.close();
  }
}

// ------------------------------------------------------------ VibeProcessPool

export interface VibeProcessPoolOptions {
  vibeAcpPath: string;
  processIdleTimeoutMs: number;
  abortWatchdogMs: number;
  debug: boolean;
  /**
   * The bridge MCP server of the owning Pi session: its name builds the
   * `VIBE_ENABLED_TOOLS` allowlist (ADR-0007); the server itself travels
   * only through each `session/new` mcpServers entry (ADR-0018). Omit for
   * an AskVibe pool (ADR-0004): the children then serve no Pi tools
   * (`session/new` gets `mcpServers: []`, no `VIBE_ENABLED_TOOLS`) so Vibe's
   * own builtin tools stay enabled.
   */
  mcpServer?: BridgeMcpServer | undefined;
  cwd?: string | undefined;
  /** Debug log dir; defaults to `~/.pi/agent/logs/mistral-bridge/`. */
  logDir?: string;
  /** Test injection: child spawn. Defaults to `node:child_process.spawn`. */
  spawnChild?: SpawnChildFn | undefined;
  /** Error sink (ADR-0013); defaults to the error log in `logDir`. */
  onAnomaly?: ErrorSink | undefined;
  /** Passed to every spawned process; AskVibe pools install the ADR-0004 handler here. */
  permissionHandler?: VibeAcpProcessOptions['permissionHandler'];
  /** ADR-0014 read allowlist for provider-mode pools; omit for AskVibe pools. */
  providerReadAllowlist?: ProviderReadAllowlist | undefined;
}

interface PoolEntry {
  /** The pool key (see {@link poolKey}). */
  alias: string;
  /** The model alias, or {@link DEFAULT_MODEL_POOL_KEY}: one child per base (ADR-0024). */
  base: string;
  process: VibeAcpProcess;
  idleTimer: NodeJS.Timeout;
}

/**
 * Pool key for `get(undefined)` — the process runs on Vibe's own default
 * model (no `VIBE_ACTIVE_MODEL`), used by the AskVibe pool (ADR-0004/0007).
 */
export const DEFAULT_MODEL_POOL_KEY = 'default';

function sanitizeFileBase(alias: string): string {
  return alias.replace(/[^A-Za-z0-9._-]+/g, '_');
}

/**
 * Pool of `vibe-acp` processes keyed by model alias (ADR-0007): lazily
 * spawned on first use, reused across ACP sessions, reaped after
 * `processIdleTimeoutMs` idle, killed on dispose. A crashed entry is dropped
 * so the next `get` respawns.
 */
/**
 * The pool key of one child: the alias alone, or a JSON pair when a thinking
 * level is fixed for the process (ADR-0024). The pair cannot collide with an
 * alias that happens to contain the level's text.
 */
export function poolKey(base: string, thinking: ThinkingOverride | undefined): string {
  return thinking ? JSON.stringify([base, thinking.level]) : base;
}

export class VibeProcessPool {
  private readonly entries = new Map<string, PoolEntry>();
  /** In-flight spawns by alias: concurrent `get`s share one spawn (no racing `entries.set`). */
  private readonly pending = new Map<string, Promise<VibeAcpProcess>>();
  /** Abort controllers of the in-flight spawns, so `dispose()` can kill them. */
  private readonly pendingAborts = new Set<AbortController>();
  private readonly exitHook: () => void;
  private disposed = false;
  private spawnCounter = 0;

  constructor(private readonly options: VibeProcessPoolOptions) {
    // No orphans (AGENTS.md §15): SIGKILL every child when the Pi process exits.
    this.exitHook = (): void => {
      for (const entry of this.entries.values()) entry.process.killSync();
      killLiveChildren();
    };
    process.on('exit', this.exitHook);
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Returns the pooled process for `modelAlias`. `undefined` selects the
   * {@link DEFAULT_MODEL_POOL_KEY} entry — a process on Vibe's own default
   * model (no `VIBE_ACTIVE_MODEL`), used by the AskVibe pool (ADR-0004/0007).
   */
  async get(modelAlias: string | undefined, thinking?: ThinkingOverride): Promise<VibeAcpProcess> {
    // the thinking level is fixed per process (ADR-0024), so it is part of the key
    const base = modelAlias ?? DEFAULT_MODEL_POOL_KEY;
    const key = poolKey(base, thinking);
    if (this.disposed) throw new AcpClientError('protocol', 'VibeProcessPool is disposed');
    // one child per model alias: a different thinking level replaces the child (ADR-0024)
    for (const [otherKey, other] of this.entries) {
      if (otherKey !== key && other.base === base) this.retire(otherKey);
    }
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.process.alive) {
        this.touch(existing);
        return existing.process;
      }
      this.drop(key); // crashed: respawn on next use
    }
    // Concurrent gets of the same key share one in-flight spawn, so a
    // racing second `entries.set` can never orphan the first child.
    const proc = await (
      this.pending.get(key) ?? this.startPending(key, modelAlias, thinking)
    ).catch((error: unknown) => {
      // dispose() aborts in-flight starts: report the pool state, not only the
      // child's death (the cause is kept for debugging).
      if (this.disposed) {
        throw new AcpClientError('protocol', 'VibeProcessPool is disposed', { cause: error });
      }
      throw error;
    });
    if (this.disposed) {
      // dispose() ran while the start was in flight: never register into a
      // disposed pool — terminate the fresh child and fail (AGENTS.md §15).
      await proc.terminate('pool-disposed-during-start').catch(() => {
        // already dead
      });
      throw new AcpClientError('protocol', 'VibeProcessPool is disposed');
    }
    if (this.entries.get(key)?.process === proc) return proc; // a concurrent get already registered it
    const entry: PoolEntry = {
      alias: key,
      base: modelAlias ?? DEFAULT_MODEL_POOL_KEY,
      process: proc,
      idleTimer: setTimeout(() => this.reap(key), this.options.processIdleTimeoutMs),
    };
    proc.onExit = (p): void => {
      if (this.entries.get(key)?.process === p) this.drop(key);
    };
    this.entries.set(key, entry);
    return proc;
  }

  /** Starts one spawn for `key` and records it in {@link pending} until it settles. */
  private startPending(
    key: string,
    modelAlias: string | undefined,
    thinking: ThinkingOverride | undefined
  ): Promise<VibeAcpProcess> {
    // One controller per pending start: dispose() aborts them all, and the
    // start() abort hook SIGKILLs a child still stuck in `initialize` — a
    // pending start is not in `entries` yet, so terminate() alone would leave
    // that child running (AGENTS.md §15).
    const controller = new AbortController();
    this.pendingAborts.add(controller);
    const p = VibeAcpProcess.start({
      modelAlias,
      thinking,
      vibeAcpPath: this.options.vibeAcpPath,
      cwd: this.options.cwd,
      mcpServer: this.options.mcpServer,
      abortWatchdogMs: this.options.abortWatchdogMs,
      debug: this.options.debug,
      logDir: this.options.logDir ?? defaultDebugLogDir(),
      spawnChild: this.options.spawnChild,
      onAnomaly: this.options.onAnomaly,
      permissionHandler: this.options.permissionHandler,
      providerReadAllowlist: this.options.providerReadAllowlist,
      logFileBase: `vibe-acp-${sanitizeFileBase(key)}`,
      logFileSequence: ++this.spawnCounter,
      signal: controller.signal,
    });
    this.pending.set(key, p);
    const cleanup = (): void => {
      this.pendingAborts.delete(controller);
      if (this.pending.get(key) === p) this.pending.delete(key);
    };
    p.then(cleanup, cleanup);
    return p;
  }

  private touch(entry: PoolEntry): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.reap(entry.alias), this.options.processIdleTimeoutMs);
  }

  private reap(alias: string): void {
    const entry = this.entries.get(alias);
    if (!entry) return;
    if (entry.process.busy) {
      this.touch(entry); // a long turn is still running; retry later
      return;
    }
    this.drop(alias);
    void entry.process.terminate('idle-reaper').catch(() => {
      // already dead
    });
  }

  /** Stops and drops a pooled child that a newer thinking level of the same alias replaces. */
  private retire(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.drop(key);
    void entry.process.terminate('thinking level replaced').catch(() => {
      // already dead
    });
  }

  private drop(alias: string): void {
    const entry = this.entries.get(alias);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    this.entries.delete(alias);
  }

  /** Kills every child and stops the reapers; the pool is unusable afterwards. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    process.removeListener('exit', this.exitHook);
    // In-flight starts have no entry yet, so terminate() below cannot see
    // them: abort them (the start hook SIGKILLs the child) and wait for them
    // to settle before returning, so no child outlives the pool (AGENTS.md
    // §15). A concurrent get() then takes the disposed branch and terminates
    // whatever it got.
    for (const controller of this.pendingAborts) controller.abort();
    await Promise.allSettled([...this.pending.values()]);
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) clearTimeout(entry.idleTimer);
    await Promise.all(
      entries.map((entry) =>
        entry.process.terminate('pool-dispose').catch(() => {
          // already dead
        })
      )
    );
  }
}
