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

import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Bridge log dir under the home dir, shared by the debug logs and the error log. */
export const BRIDGE_LOG_DIR_PARTS = ['.pi', 'agent', 'logs', 'mistral-bridge'] as const;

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
  | 'config-unknown-key'
  | 'config-project-key-ignored';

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

/** Default error log dir: `~/.pi/agent/logs/mistral-bridge/` (the debug log dir). */
export function defaultErrorLogDir(): string {
  return join(homedir(), ...BRIDGE_LOG_DIR_PARTS);
}

/** The class name of an error, or the `typeof` of a non-error — never its message. */
export function errorNameOf(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (error === null) return 'null';
  return typeof error;
}

// C0 and C1 control characters, DEL included.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Strips control characters and truncates to {@link MAX_ERROR_MESSAGE_LENGTH}. */
export function sanitiseMessage(message: string): string {
  return message.replace(CONTROL_CHARS_RE, '').slice(0, MAX_ERROR_MESSAGE_LENGTH);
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
      const notified = notifyOnce(event, message, at);
      const dir = options.dir ?? defaultErrorLogDir();
      const record = {
        t: new Date(at).toISOString(),
        severity: event.severity,
        category: event.category,
        message,
        ...(event.counters ? { counters: event.counters } : {}),
        notified,
      };
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, errorLogFileName(options.pid)), `${JSON.stringify(record)}\n`);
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
