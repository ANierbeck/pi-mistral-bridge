/**
 * AskVibe agent mode (ADR-0004, implementation plan T6): a Pi tool
 * {@link ASK_VIBE_TOOL_NAME} (`ask_vibe`) that delegates a task to Vibe as a
 * full agent with its own tools.
 *
 * Pi's public extension API has no agent-mode registration (`registerAgent`
 * does not exist in `@earendil-works/pi-coding-agent` — checked
 * dist/core/extensions/types.d.ts), so AskVibe is exposed as a custom tool
 * via `pi.registerTool`, exactly ADR-0004's "Option 2: Pi tool AskVibe".
 *
 * Per call (each call is serialized — one sub-agent at a time keeps the
 * permission UI unambiguous):
 *
 * - the AskVibe {@link VibeProcessPool} (its OWN pool, ADR-0007 mechanism,
 *   keyed by model alias with `undefined` = Vibe's default model) provides
 *   the `vibe-acp` process. It is NOT the provider's pool: the provider's
 *   children are spawned with the `VIBE_ENABLED_TOOLS` gate and per-session
 *   bridge scopes (ADR-0006, ADR-0018), which would deny Vibe's builtin
 *   tools — AskVibe sessions get
 *   `session/new` with `mcpServers: []` and no tool gate, so Vibe's own
 *   tools run (ADR-0004: "without the Pi MCP server"). The process-level
 *   auto-approve bypass stays OFF (`VIBE_ENABLE_AUTO_APPROVE=false`,
 *   AGENTS.md §15): the bridge never sets it to true. Vibe's MODE-level
 *   policies (ask / plan / accept-edits) are Vibe-internal and sanctioned by
 *   ADR-0004; the bridge still answers every `session/request_permission`
 *   itself (below).
 * - a DEDICATED ephemeral ACP session per call (provider-mode histories never
 *   mix in, ADR-0003 delta logic is untouched — AskVibe uses no session map),
 *   created with `mapAllToolCalls` so Vibe's builtin tool calls stream
 *   through the tool's `onUpdate` as progress.
 * - `session/set_mode` selects the requested mode (`ask`/`plan`/`edit` →
 *   `ask`/`plan`/`accept-edits`, `vibeModeIdFor` in src/vibe-protocol.ts);
 *   default `config.askVibe.defaultMode`. The requested id is first
 *   validated against the session's advertised `modes` (plan was removed in
 *   vibe-acp 3.0.0 and an unknown id is a silent no-op on 3.1.4): an
 *   unavailable mode falls back to the closest safe one (`plan`→`ask`,
 *   `edit`→`accept-edits`→`ask`), and the EFFECTIVE mode is recorded in
 *   `details.vibeModeId` + `details.modeNote` — never a mode that was not
 *   actually set (resolveEffectiveVibeModeId, src/vibe-protocol.ts).
 * - the prompt is the `question` verbatim — deliberately NO Pi transcript
 *   context: the enclosing Pi session may run on another provider, and
 *   shipping its transcript to Mistral via Vibe would leak content the user
 *   never opted into. The calling Pi agent includes whatever context it
 *   deems shareable in `question`.
 * - the answer streams back as the tool result text, capped at
 *   {@link ANSWER_TRUNCATE_AT} with a truncation marker, plus the list of
 *   files Vibe touched (file paths read from tool-call inputs, ADR-0004).
 * - the session is closed after the answer completes (ephemeral); the
 *   process is reused via the pool and reaped by its idle timer (ADR-0007).
 * - abort (`signal`) → `session/cancel` (watchdog inside acp-client) →
 *   error result carrying the partial answer streamed so far (same format and
 *   cap as a complete one) and the touched files, session still closed. This
 *   holds for every way a user abort ends: `cancelled`, the watchdog, or Vibe
 *   exiting or failing the prompt (`details.error` keeps that classification).
 * - errors map exactly like provider mode: quota →
 *   `Mistral Vibe quota exceeded…` prefix, auth → `vibe-acp --setup` hint
 *   (src/acp-client.ts `classifyAcpError`).
 *
 * Permissions (ADR-0004): with a UI, `session/request_permission` is shown
 * via `ctx.ui.select` with Vibe's option labels (persisting options get the
 * suffix ` (this Pi session)`, ADR-0028; labels that would read the same are
 * numbered ` (2)`, ` (3)`, …) plus title and a command/diff preview; without
 * a UI (print mode, subagents) it is rejected, unless the explicit opt-in
 * `askVibe.autoApprove: true` (never the default) answers `allow_once`; a
 * request that offers no `allow_once` is rejected too. Dismissing the dialog
 * answers `cancelled`; a dialog
 * dismissed by the call's abort answers `reject_once` — the call's
 * `AbortSignal` is passed through to `ctx.ui.select` (Pi 1.6.0
 * `ExtensionUIDialogOptions`), so a pending dialog can never outlive the
 * call. The bridge
 * NEVER answers `allow_always` / `allow_always_permanent` (those persist
 * grants into Vibe's config — pinned in src/vibe-protocol.ts): a user's pick of
 * one is answered `allow_once` and remembered by the bridge for the Pi session
 * (ADR-0028). Every request is
 * answered immediately — never left pending (the `session/cancel` hang on
 * Vibe 3.1.4, ADR-0006).
 */
import * as acp from '@agentclientprotocol/sdk';
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent';
import { StringEnum } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import {
  AcpClientError,
  classifyAcpError,
  defaultDebugLogDir,
  VibeProcessPool,
  type AcpSession,
  type SpawnChildFn,
  type VibeAcpProcess,
} from './acp-client.ts';
import { ASK_VIBE_MODES, isAskVibeMode, type AskVibeMode, type BridgeConfig } from './config.ts';
import { resolveErrorSink, type ErrorSink } from './error-log.ts';
import {
  modeStateFromConfigOptions,
  PERMISSION_OPTION_ALLOW_ONCE,
  PERMISSION_OPTION_REJECT_ONCE,
  resolveEffectiveVibeModeId,
  vibeModeIdFor,
} from './vibe-protocol.ts';

/** The Pi tool name (Pi tool names are unprefixed; the `pi__` prefix is only for tools served TO Vibe via the MCP bridge). */
export const ASK_VIBE_TOOL_NAME = 'ask_vibe';

/** Tool-result text cap for the answer; longer answers are cut with a marker. */
export const ANSWER_TRUNCATE_AT = 20_000;

/** Parameters of the `ask_vibe` tool. */
export interface AskVibeParams {
  question: string;
  mode?: AskVibeMode | undefined;
}

/** `details` of the `ask_vibe` tool result (UI rendering + logs). */
export interface AskVibeDetails {
  mode: AskVibeMode;
  /**
   * The Vibe policy id actually in effect — set via `session/set_mode` when
   * the session advertises it, otherwise the session's process default.
   * Never a mode that was not actually set (see {@link modeNote}).
   */
  vibeModeId: string;
  /**
   * Set when the requested mode was not set verbatim (unavailable on this
   * Vibe version → safe fallback, or no modes advertised → process default).
   */
  modeNote?: string | undefined;
  sessionId?: string | undefined;
  stopReason?: string | undefined;
  filesTouched: string[];
  lastTool?: string | undefined;
  answerLength: number;
  truncated: boolean;
  error?: string | undefined;
}

/** Dialog options passed through to `ctx.ui.select` (Pi ExtensionUIDialogOptions; exactOptionalPropertyTypes-safe). */
export interface AskVibeSelectOptions {
  signal?: AbortSignal;
  timeout?: number;
}

/** Per-call hooks the tool `execute` hands to the manager. */
export interface AskVibeRunHooks {
  signal?: AbortSignal | undefined;
  onUpdate?: ((partial: AgentToolResult<AskVibeDetails>) => void) | undefined;
  hasUI: boolean;
  select?:
    | ((
        title: string,
        options: string[],
        opts?: AskVibeSelectOptions
      ) => Promise<string | undefined>)
    | undefined;
}

export interface AskVibeManagerOptions {
  config: BridgeConfig;
  /** The Pi session cwd, passed to `session/new`. */
  cwd: string;
  spawnChild?: SpawnChildFn | undefined;
  /** Error sink (ADR-0013); defaults to the error log in `logDir`. */
  onAnomaly?: ErrorSink | undefined;
  logDir?: string | undefined;
}

export interface RegisterAskVibeDeps {
  cwd?: string | undefined;
  spawnChild?: SpawnChildFn | undefined;
  onAnomaly?: ErrorSink | undefined;
  logDir?: string | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The file path of a tool call input. Vibe serializes effect inputs by alias
 * (ProtocolModel `to_camel` with `serialize_by_alias=True`, dumped by_alias),
 * so the wire key is `filePath`; `file_path` is kept as a fallback.
 * Verified against vibe-acp 3.2.3 and 3.2.10 source; see
 * docs/research/2027-01-01-askvibe-rawinput-wire-keys.md.
 */
function extractFilePath(rawInput: Record<string, unknown>): string | undefined {
  for (const key of ['filePath', 'file_path']) {
    const value = rawInput[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

// Control characters (C0, C1, DEL), format characters (bidi overrides and
// isolates, zero width, tag characters) and the line / paragraph separators.
const DISPLAY_UNSAFE_CHAR_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/**
 * Display sanitiser for user-visible text that carries Vibe-controlled input
 * (permission dialog title, option labels and preview, files-touched list,
 * error texts, `details.lastTool` / `vibeModeId` / `modeNote` — Sourcery
 * 5118952843): Vibe must not inject raw control characters into the UI, nor
 * invisible format characters that reorder or hide what the user reads. The
 * streamed answer is markdown content and is deliberately not passed through.
 * Newline, tab and carriage return become the visible escapes \n, \t, \r, so a
 * multi-line value shows as one line; every other matched character becomes
 * \uXXXX, or \u{XXXXX} above U+FFFF. Used ONLY for display — rawInput,
 * details.filesTouched and the dedup in collectFilePath keep the raw value,
 * so no allow/deny or collection decision ever sees a sanitised string.
 */
function sanitizeDisplayText(value: string): string {
  return value.replace(DISPLAY_UNSAFE_CHAR_RE, (char) => {
    if (char === '\n') return '\\n';
    if (char === '\t') return '\\t';
    if (char === '\r') return '\\r';
    const code = char.codePointAt(0) ?? 0;
    const hex = code.toString(16).padStart(4, '0');
    return code > 0xffff ? `\\u{${hex}}` : `\\u${hex}`;
  });
}

/** Short preview of a tool call's input for the permission dialog (command / paths / raw JSON, capped). */
function permissionPreview(rawInput: unknown): string {
  if (!isPlainObject(rawInput)) return '';
  const parts: string[] = [];
  for (const key of ['command', 'path', 'pattern']) {
    const value = rawInput[key];
    if (typeof value === 'string' && value.length > 0) {
      parts.push(`${key}: ${sanitizeDisplayText(value)}`);
    }
  }
  // File path: Vibe sends the camelCase alias `filePath` on the wire (verified
  // against vibe-acp 3.2.3 and 3.2.10, see
  // docs/research/2027-01-01-askvibe-rawinput-wire-keys.md); `file_path` is a
  // defensive fallback. Label the preview with the key actually read; when both
  // are present, show only `filePath`.
  const wireValue = rawInput['filePath'];
  const fallbackValue = rawInput['file_path'];
  if (typeof wireValue === 'string' && wireValue.length > 0) {
    parts.push(`filePath: ${sanitizeDisplayText(wireValue)}`);
  } else if (typeof fallbackValue === 'string' && fallbackValue.length > 0) {
    parts.push(`file_path: ${sanitizeDisplayText(fallbackValue)}`);
  }
  if (parts.length === 0) {
    const json = JSON.stringify(rawInput);
    if (json) {
      // JSON.stringify escapes C0 controls already, but not DEL, C1, format
      // characters or U+2028/U+2029 — sanitise the fallback too.
      const safe = sanitizeDisplayText(json);
      parts.push(safe.length > 400 ? `${safe.slice(0, 400)}…` : safe);
    }
  }
  return parts.length > 0 ? `\n${parts.join('\n')}` : '';
}

/** Collects the file path of a tool call input (ADR-0004 changed-files list). */
function collectFilePath(rawInput: unknown, files: string[]): void {
  if (!isPlainObject(rawInput)) return;
  const filePath = extractFilePath(rawInput);
  if (filePath !== undefined && !files.includes(filePath)) {
    files.push(filePath);
  }
}

/** Formats an answer: truncation marker beyond the cap + touched-files list. */
function formatAnswer(
  answer: string,
  files: readonly string[],
  completeness: 'full' | 'partial'
): { text: string; truncated: boolean } {
  const truncated = answer.length > ANSWER_TRUNCATE_AT;
  let text = truncated
    ? `${answer.slice(0, ANSWER_TRUNCATE_AT)}\n… [ask_vibe: answer truncated at ${ANSWER_TRUNCATE_AT} chars — ${completeness} answer was ${answer.length} chars]`
    : answer;
  if (files.length > 0) {
    if (text.length > 0 && !text.endsWith('\n')) text += '\n';
    text += `\nFiles touched by Vibe:\n${files.map((f) => `- ${sanitizeDisplayText(f)}`).join('\n')}`;
  }
  if (text.length === 0) text = '(vibe-acp returned no text answer)';
  return { text, truncated };
}

/**
 * The text of an aborted run: `notice`, followed by the answer streamed before
 * the abort (formatted and capped like a complete one, recorded in
 * `details.truncated`) and the touched files. Without streamed text there is no
 * partial-answer heading; without touched files either it is the notice alone.
 */
function abortedText(notice: string, answer: string, details: AskVibeDetails): string {
  if (answer.length === 0 && details.filesTouched.length === 0) return notice;
  const formatted = formatAnswer(answer, details.filesTouched, 'partial');
  details.truncated = formatted.truncated;
  const separator = answer.length > 0 ? '\n\nPartial answer:\n\n' : '\n';
  return `${notice}${separator}${formatted.text}`;
}

/** The preview text sent in `onUpdate` partials (same cap as the final result). */
function previewText(answer: string): string {
  return answer.length > ANSWER_TRUNCATE_AT ? answer.slice(0, ANSWER_TRUNCATE_AT) : answer;
}

/**
 * The offered option with exactly this optionId. Never matched by kind
 * (ADR-0044): `allow_once_outside_workspace` also has kind `allow_once`.
 */
function pickOption(
  options: readonly acp.PermissionOption[],
  optionId: string
): acp.PermissionOption | undefined {
  return options.find((o) => o.optionId === optionId);
}

/**
 * Numbers repeated dialog labels (` (2)`, ` (3)`, …): sanitising can make
 * different option names read the same, and the picked option is looked up by
 * its label.
 */
function uniqueLabels(labels: readonly string[]): string[] {
  const unique: string[] = [];
  for (const label of labels) {
    let candidate = label;
    for (let n = 2; unique.includes(candidate); n += 1) candidate = `${label} (${n})`;
    unique.push(candidate);
  }
  return unique;
}

/** A permission option that Vibe would persist (`allow_always*`, by kind or id prefix). */
function isPersistingOption(option: acp.PermissionOption): boolean {
  return option.kind === 'allow_always' || option.optionId.startsWith('allow_always');
}

/**
 * The AskVibe runtime: its own `VibeProcessPool` (no MCP server, ADR-0004)
 * plus the ADR-0004 permission bridge. One instance per extension load;
 * `openSession` / `dispose` follow Pi's `session_start` / `session_shutdown`
 * (src/index.ts) so no `vibe-acp` child is orphaned (AGENTS.md §15).
 */
export class AskVibeManager {
  private readonly options: AskVibeManagerOptions;
  private readonly errorSink: ErrorSink;
  private pool: VibeProcessPool | null = null;
  private disposed = false;
  /** UI state of the CURRENT ask call (calls are serialized; see ask()). */
  private uiState: {
    hasUI: boolean;
    select?: AskVibeRunHooks['select'];
    signal?: AbortSignal | undefined;
  } = { hasUI: false };
  /**
   * Tools the user allowed with a persisting option ("Allow always") in this Pi
   * session (ADR-0028). Lives in memory only and ends with the Pi session; Vibe
   * never receives the persisting option.
   */
  private readonly sessionGrants = new Set<string>();
  /** Serializes ask() calls: the permission bridge reads uiState per call. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: AskVibeManagerOptions) {
    this.options = options;
    this.errorSink = resolveErrorSink(options.onAnomaly, options.logDir);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** `session_start`: a fresh Pi session gets a fresh pool (mirrors the provider). */
  async openSession(): Promise<void> {
    this.sessionGrants.clear();
    const pool = this.pool;
    this.pool = null;
    if (pool) await pool.dispose().catch(() => {});
  }

  /** `session_shutdown`: kill every pooled child (no orphans, AGENTS.md §15). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.openSession();
  }

  private ensurePool(): VibeProcessPool {
    if (this.disposed)
      throw new AcpClientError('protocol', 'AskVibeManager is disposed (session shutdown)');
    if (this.pool) return this.pool;
    this.pool = new VibeProcessPool({
      vibeAcpPath: this.options.config.vibeAcpPath,
      processIdleTimeoutMs: this.options.config.processIdleTimeoutMs,
      abortWatchdogMs: this.options.config.abortWatchdogMs,
      debug: this.options.config.debug,
      // NO mcpServer on purpose (ADR-0004): AskVibe runs Vibe WITHOUT the Pi
      // MCP server and with its own builtin tools enabled — no
      // VIBE_ENABLED_TOOLS gate and no bridge server in any session/new
      // (ADR-0018).
      cwd: this.options.cwd,
      logDir: this.options.logDir ?? defaultDebugLogDir(),
      spawnChild: this.options.spawnChild,
      onAnomaly: this.errorSink,
      permissionHandler: (params, proc): Promise<acp.RequestPermissionResponse> =>
        this.handlePermissionRequest(params, proc),
    });
    return this.pool;
  }

  /**
   * Runs one AskVibe call. Calls are serialized through {@link queue} so the
   * per-call UI state read by the permission bridge is unambiguous.
   */
  ask(params: AskVibeParams, hooks: AskVibeRunHooks): Promise<AgentToolResult<AskVibeDetails>> {
    const run = this.queue.then(() => this.runAsk(params, hooks));
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async runAsk(
    params: AskVibeParams,
    hooks: AskVibeRunHooks
  ): Promise<AgentToolResult<AskVibeDetails>> {
    const { config } = this.options;
    const mode = params.mode ?? config.askVibe.defaultMode;
    // requested Vibe policy id; replaced by the EFFECTIVE id once the session
    // reports its modes (an unknown id makes session/set_mode a silent no-op
    // on vibe-acp 3.1.4 — plan was removed in 3.0.0)
    const requestedVibeModeId = vibeModeIdFor(mode);
    const details: AskVibeDetails = {
      mode,
      vibeModeId: requestedVibeModeId,
      filesTouched: [],
      answerLength: 0,
      truncated: false,
    };
    this.uiState = { hasUI: hooks.hasUI, select: hooks.select, signal: hooks.signal };
    let session: AcpSession | null = null;
    try {
      const pool = this.ensurePool();
      // undefined key = Vibe's own default model (no VIBE_ACTIVE_MODEL)
      const proc = await pool.get(undefined);
      session = await proc.newSession({ cwd: this.options.cwd, mapAllToolCalls: true });
      details.sessionId = session.sessionId;

      const onAbort = (): void => {
        void session?.cancel().catch(() => {});
      };
      // outside the try: an abort that surfaces as a thrown error keeps it too
      let answer = '';
      try {
        // Validate the requested mode against what the session actually
        // advertises (modes field, else the mode config option) and never
        // report a mode that was not actually set: an unknown id makes
        // session/set_mode a silent no-op on vibe-acp 3.1.4 (plan was removed
        // in 3.0.0), so fall back to the closest safe available mode.
        // set_mode runs INSIDE this try so its finally still closes the
        // ephemeral session on failure — a set_mode error must not leak it.
        const modes = session.modes ?? modeStateFromConfigOptions(session.configOptions);
        const resolution = resolveEffectiveVibeModeId(requestedVibeModeId, modes);
        // Contract of AskVibeDetails.vibeModeId: never report a mode that was
        // not actually set. With nothing advertised, the resolver echoes the
        // request as a last resort and set is false — report the session's
        // current mode (or an explicit unknown) instead.
        details.vibeModeId = sanitizeDisplayText(
          resolution.set ? resolution.modeId : (modes?.currentModeId ?? 'unknown')
        );
        if (resolution.note) {
          details.modeNote = sanitizeDisplayText(resolution.note);
          this.errorSink({
            severity: 'warning',
            category: 'ask-vibe',
            // constant text (ADR-0013): the ids live in details.modeNote only
            message: 'ask_vibe: requested mode was not set verbatim — see details.modeNote',
          });
        }
        if (resolution.set) {
          try {
            await session.setMode(resolution.modeId);
          } catch (error) {
            const classified = classifyAcpError(error);
            throw new AcpClientError(
              classified.kind,
              `session/set_mode ${JSON.stringify(resolution.modeId)} failed: ${classified.message}`,
              { cause: error }
            );
          }
        }
        const prompt = session.prompt(params.question);
        // wired AFTER the prompt starts so an already-aborted signal still cancels it
        if (hooks.signal?.aborted) onAbort();
        else hooks.signal?.addEventListener('abort', onAbort, { once: true });
        for await (const event of prompt) {
          if (event.type === 'text_delta') {
            answer += event.delta;
            details.answerLength = answer.length;
            hooks.onUpdate?.({
              content: [{ type: 'text', text: previewText(answer) }],
              details: { ...details },
            });
          } else if (event.type === 'tool_call') {
            collectFilePath(event.toolCall.rawInput, details.filesTouched);
            details.lastTool = sanitizeDisplayText(event.toolCall.title ?? event.toolCall.name);
            hooks.onUpdate?.({
              content: [{ type: 'text', text: previewText(answer) }],
              details: { ...details },
            });
          } else if (event.type === 'tool_call_update') {
            hooks.onUpdate?.({
              content: [{ type: 'text', text: previewText(answer) }],
              details: { ...details },
            });
          }
        }
        const result = await prompt.result();
        details.stopReason = result.stopReason;
        if (result.stopReason === 'cancelled') {
          details.error = 'aborted';
          const text = abortedText(
            'ask_vibe aborted — session/cancel was sent to vibe-acp.',
            answer,
            details
          );
          return { content: [{ type: 'text', text }], details: { ...details }, isError: true };
        }
        const formatted = formatAnswer(answer, details.filesTouched, 'full');
        details.answerLength = answer.length;
        details.truncated = formatted.truncated;
        return { content: [{ type: 'text', text: formatted.text }], details };
      } catch (error) {
        // prompt + set_mode failures: quota prefix / auth hint / aborted / crashed (acp-client)
        const classified = classifyAcpError(error);
        details.error = classified.kind;
        // After a user abort Vibe may also exit or fail the prompt instead of
        // settling it. The signal alone decides: 'aborted' (abort watchdog) is only
        // raised by session.cancel(), which runs only from onAbort above.
        const notice = sanitizeDisplayText(classified.message);
        const text = hooks.signal?.aborted ? abortedText(notice, answer, details) : notice;
        return { content: [{ type: 'text', text }], details, isError: true };
      } finally {
        hooks.signal?.removeEventListener('abort', onAbort);
        // the AskVibe session is ephemeral: always close it after the answer
        // (the pooled process survives, ADR-0007)
        if (session) await session.close().catch(() => {});
      }
    } catch (error) {
      // setup failures: disposed manager, dead child, failed session/new, …
      const classified = classifyAcpError(error);
      details.error = classified.kind;
      const text = sanitizeDisplayText(classified.message);
      return { content: [{ type: 'text', text }], details, isError: true };
    } finally {
      this.uiState = { hasUI: false };
    }
  }

  /**
   * ADR-0004 permission bridge (installed as the process `permissionHandler`):
   * with a UI the request is shown via `ctx.ui.select` (Vibe's labels, with
   * the suffix ` (this Pi session)` on persisting options and numbered when
   * two would read the same, + title/preview);
   * headless it is rejected unless
   * `askVibe.autoApprove` (explicit opt-in, never default) answers
   * `allow_once`. Automatic answers match exact optionIds, never the kind
   * (ADR-0044): a session grant covers only a request that offers `allow_once`
   * (otherwise the dialog is shown), and a headless request that cannot be
   * allowed is answered `reject_once`, or `cancelled` when that is not offered
   * either. An explicit UI pick is answered as picked. Persisting options
   * (`allow_always*`) are never answered to Vibe (src/vibe-protocol.ts); a
   * user's explicit pick is remembered by the bridge for the Pi session instead
   * (ADR-0028). Every request is answered — never left pending (ADR-0006
   * cancel-hang).
   */
  private async handlePermissionRequest(
    params: acp.RequestPermissionRequest,
    proc: VibeAcpProcess
  ): Promise<acp.RequestPermissionResponse> {
    const session = proc.getSession(params.sessionId);
    const info = session?.toolCallInfo(params.toolCall.toolCallId);
    const title = params.toolCall.title ?? info?.title ?? 'Vibe requests permission';
    // A permission request can arrive without a preceding tool_call update (the
    // issue-#91 shape — Sourcery 5118952846), or that update carried no
    // rawInput: fall back to the request's own rawInput so the preview still
    // shows the path. Display only, no decision reads it. permissionPreview
    // reads the wire keys filePath first, file_path fallback — the same order as
    // extractFilePath.
    const previewRawInput = info?.rawInput ?? params.toolCall.rawInput;
    const allowOnce = pickOption(params.options, PERMISSION_OPTION_ALLOW_ONCE);
    const rejectOnce = pickOption(params.options, PERMISSION_OPTION_REJECT_ONCE);
    const selected = (option: acp.PermissionOption): acp.RequestPermissionResponse => ({
      outcome: { outcome: 'selected', optionId: option.optionId },
    });
    const { hasUI, select, signal } = this.uiState;
    if (!hasUI || !select) {
      // headless (print mode / subagents): reject — unless the explicit
      // opt-in flag askVibe.autoApprove is set (ADR-0004)
      if (this.options.config.askVibe.autoApprove && allowOnce) return selected(allowOnce);
      return rejectOnce ? selected(rejectOnce) : { outcome: { outcome: 'cancelled' } };
    }
    const grantKey = typeof info?.toolName === 'string' ? info.toolName : undefined;
    // The user allowed this tool for the session (ADR-0028). The grant does not
    // cover a request without allow_once: the user decides in the dialog (ADR-0044).
    if (grantKey !== undefined && this.sessionGrants.has(grantKey) && allowOnce) {
      return selected(allowOnce);
    }
    // persisting options are labelled with what they really do here; the picked
    // label is looked up in this same array, the answer carries the optionId
    const labels = uniqueLabels(
      params.options.map((o) => {
        const name = sanitizeDisplayText(o.name);
        return isPersistingOption(o) ? `${name} (this Pi session)` : name;
      })
    );
    // The call's AbortSignal is passed through (Pi 1.6.0 ExtensionUIDialogOptions),
    // so a pending dialog can never outlive the call: on abort Pi dismisses it.
    // No extra timeout is set — the signal already bounds the dialog to the call.
    const picked = await select(
      `${sanitizeDisplayText(title)}${permissionPreview(previewRawInput)}`,
      labels,
      signal ? { signal } : undefined
    );
    if (picked === undefined) {
      // Dismissed BY ABORT (not by the user) → answer reject_once per ADR-0006,
      // never leave the request pending (the session/cancel hang on Vibe 3.1.4).
      if (signal?.aborted && rejectOnce) return selected(rejectOnce);
      return { outcome: { outcome: 'cancelled' } };
    }
    const index = labels.indexOf(picked);
    const option = index >= 0 ? params.options[index] : undefined;
    if (!option) return { outcome: { outcome: 'cancelled' } };
    // A persisting option is never forwarded: Vibe would write the grant to its own
    // configuration. The bridge honours the choice for this Pi session instead and
    // answers allow_once (ADR-0028). Detected by kind OR optionId prefix.
    if (isPersistingOption(option)) {
      if (!allowOnce) {
        this.errorSink({
          severity: 'warning',
          category: 'ask-vibe',
          // constant text (ADR-0013): no option ids or kinds
          message:
            'ask_vibe: a persisting permission option was picked but the request offers no allow_once to answer with — cancelled',
        });
        return { outcome: { outcome: 'cancelled' } };
      }
      if (grantKey !== undefined) this.sessionGrants.add(grantKey);
      return selected(allowOnce);
    }
    return selected(option);
  }
}

/**
 * Registers the `ask_vibe` Pi tool (ADR-0004 Option 2) and wires the
 * manager's lifecycle to `session_start` / `session_shutdown`. Returns the
 * manager (tests use it; the entry point ignores it).
 */
export function registerAskVibeTool(
  pi: ExtensionAPI,
  config: BridgeConfig,
  deps: RegisterAskVibeDeps = {}
): AskVibeManager {
  const manager = new AskVibeManager({
    config,
    cwd: deps.cwd ?? process.cwd(),
    spawnChild: deps.spawnChild,
    onAnomaly: deps.onAnomaly,
    logDir: deps.logDir,
  });
  pi.registerTool({
    name: ASK_VIBE_TOOL_NAME,
    label: 'Ask Vibe',
    description:
      'Delegate a self-contained task to Mistral Vibe (vibe-acp) as a full agent with its own tools. ' +
      'Runs in the given mode (ask / plan / edit); tool permissions are asked in the UI, or rejected when headless.',
    promptGuidelines: [
      'Use ask_vibe to delegate a self-contained task to Mistral Vibe; put everything Vibe needs to know into `question`.',
    ],
    parameters: Type.Object({
      question: Type.String({
        description:
          'The task or question for Vibe (self-contained — include any context Vibe needs).',
      }),
      mode: Type.Optional(
        StringEnum(ASK_VIBE_MODES, {
          description: 'Vibe mode: "ask" (default), "plan" (read-only), "edit" (may change files).',
        })
      ),
    }),
    async execute(
      _toolCallId: string,
      params: { question: string; mode?: unknown },
      signal: AbortSignal | undefined,
      onUpdate: ((partial: AgentToolResult<AskVibeDetails>) => void) | undefined,
      ctx: ExtensionToolContext
    ): Promise<AgentToolResult<AskVibeDetails>> {
      // StringEnum constrains `mode` at the Pi level; validate again for
      // direct (programmatic) calls — an invalid mode falls back to the
      // configured default instead of failing the call.
      const mode = isAskVibeMode(params.mode) ? params.mode : undefined;
      return manager.ask(
        { question: params.question, mode },
        {
          signal,
          onUpdate,
          hasUI: ctx.hasUI,
          // opts (signal/timeout, Pi 1.6.0 ExtensionUIDialogOptions) pass
          // straight through so the dialog is bound to the call's abort
          select: ctx.hasUI
            ? (title, options, opts): Promise<string | undefined> =>
                ctx.ui.select(title, options, opts)
            : undefined,
        }
      );
    },
  });
  pi.on('session_start', () => {
    void manager.openSession();
  });
  pi.on('session_shutdown', () => {
    void manager.dispose();
  });
  return manager;
}
