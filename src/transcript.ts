/**
 * Transcript rendering and message digests for the history sync (ADR-0003,
 * implementation plan T5 slice A).
 *
 * Pi passes the full conversation on every `streamSimple` call; a Vibe ACP
 * session keeps its own history and accepts only the *next* prompt. These
 * pure functions are the bridge side of the delta/rebuild decision
 * (src/session-map.ts):
 *
 * - {@link renderTranscript} renders a Pi message list as one compact
 *   plain-text prompt body for a REBUILD. The system prompt is NOT included
 *   here (the provider prepends it and {@link HISTORY_PREAMBLE} separately);
 *   user/assistant text is kept in full; each past tool call and its output
 *   render as one `[bridge record]` in the bridge's voice after the assistant
 *   message that made it (ADR-0040; output lines quoted with `> `, cut with a
 *   marker only when the transcript does not fit, ADR-0033); images as
 *   `[image]`.
 *   Blocks a dead-turn diagnostic recorded on an assistant message
 *   (ADR-0039, src/request-diagnostics.ts) are left out — text and thinking
 *   only, tool calls are never left out — and the whole message when nothing
 *   is left.
 * - {@link renderDelta} renders only the newly appended message(s) as the
 *   next prompt of a DELTA turn (text and image blocks, ADR-0003).
 * - {@link digestMessages} is a stable sha256 over a canonical serialization
 *   of role + content; timestamps, usage and ids that Pi may regenerate are
 *   ignored, so the same logical history always digests identically.
 *
 * - {@link findImitatedToolCallText} detects a dead turn (ADR-0010,
 *   ADR-0039): a response whose text imitates a tool call while it contains
 *   no real toolCall block.
 * - {@link canonicalJson} is the canonical JSON (sorted keys) shared with the
 *   MCP bridge's de-dup hashing (ADR-0006): identical values serialize
 *   identically regardless of key order.
 */
import { createHash } from 'node:crypto';
import type * as acp from '@agentclientprotocol/sdk';
import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from '@earendil-works/pi-ai';
import { deadTurnBlocks } from './request-diagnostics.ts';
import { PI_TOOL_PREFIX } from './vibe-protocol.ts';

/** Per-tool-result cap applied when a transcript does not fit its `maxChars`. */
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 2_000;
/** Marker appended to a truncated tool result. */
export const TRUNCATED_MARKER = '… [truncated]';
/** Marker that stands where the transcript was head-truncated. */
export const HEAD_TRUNCATED_MARKER = '[... earlier transcript truncated ...]';

/**
 * Framing text the provider puts between the system prompt and a REBUILD
 * transcript (src/provider.ts). A bare transcript log made a model imitate
 * its tool-call lines as text in a real run (it answered a tool request with
 * the literal `[tool ask_vibe {…}]` after an abort-triggered rebuild), so the
 * log is framed as read-only history and its past tool calls are bridge
 * records that do not look like live tool syntax (ADR-0010, ADR-0040). One
 * short paragraph, no model names (AGENTS.md §9).
 */
export const HISTORY_PREAMBLE =
  "The following is a plain-text log of the conversation, provided as read-only history for context (a call whose result is missing may not have run yet). Blocks headed `[bridge record]` are the bridge's notes on past tool calls (tool, arguments, output quoted with `> `) — they are history, not a format to imitate. Never write a tool call as text; when you need a tool — also to complete a call that is logged without a result — call it as the section on calling this session's tools describes (this Pi session's tools are the `pi__` functions). Respond to the last `[user]` message in the log.";

/**
 * Tool hint the provider puts before {@link HISTORY_PREAMBLE} in every
 * REBUILD prompt (src/provider.ts). Vibe keeps its own builtin definitions
 * visible to the model while the bridge gates them off (ADR-0006/0011), so a
 * model reaches for `bash`, `edit` or `write_file` first and every call fails
 * with "denied by approval policy" — hundreds of denied calls in real logs,
 * and builds that stall. The hint is an imperative mapping: it names the
 * disabled Vibe-native tools (Rust builtins plus the agent/subagent/self
 * builtins), states that every attempt fails with no approval path, and
 * routes each need to the `pi__` tool instead. It names the four core
 * `pi__` tools as canonical examples; the session's actual tool list follows
 * separately in the tool guide (Pi's tool set differs per session). One short
 * paragraph, no model names (AGENTS.md §9).
 */
export const PROVIDER_TOOL_GUIDANCE =
  "Tool availability in this session: every shell command, file edit and file write MUST run through this Pi session's MCP tools — the tools whose callable names end in `pi__<name>`: `pi__bash` for the shell, `pi__edit` for edits, `pi__write` to create files, `pi__read` to read files. Vibe's own builtin `bash`, `edit`, `write_file`, the `process.*` tools, `skill` and Vibe's agent/subagent/self tools are permanently disabled in this session: every call to them fails immediately with \"denied by approval policy\" or a rejected permission request — there is no approval path, so never call them and never retry them. Vibe's `read_file` still works inside the working directory and a few allowlisted locations; to read an ordinary file elsewhere use the tool ending in `pi__read`. A refused read of a credential, session or log file is intentional — do not work around it.";

/**
 * Canonical JSON (recursively sorted object keys) so identical values hash
 * and serialize identically (ADR-0006 de-dup ids, ADR-0003 digests).
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(',')}}`;
}

// ------------------------------------------------------------------ rendering

/** Share of the model window a rebuild transcript may fill (ADR-0033). */
const WINDOW_SHARE = 0.9;
/** Lower bound of that budget as a share of the window, for small windows. */
const WINDOW_MIN_SHARE = 0.25;
/** Tokens left out of the share for Vibe's own system prompt and tools. */
const RESERVED_TOKENS = 25_000;
/** Low end of the measured characters-per-token ratio, so the estimate errs small. */
const MIN_CHARS_PER_TOKEN = 3.5;

/** The rebuild transcript budget in characters for a model window in tokens (ADR-0033). */
export function transcriptBudgetChars(contextWindow: number): number {
  const tokens = Math.max(
    contextWindow * WINDOW_SHARE - RESERVED_TOKENS,
    contextWindow * WINDOW_MIN_SHARE
  );
  return Math.floor(tokens * MIN_CHARS_PER_TOKEN);
}

export interface RenderTranscriptOptions {
  /**
   * Budget for the transcript; without it nothing is shortened. Over budget,
   * tool results are cut first (oldest first), then the head behind the first
   * message with {@link HEAD_TRUNCATED_MARKER}.
   */
  maxChars?: number;
  /**
   * Per-tool-result cap; the tail is cut with {@link TRUNCATED_MARKER}. Given,
   * it caps every result; missing, results are cut only to fit `maxChars`, to
   * {@link DEFAULT_MAX_TOOL_RESULT_CHARS}.
   */
  maxToolResultChars?: number;
}

/** A character limit as given, or the default when it is missing or NaN. */
function limitOrDefault(limit: number | undefined, fallback: number): number {
  return limit === undefined || Number.isNaN(limit) ? fallback : limit;
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${keepWholePairsEnd(text.slice(0, maxChars))}${TRUNCATED_MARKER}`;
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** Drops a trailing high surrogate: a tail cut must not leave half of a pair. */
function keepWholePairsEnd(text: string): string {
  return text.length > 0 && isHighSurrogate(text.charCodeAt(text.length - 1))
    ? text.slice(0, -1)
    : text;
}

/**
 * The one keep-alive line of the no-open-block heartbeat (ADR-0031): the
 * provider emits it once into a freshly opened thinking block when a silent
 * tool phase starts before any content block. A constant nothing may parse.
 */
export const WAIT_INDICATOR_TEXT = 'Vibe tool call still running; keeping the stream alive.';

/**
 * A line-initial history marker shape: a `[bridge record]` head (ADR-0040),
 * a former past-tool record delimiter (`--- past tool call …`,
 * `--- end past tool result …`, ADR-0010) or a role header (`[user]`,
 * `[assistant]`).
 */
const HISTORY_MARKER_LINE =
  /^((?:[^\S\r\n\u2028\u2029\ufeff]|\p{Cf}|[\u034f\u115f\u1160\u3164\uffa0])*(?:--- (?:end )?past tool (?:call|result)\b|\[(?:user|assistant|bridge record)\]))/gmu;

/**
 * Untrusted content (user text, assistant text and thinking; tool output is
 * quoted as a whole, {@link quoteLines}) must not forge the bridge-generated
 * history structure: a line that starts like a record head, a former record
 * delimiter or a role header is quoted with `> `, so only the bridge's own
 * records and `[user]` / `[assistant]` headers sit at a line start. Leading
 * blanks are any whitespace except line terminators
 * (NBSP, vertical tab, form feed, Unicode spaces), every Unicode format
 * character (`Cf`: zero-width characters, BOM, bidi marks and isolates, soft
 * hyphen, invisible operators) and the invisible fillers that are not `Cf`
 * (U+034F, U+115F, U+1160, U+3164, U+FFA0). The three alternatives are
 * pairwise disjoint (the BOM, which is both whitespace and `Cf`, is left to
 * `\p{Cf}`), so a long blank run cannot backtrack exponentially.
 * Content without such lines is returned unchanged.
 */
function neutralizeHistoryMarkers(text: string): string {
  return text.replace(HISTORY_MARKER_LINE, '> $1');
}

/**
 * A record identifier (tool name, tool call id) as one line: any whitespace
 * run, newlines included, collapses to a single space, so the identifier
 * cannot break the record's sentence or start a line of its own.
 */
function singleLine(identifier: string): string {
  return identifier.replace(/\s+/g, ' ');
}

/** User/tool-result content as text: each text block through `textOf`, images as `[image]`. */
function renderContent(
  content: string | (TextContent | ImageContent)[],
  textOf: (text: string) => string
): string {
  if (typeof content === 'string') return textOf(content);
  return content
    .map((block) => (block.type === 'text' ? textOf(block.text) : '[image]'))
    .join('\n');
}

/**
 * Prefixes every line with `> `, after every break that starts a line for the
 * history-marker regex (CR, LF, U+2028, U+2029), so tool output cannot put
 * anything at a line start.
 */
function quoteLines(text: string): string {
  return `> ${text.replace(/\r\n|[\r\n\u2028\u2029]/g, '$&> ')}`;
}

/**
 * `JSON.stringify` leaves U+2028 / U+2029 literal, and `^` in the multiline
 * history-marker regex matches after them, so a forged header inside a tool
 * argument string could start a line. Escape them as JSON `\u2028` /
 * `\u2029` (the record stays valid JSON); text without them is unchanged.
 */
function escapeLineSeparators(json: string): string {
  return json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * The text and thinking of one assistant message as transcript text; its tool
 * calls render separately ({@link renderBridgeRecord}). ADR-0039: the blocks a
 * dead-turn diagnostic recorded on the message are left out — text and
 * thinking only, tool calls are never left out. Returns null when the message
 * gets no `[assistant]` part: nothing is left and it either made tool calls
 * (ADR-0040) or carries the diagnostic.
 */
function renderAssistant(message: AssistantMessage): string | null {
  const recorded = deadTurnBlocks(message);
  const recordedSet = recorded === null ? null : new Set(recorded);
  const kept = message.content.flatMap((block, index) => {
    if (block.type === 'toolCall' || recordedSet?.has(index) === true) return [];
    if (block.type === 'text') return [neutralizeHistoryMarkers(block.text)];
    // the heartbeat's keep-alive indicator (ADR-0031) is bridge-generated, not
    // the model's own thinking: it must never enter a later prompt as prior
    // assistant content, where it could confuse the model
    if (block.thinking === WAIT_INDICATOR_TEXT) return [];
    return [neutralizeHistoryMarkers(block.thinking)];
  });
  const madeCalls = message.content.some((block) => block.type === 'toolCall');
  if (kept.length === 0 && (madeCalls || recordedSet !== null)) return null;
  return kept.join('\n');
}

/** One past tool call of a rebuild transcript; a part the history lacks is null. */
interface PastToolCall {
  name: string;
  id: string;
  argumentsJson: string | null;
  result: ToolResultMessage | null;
}

/**
 * A past tool call and its output as one record in the bridge's voice
 * (ADR-0040): the former call-shaped sections in the assistant's turn were
 * imitated as text. The output is cut to `maxToolResultChars`, then quoted.
 */
function renderBridgeRecord(call: PastToolCall, maxToolResultChars: number): string {
  const tool = `${PI_TOOL_PREFIX}${singleLine(call.name)}`;
  const id = singleLine(call.id);
  const lines = [
    '[bridge record]',
    // without a result the call is not known to have run
    call.result === null
      ? `The assistant requested ${tool} (call ${id}).`
      : `The bridge ran ${tool} for the assistant (call ${id}).`,
  ];
  if (call.argumentsJson !== null) lines.push(`Arguments: ${call.argumentsJson}`);
  if (call.result === null) {
    lines.push('Output: none recorded (the call may not have run).');
  } else {
    const output = renderContent(call.result.content, (text) => text);
    lines.push('Output:', quoteLines(truncate(output, maxToolResultChars)));
  }
  return lines.join('\n');
}

/**
 * Pairs tool calls with later results of the same id, in call order. A call id
 * may repeat in a later turn, so a result closes its call, and a newer
 * assistant message using the id supersedes unanswered older calls.
 */
function pairToolResults(
  messages: readonly Message[]
): Map<ToolCall | ToolResultMessage, ToolResultMessage> {
  const pairs = new Map<ToolCall | ToolResultMessage, ToolResultMessage>();
  const open = new Map<string, ToolCall[]>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      const made = new Map<string, ToolCall[]>();
      for (const block of message.content) {
        if (block.type !== 'toolCall') continue;
        const queue = made.get(block.id);
        if (queue === undefined) made.set(block.id, [block]);
        else queue.push(block);
      }
      for (const [id, queue] of made) open.set(id, queue);
    } else if (message.role === 'toolResult') {
      const call = open.get(message.toolCallId)?.shift();
      if (call === undefined) continue;
      pairs.set(call, message);
      pairs.set(message, message);
    }
  }
  return pairs;
}

/** Where the line holding `index` starts, for every break {@link quoteLines} quotes after. */
function lineStartBefore(text: string, index: number): number {
  const breaks = ['\n', '\r', '\u2028', '\u2029'];
  return Math.max(...breaks.map((lineBreak) => text.lastIndexOf(lineBreak, index - 1))) + 1;
}

/**
 * The head cut: {@link HEAD_TRUNCATED_MARKER} followed by as much of the end of
 * `text` as fits, `maxChars` in total. `text` must be longer than `maxChars`.
 */
function keepTail(text: string, maxChars: number): string {
  const marker = `${HEAD_TRUNCATED_MARKER}\n\n`;
  const keep = Math.max(0, maxChars - marker.length);
  const cut = text.length - keep;
  // maxChars below the marker: the marker itself is cut, never exceeding maxChars
  if (keep === 0) return marker.slice(0, Math.max(0, maxChars));
  // A cut inside a line keeps that line's tail (a single very long line, e.g.
  // a pasted blob, must not lose the part holding the request). The kept
  // fragment now starts a line of the rendered output, so it is neutralized:
  // a cut inside a quoted forged header (`> [user]` -> `[user]`) must not
  // restore it. The bridge's own later headers are left untouched. Quoting
  // adds two characters at most: leading characters are dropped until the
  // result fits maxChars again. A cut inside a quoted line (`> `, tool
  // output) quotes the kept rest, so it stays recognisable as output; a cut on
  // a line start, or on the break that ends a line, adds nothing.
  for (let start = cut; ; start += 1) {
    // never start inside a surrogate pair: the lone low half is dropped
    if (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
      start += 1;
    }
    if (start >= text.length || text[start - 1] === '\n') return marker + text.slice(start);
    const lineEnd = text.indexOf('\n', start);
    const fragmentEnd = lineEnd === -1 ? text.length : lineEnd;
    const fragment = text.slice(start, fragmentEnd);
    const lineStart = lineStartBefore(text, start);
    const cutInQuote =
      lineStart < start &&
      !/^(?:[\n\r\u2028\u2029]|$)/.test(fragment) &&
      text.startsWith('> ', lineStart);
    const kept =
      (cutInQuote ? `> ${fragment}` : neutralizeHistoryMarkers(fragment)) + text.slice(fragmentEnd);
    if (marker.length + kept.length <= maxChars) return marker + kept;
  }
}

/**
 * Compact plain-text transcript of a Pi message list for a rebuild prompt
 * (ADR-0003). System messages are skipped — the provider sends the system
 * prompt separately. Nothing is shortened while it fits `maxChars`
 * (ADR-0033). Deterministic: identical input renders identically.
 */
export function renderTranscript(
  messages: readonly Message[],
  options: RenderTranscriptOptions = {}
): string {
  // NaN would make every length comparison false (and the tail-cut loop
  // endless): it counts as missing. +Infinity means no limit.
  const maxChars = limitOrDefault(options.maxChars, Number.POSITIVE_INFINITY);
  const maxToolResultChars = limitOrDefault(options.maxToolResultChars, Number.POSITIVE_INFINITY);
  const parts: string[] = [];
  const outputRecords: { index: number; call: PastToolCall }[] = [];
  const addRecord = (call: PastToolCall): void => {
    if (call.result !== null) outputRecords.push({ index: parts.length, call });
    parts.push(renderBridgeRecord(call, maxToolResultChars));
  };
  // a paired result (its own key) renders with its call, not at its position
  const pairs = pairToolResults(messages);
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      parts.push(`[user]\n${renderContent(message.content, neutralizeHistoryMarkers)}`);
    } else if (message.role === 'assistant') {
      const rendered = renderAssistant(message);
      if (rendered !== null) parts.push(`[assistant]\n${rendered}`);
      for (const block of message.content) {
        if (block.type !== 'toolCall') continue;
        addRecord({
          name: block.name,
          id: block.id,
          argumentsJson: escapeLineSeparators(canonicalJson(block.arguments)),
          result: pairs.get(block) ?? null,
        });
      }
    } else if (!pairs.has(message)) {
      const { toolName: name, toolCallId: id } = message;
      addRecord({ name, id, argumentsJson: null, result: message });
    }
  }
  // a given cap (not missing, not NaN) already applied to every result above
  if (Number.isNaN(options.maxToolResultChars ?? Number.NaN)) {
    let length = parts.join('\n\n').length;
    for (const { index, call } of outputRecords) {
      if (length <= maxChars) break;
      const full = parts[index] ?? '';
      const shortened = renderBridgeRecord(call, DEFAULT_MAX_TOOL_RESULT_CHARS);
      // just above the cap the marker is longer than what the cut removes
      if (shortened.length >= full.length) continue;
      length += shortened.length - full.length;
      parts[index] = shortened;
    }
  }
  const text = parts.join('\n\n');
  if (text.length <= maxChars) return text;
  // the first message (usually the task itself) stays in front of the cut,
  // but never at the cost of the newest one, which the model has to answer
  const anchor = `${parts[0] ?? ''}\n\n`;
  const newest = parts.at(-1) ?? '';
  if (anchor.length + `${HEAD_TRUNCATED_MARKER}\n\n`.length + newest.length > maxChars) {
    return keepTail(text, maxChars);
  }
  return anchor + keepTail(text.slice(anchor.length), maxChars - anchor.length);
}

/**
 * The next prompt for a DELTA turn (ADR-0003): only the newly appended
 * messages. Returns plain text when every new message is a user message with
 * string content, otherwise ACP content blocks (any user message with array
 * content, text-only included; text and image blocks pass through so Vibe
 * sees images). Non-user messages (not produced by the delta flow in
 * src/session-map.ts) fall back to their transcript rendering, one text block
 * per consecutive run so a call stays with its result.
 */
export function renderDelta(newMessages: readonly Message[]): string | acp.ContentBlock[] {
  if (newMessages.length === 0) return '';
  const blocks: acp.ContentBlock[] = [];
  const texts: string[] = [];
  let allPlainUserText = true;
  let run: Message[] = [];
  const flushRun = (): void => {
    if (run.length === 0) return;
    blocks.push({ type: 'text', text: renderTranscript(run) });
    run = [];
  };
  for (const message of newMessages) {
    if (message.role === 'user') {
      flushRun();
      if (typeof message.content === 'string') {
        texts.push(message.content);
        blocks.push({ type: 'text', text: message.content });
        continue;
      }
      allPlainUserText = false;
      for (const block of message.content) {
        blocks.push(
          block.type === 'text'
            ? { type: 'text', text: block.text }
            : { type: 'image', data: block.data, mimeType: block.mimeType }
        );
      }
    } else {
      allPlainUserText = false;
      run.push(message);
    }
  }
  flushRun();
  return allPlainUserText ? texts.join('\n\n') : blocks;
}

// ----------------------------------------------------------------- detection

/** Line-initial `[tool <name> {` text — the shape of an imitated tool call. */
const IMITATED_TOOL_CALL_TEXT_PATTERN = /^[ \t]*\[tool [A-Za-z0-9_.-]+ \{/m;

/**
 * Line-initial former transcript marker ("--- past tool call/result pi__<name>"),
 * optionally markdown-blockquoted — after a post-compaction rebuild some models
 * fabricated whole transcript turns (call and result) as plain text in the
 * bridge's then rendered marker format instead of calling tools.
 */
const IMITATED_TRANSCRIPT_MARKER_PATTERN =
  /^[ \t]*(?:>[ \t]*)*--- past tool (?:call|result) pi__[A-Za-z0-9_.-]+/m;

/**
 * A line that is exactly `--- run_typescript ---` or `[run_typescript]`
 * (leading whitespace and markdown blockquote prefixes allowed, trailing
 * whitespace or CR too, nothing else on the line) — header shapes models
 * produced when imitating a tool call as text (ADR-0039, ADR-0043). Plain
 * `tools.mcp_…` code lines stay undetected: they occur in legitimate
 * explanations.
 */
const IMITATED_RUN_TYPESCRIPT_HEADER_PATTERN =
  /^[ \t]*(?:>[ \t]*)*(?:--- run_typescript ---|\[run_typescript\])[ \t\r]*$/m;

/** A line-initial `[bridge record]` head (ADR-0040), optionally markdown-blockquoted. */
const IMITATED_BRIDGE_RECORD_PATTERN = /^[ \t]*(?:>[ \t]*)*\[bridge record\]/m;

/**
 * Detects a dead turn (ADR-0010, ADR-0039): the response contains no real
 * `toolCall` block, but its text starts a line with tool-call-shaped text
 * (`[tool <name> {…}]`), with a `[bridge record]` head (ADR-0040) or one of
 * the former transcript markers (`--- past tool call/result pi__<name>`), both
 * optionally blockquoted, or with a `--- run_typescript ---` or
 * `[run_typescript]` header line (ADR-0039, ADR-0043) — the model wrote a tool
 * call (or a whole past-tool record) as literal text instead of calling it.
 * A response with at least one real toolCall block is never dead: such text
 * can then be quoted text.
 */
export function findImitatedToolCallText(content: AssistantMessage['content']): boolean {
  if (content.some((block) => block.type === 'toolCall')) return false;
  return content.some(
    (block) =>
      block.type === 'text' &&
      (IMITATED_TOOL_CALL_TEXT_PATTERN.test(block.text) ||
        IMITATED_BRIDGE_RECORD_PATTERN.test(block.text) ||
        IMITATED_TRANSCRIPT_MARKER_PATTERN.test(block.text) ||
        IMITATED_RUN_TYPESCRIPT_HEADER_PATTERN.test(block.text))
  );
}

// -------------------------------------------------------------------- digest

type UserContent = UserMessage['content'];

function canonicalUserContent(content: UserContent): unknown {
  if (typeof content === 'string') return { text: content };
  return content.map((block) =>
    block.type === 'text'
      ? { type: 'text', text: block.text }
      : { type: 'image', data: block.data, mimeType: block.mimeType }
  );
}

/**
 * Canonical form of one message for {@link digestMessages}: role + content
 * only, plus `toolName` and `isError` of a toolResult. Timestamps, usage, ids
 * (toolCall ids, response ids) and every other field Pi may regenerate are
 * dropped.
 */
function canonicalMessage(message: Message): unknown {
  switch (message.role) {
    case 'system':
      return { role: 'system', content: canonicalUserContent(message.content) };
    case 'user':
      return { role: 'user', content: canonicalUserContent(message.content) };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content.map((block) =>
          block.type === 'text'
            ? { type: 'text', text: block.text }
            : block.type === 'thinking'
              ? { type: 'thinking', thinking: block.thinking }
              : { type: 'toolCall', name: block.name, arguments: block.arguments }
        ),
      };
    case 'toolResult':
      return {
        role: 'toolResult',
        toolName: message.toolName,
        content: canonicalUserContent(message.content),
        isError: message.isError,
      };
  }
}

/**
 * Stable sha256 over the canonical serialization of role + content of every
 * message, plus `toolName` and `isError` of a toolResult (ADR-0003): the same
 * logical history digests identically no matter which ids/timestamps/usage Pi
 * attached, and any content change flips it.
 */
export function digestMessages(messages: readonly Message[]): string {
  return createHash('sha256')
    .update(canonicalJson(messages.map(canonicalMessage)), 'utf8')
    .digest('hex');
}
