/**
 * Always-on bridge error log (ADR-0013, AGENTS.md §15).
 *
 * Errors and warnings of the bridge (anomalies, discovery and config
 * warnings) go to `~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl`,
 * regardless of `debug`, and errors additionally to Pi's UI via the injected
 * `notify`. A record carries a fixed category and a sanitised message only:
 * no prompts, tool arguments, tool results or payloads. Nothing here writes
 * to stderr or stdout.
 */

import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { safeDiagnosticText } from './diagnostic-text.ts';
import { bridgeLogDir } from './pi-paths.ts';

/**
 * Permissions of the bridge's log files and of a log directory the bridge
 * creates: debug logs hold full prompts and tool I/O (AGENTS.md §15), so
 * they are owner-only. A log directory that already exists is never chmod-ed
 * (it is not the bridge's); a bridge log FILE is: see {@link appendLogLine}.
 */
export const LOG_FILE_MODE = 0o600;
export const LOG_DIR_MODE = 0o700;

/** Creates the log directory (and missing parents) owner-only; an existing one is left untouched. */
export function ensureLogDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: LOG_DIR_MODE });
}

/** Log file paths already tightened by this process (one chmod per path). */
const tightenedLogFiles = new Set<string>();

/**
 * Appends one line to a bridge log file, creating it owner-only (0600). A
 * file that already exists (e.g. created 0644 by an older version under the
 * same pid-based name) is tightened to 0600 once per path and process; a
 * failing chmod (EPERM, ENOENT, ...) is ignored: log hygiene must never break
 * the runtime.
 */
export function appendLogLine(path: string, line: string): void {
  // tighten a pre-existing file BEFORE the first write, so content never lands in a
  // world-readable file (the chmod runs once per path and process)
  if (!tightenedLogFiles.has(path)) {
    tightenedLogFiles.add(path);
    try {
      chmodSync(path, LOG_FILE_MODE);
    } catch {
      // not ours to fix, or not created yet (the append below creates it 0600)
    }
  }
  appendFileSync(path, `${line}\n`, { mode: LOG_FILE_MODE });
}

export type ErrorSeverity = 'error' | 'warning';

/** Fixed categories, one per reporting site. */
export type ErrorCategory =
  | 'consume-failed'
  | 'batch-dropped'
  | 'stream-ended'
  | 'response-callback-failed'
  | 'permission-anomaly'
  | 'ask-vibe'
  | 'model-catalog'
  | 'discovery-failed'
  | 'discovery-slow'
  | 'provider-name-collision'
  | 'provider-no-tools'
  | 'provider-tool-set-changed'
  | 'config-unknown-key'
  | 'config-project-key-ignored'
  | 'usage-implausible'
  | 'vibe-compaction'
  | 'vibe-child-error';

export interface ErrorEvent {
  severity: ErrorSeverity;
  category: ErrorCategory;
  /** Content-free text: never prompts, tool arguments/results or error payloads. */
  message: string;
  counters?: Record<string, number>;
}

export type ErrorSink = (event: ErrorEvent) => void;

/**
 * UI notification hook. Returning `false` means nothing was shown (no UI):
 * the record says `notified: false` and the category's rate-limit slot stays free.
 * `notified` reflects the state at write time: an error held while no UI
 * existed is shown later by the extension sink without rewriting the file
 * record.
 */
export type ErrorNotify = (message: string, level: ErrorSeverity) => boolean | void;

/** A file-backed {@link ErrorSink} that counts its swallowed write failures. */
export interface FileErrorSink extends ErrorSink {
  readonly writeFailures: number;
}

export interface FileErrorSinkOptions {
  /** Log dir; defaults to {@link defaultErrorLogDir}, resolved at each write. */
  dir?: string | undefined;
  pid?: number | undefined;
  notify?: ErrorNotify | undefined;
  now?: (() => number) | undefined;
  /** Minimum time between two notifications of one category. */
  notifyIntervalMs?: number | undefined;
}

export const DEFAULT_NOTIFY_INTERVAL_MS = 60_000;
export const MAX_ERROR_MESSAGE_LENGTH = 200;

/** Error log file name `errors-<pid>.jsonl`, per process like the debug logs. */
export function errorLogFileName(pid: number = process.pid): string {
  return `errors-${pid}.jsonl`;
}

/**
 * Default error log dir: `<Pi agent dir>/logs/mistral-bridge/` (the debug log
 * dir; `~/.pi/agent` unless `PI_CODING_AGENT_DIR` moves it, ADR-0029).
 */
export function defaultErrorLogDir(): string {
  return bridgeLogDir();
}

/** Longest error class name kept in a message or record. */
const MAX_ERROR_NAME_LENGTH = 40;

/**
 * A bounded identifier for the class of an error, or the `typeof` of a
 * non-error — never its message. `error.name` is a free string (a custom
 * error may set anything), so only its leading identifier run
 * (`[A-Za-z_$][A-Za-z0-9_$]*`, so it cannot start with a digit; at most 40
 * chars) is kept; `Error` when there is none.
 */
export function errorNameOf(error: unknown): string {
  if (error instanceof Error) {
    const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(String(error.name))?.[0] ?? 'Error';
    return identifier.slice(0, MAX_ERROR_NAME_LENGTH);
  }
  if (error === null) return 'null';
  return typeof error;
}

// C0 and C1 control characters, DEL included.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

// The control characters that are the separator behind `Bearer`.
// eslint-disable-next-line no-control-regex
const BEARER_SEPARATOR_RE = /(Bearer)[\u0000-\u001f\u007f-\u009f]+/gi;

/**
 * Redacts credentials and truncates to {@link MAX_ERROR_MESSAGE_LENGTH}. ANSI
 * sequences are removed first. Control characters immediately behind `Bearer`
 * become a space, because removing them joins the scheme and its token
 * (`Bearer<TAB>token`). All others are removed, because a space inside
 * `token=…` cuts the value and leaves its tail.
 */
export function sanitiseMessage(message: string): string {
  // redact before truncating, so a cut cannot leave the start of a credential
  const text = stripVTControlCharacters(message)
    .replace(BEARER_SEPARATOR_RE, '$1 ')
    .replace(CONTROL_CHARS_RE, '');
  return safeDiagnosticText(text).slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

/**
 * Creates a sink that appends one JSON line per event
 * (`{ t, severity, category, message, counters?, notified }`) and notifies
 * errors (never warnings) at most once per category per `notifyIntervalMs`.
 * Never throws; write and notify failures are swallowed.
 */
export function createFileErrorSink(options: FileErrorSinkOptions = {}): FileErrorSink {
  const now = options.now ?? Date.now;
  const notifyIntervalMs = options.notifyIntervalMs ?? DEFAULT_NOTIFY_INTERVAL_MS;
  const lastNotifiedAt = new Map<ErrorCategory, number>();
  // Running per-category event totals: the notification of a repeated
  // category carries the storm size so a rate-limited stream of identical
  // anomalies still tells the user how big it is (record stays unsuffixed).
  // Semantics (review findings): the count keys on category only — ADR-0013
  // categories are severity-homogeneous and their messages are fixed, so
  // "(N occurrences)" reads as N events of that kind; totals span the sink's
  // lifetime (one extension load), not a single Pi session.
  const categoryTotals = new Map<ErrorCategory, number>();
  let writeFailures = 0;

  const notifyOnce = (event: ErrorEvent, message: string, at: number): boolean => {
    if (event.severity !== 'error' || !options.notify) return false;
    const last = lastNotifiedAt.get(event.category);
    if (last !== undefined && at - last < notifyIntervalMs) return false;
    try {
      if (options.notify(message, 'error') === false) return false;
    } catch {
      return false;
    }
    lastNotifiedAt.set(event.category, at);
    return true;
  };

  const sink = (event: ErrorEvent): void => {
    try {
      const at = now();
      // coerced: a non-string message at runtime must never make the sink throw
      const message = sanitiseMessage(String(event.message ?? ''));
      const total = (categoryTotals.get(event.category) ?? 0) + 1;
      categoryTotals.set(event.category, total);
      // the occurrences suffix must not push the notification past the
      // length limit — space is reserved for it, so a long repeated message
      // is shortened but the count survives (the JSONL record keeps the raw
      // unsuffixed message)
      let notifiedText = message;
      if (total > 1) {
        const suffix = ` (${total} occurrences)`;
        const head =
          message.length + suffix.length > MAX_ERROR_MESSAGE_LENGTH
            ? message.slice(0, MAX_ERROR_MESSAGE_LENGTH - suffix.length)
            : message;
        notifiedText = head + suffix;
      }
      const notified = notifyOnce(event, notifiedText, at);
      const dir = options.dir ?? defaultErrorLogDir();
      const record = {
        t: new Date(at).toISOString(),
        severity: event.severity,
        category: event.category,
        message,
        ...(event.counters ? { counters: event.counters } : {}),
        notified,
      };
      ensureLogDir(dir);
      appendLogLine(join(dir, errorLogFileName(options.pid)), JSON.stringify(record));
    } catch {
      writeFailures += 1;
    }
  };
  Object.defineProperty(sink, 'writeFailures', { get: () => writeFailures });
  return sink as FileErrorSink;
}

let sharedDefaultSink: FileErrorSink | undefined;

/**
 * The sink used when a component gets none injected: lazily created, writes
 * to {@link defaultErrorLogDir} (resolved per write), never notifies.
 */
export const defaultErrorSink: ErrorSink = (event) => {
  sharedDefaultSink ??= createFileErrorSink();
  sharedDefaultSink(event);
};

/**
 * The injected sink, else a file sink for `dir` (a component's log dir,
 * which defaults to the same bridge log dir), else {@link defaultErrorSink}.
 */
export function resolveErrorSink(sink: ErrorSink | undefined, dir: string | undefined): ErrorSink {
  if (sink) return sink;
  return dir === undefined ? defaultErrorSink : createFileErrorSink({ dir });
}
