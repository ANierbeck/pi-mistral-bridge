// ADR-0013: bridge errors and warnings go to an always-on, content-free error
// log file (`errors-<pid>.jsonl`) and errors to Pi's UI — never to stderr.

import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeConfig } from '../src/config.ts';
import {
  createFileErrorSink,
  defaultErrorLogDir,
  errorLogFileName,
  errorNameOf,
  appendLogLine,
  MAX_ERROR_MESSAGE_LENGTH,
  sanitiseMessage,
} from '../src/error-log.ts';
import { MistralProvider } from '../src/provider.ts';

const CONFIG: BridgeConfig = {
  vibeAcpPath: 'vibe-acp',
  providerName: 'mistral-bridge',
  askVibe: { enabled: false, defaultMode: 'ask', autoApprove: false },
  debug: false,
  processIdleTimeoutMs: 600_000,
  toolPreTimeoutMs: 1_500,
  abortWatchdogMs: 5_000,
  discoveryTimeoutMs: 30_000,
  startupDiscoveryTimeoutMs: 30_000,
  modelRefreshIntervalMs: 600_000,
  heartbeatIntervalMs: 60_000,
  modelCache: true,
  providerAllowedReadPaths: [],
  providerDeniedReadPaths: [],
};

const PID = 4242;

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `pi-mistral-bridge-${prefix}-`));
}

function readRecords(dir: string, pid: number = PID): Array<Record<string, unknown>> {
  return readFileSync(join(dir, errorLogFileName(pid)), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('errorLogFileName / defaultErrorLogDir', () => {
  it('names the file per process like the debug logs', () => {
    expect(errorLogFileName(17)).toBe('errors-17.jsonl');
    expect(errorLogFileName()).toBe(`errors-${process.pid}.jsonl`);
  });

  it('is the bridge log dir under HOME', () => {
    const home = tmpDir('error-home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('PI_CODING_AGENT_DIR', '');
    expect(defaultErrorLogDir()).toBe(join(home, '.pi', 'agent', 'logs', 'mistral-bridge'));
  });

  it('follows a relocated Pi agent dir (PI_CODING_AGENT_DIR)', () => {
    const moved = tmpDir('error-moved-agent');
    vi.stubEnv('PI_CODING_AGENT_DIR', moved);
    expect(defaultErrorLogDir()).toBe(join(moved, 'logs', 'mistral-bridge'));
  });
});

describe('createFileErrorSink', () => {
  it('appends one JSON line with exactly t, severity, category, message, counters, notified', () => {
    const dir = join(tmpDir('error-log'), 'nested', 'logs'); // mkdir -p on first write
    const sink = createFileErrorSink({ dir, pid: PID, now: () => Date.UTC(2026, 10, 28, 12) });
    sink({
      severity: 'warning',
      category: 'batch-dropped',
      message: 'MCP batch dropped',
      counters: { calls: 2 },
    });
    sink({ severity: 'warning', category: 'stream-ended', message: 'second' });
    const records = readRecords(dir);
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      t: '2026-11-28T12:00:00.000Z',
      severity: 'warning',
      category: 'batch-dropped',
      message: 'MCP batch dropped',
      counters: { calls: 2 },
      notified: false,
    });
    expect(Object.keys(records[1]).sort()).toEqual(
      ['category', 'message', 'notified', 'severity', 't'].sort()
    );
  });

  it('notifies errors with level "error" at most once per category per interval; suppressed events are still written with notified:false', () => {
    const dir = tmpDir('error-notify');
    let clock = 1_000;
    const notify = vi.fn();
    const sink = createFileErrorSink({ dir, pid: PID, notify, now: () => clock });
    sink({ severity: 'error', category: 'consume-failed', message: 'first' });
    clock += 30_000;
    sink({ severity: 'error', category: 'consume-failed', message: 'suppressed' });
    sink({ severity: 'error', category: 'permission-anomaly', message: 'other category' });
    clock += 30_001; // past the default 60 s interval of the first notification
    sink({ severity: 'error', category: 'consume-failed', message: 'again' });

    // 'again' is the 3rd consume-failed event, so the notified message
    // carries the running count (the record below keeps the raw message)
    expect(notify.mock.calls).toEqual([
      ['first', 'error'],
      ['other category', 'error'],
      ['again (3 occurrences)', 'error'],
    ]);
    expect(readRecords(dir).map((r) => [r.message, r.notified])).toEqual([
      ['first', true],
      ['suppressed', false],
      ['other category', true],
      ['again', true],
    ]);
  });

  it('rate-limits by the time since the last notification, not by the clock value', () => {
    const dir = tmpDir('error-notify-epoch');
    let clock = Date.UTC(2026, 10, 28, 12);
    const notify = vi.fn();
    const sink = createFileErrorSink({ dir, pid: PID, notify, now: () => clock });
    const event = { severity: 'error', category: 'ask-vibe', message: 'failed' } as const;
    sink(event);
    clock += 30_000;
    sink(event);
    expect(notify).toHaveBeenCalledTimes(1);
    clock += 30_000; // the default 60 s interval has passed
    sink(event);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('honours a custom notifyIntervalMs', () => {
    let clock = 0;
    const notify = vi.fn();
    const sink = createFileErrorSink({
      dir: tmpDir('error-interval'),
      pid: PID,
      notify,
      now: () => clock,
      notifyIntervalMs: 10,
    });
    sink({ severity: 'error', category: 'consume-failed', message: 'a' });
    clock += 10;
    sink({ severity: 'error', category: 'consume-failed', message: 'b' });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('carries a running per-category count in the notified message', () => {
    let clock = 0;
    const dir = tmpDir('error-count');
    const notify = vi.fn();
    const sink = createFileErrorSink({
      dir,
      pid: PID,
      notify,
      now: () => clock,
      notifyIntervalMs: 10,
    });
    sink({ severity: 'error', category: 'permission-anomaly', message: 'first' });
    clock += 20;
    sink({ severity: 'error', category: 'permission-anomaly', message: 'second' });
    clock += 20;
    sink({ severity: 'error', category: 'permission-anomaly', message: 'third' });
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls[0][0]).toBe('first');
    expect(notify.mock.calls[1][0]).toBe('second (2 occurrences)');
    expect(notify.mock.calls[2][0]).toBe('third (3 occurrences)');
    // the JSONL record keeps the raw unsuffixed message
    const records = readRecords(dir);
    expect(records[1].message).toBe('second');
  });

  it('keeps the notified message within the length limit even with the occurrences suffix', () => {
    let clock = 0;
    const dir = tmpDir('error-count-limit');
    const notify = vi.fn();
    const sink = createFileErrorSink({
      dir,
      pid: PID,
      notify,
      now: () => clock,
      notifyIntervalMs: 10,
    });
    const long = 'x'.repeat(MAX_ERROR_MESSAGE_LENGTH);
    sink({ severity: 'error', category: 'permission-anomaly', message: long });
    clock += 20;
    sink({ severity: 'error', category: 'permission-anomaly', message: long });
    // the suffixed notification must respect MAX_ERROR_MESSAGE_LENGTH — and
    // the count must survive the truncation, not be sliced off the end
    expect(notify.mock.calls[1][0].length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE_LENGTH);
    expect(notify.mock.calls[1][0]).toMatch(/\(2 occurrences\)$/);
    // the JSONL record keeps the raw unsuffixed, truncated message
    const records = readRecords(dir);
    expect(records[1].message).toBe(long);
  });

  it('counts rate-limit-suppressed events too', () => {
    let clock = 0;
    const notify = vi.fn();
    const sink = createFileErrorSink({
      dir: tmpDir('error-count-suppressed'),
      pid: PID,
      notify,
      now: () => clock,
      notifyIntervalMs: 10,
    });
    sink({ severity: 'error', category: 'permission-anomaly', message: 'a' });
    clock += 5;
    sink({ severity: 'error', category: 'permission-anomaly', message: 'b' });
    clock += 20;
    sink({ severity: 'error', category: 'permission-anomaly', message: 'c' });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).toBe('c (3 occurrences)');
  });

  it('counts categories independently', () => {
    let clock = 0;
    const notify = vi.fn();
    const sink = createFileErrorSink({
      dir: tmpDir('error-count-independent'),
      pid: PID,
      notify,
      now: () => clock,
      notifyIntervalMs: 10,
    });
    sink({ severity: 'error', category: 'permission-anomaly', message: 'p1' });
    clock += 20;
    sink({ severity: 'error', category: 'consume-failed', message: 'c1' });
    clock += 20;
    sink({ severity: 'error', category: 'permission-anomaly', message: 'p2' });
    clock += 20;
    sink({ severity: 'error', category: 'consume-failed', message: 'c2' });
    expect(notify.mock.calls[2][0]).toBe('p2 (2 occurrences)');
    expect(notify.mock.calls[3][0]).toBe('c2 (2 occurrences)');
  });

  it('records notified:false and keeps the rate-limit slot when notify reports no UI (returns false)', () => {
    const dir = tmpDir('error-no-ui');
    let hasUi = false;
    const shown: string[] = [];
    const sink = createFileErrorSink({
      dir,
      pid: PID,
      notify: (message) => {
        if (!hasUi) return false;
        shown.push(message);
        return true;
      },
    });
    sink({ severity: 'error', category: 'discovery-failed', message: 'before ui' });
    hasUi = true;
    sink({ severity: 'error', category: 'discovery-failed', message: 'with ui' });
    // 2nd discovery-failed event: the notified message carries the count
    expect(shown).toEqual(['with ui (2 occurrences)']);
    expect(readRecords(dir).map((r) => r.notified)).toEqual([false, true]);
  });

  it('never notifies warnings', () => {
    const dir = tmpDir('error-warning');
    const notify = vi.fn();
    const sink = createFileErrorSink({ dir, pid: PID, notify });
    sink({ severity: 'warning', category: 'config-unknown-key', message: 'unknown key' });
    expect(notify).not.toHaveBeenCalled();
    expect(readRecords(dir)).toHaveLength(1);
    expect(readRecords(dir)[0].notified).toBe(false);
  });

  it('strips control characters and truncates the message to 200 characters', () => {
    const dir = tmpDir('error-sanitise');
    const notify = vi.fn();
    const sink = createFileErrorSink({ dir, pid: PID, notify });
    sink({
      severity: 'error',
      category: 'consume-failed',
      message: 'a\u0000b\nc\u001b[31md\u007f',
    });
    sink({ severity: 'warning', category: 'stream-ended', message: 'x'.repeat(500) });
    const records = readRecords(dir);
    expect(records[0].message).toBe('abcd');
    expect(notify).toHaveBeenCalledWith('abcd', 'error');
    expect(records[1].message).toBe('x'.repeat(200));
  });

  it('swallows write failures (dir under a regular file) and counts them', () => {
    const file = join(tmpDir('error-fail'), 'not-a-dir');
    writeFileSync(file, 'plain file');
    const stderr = vi.spyOn(process.stderr, 'write');
    const stdout = vi.spyOn(process.stdout, 'write');
    const sink = createFileErrorSink({ dir: join(file, 'logs'), pid: PID });
    expect(() =>
      sink({ severity: 'warning', category: 'stream-ended', message: 'lost' })
    ).not.toThrow();
    expect(sink.writeFailures).toBe(1);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  });

  it('never throws on a non-string message at runtime and still writes a record', () => {
    const dir = tmpDir('error-non-string');
    const sink = createFileErrorSink({ dir, pid: PID });
    expect(() =>
      sink({ severity: 'error', category: 'consume-failed', message: undefined as never })
    ).not.toThrow();
    expect(() =>
      sink({ severity: 'error', category: 'stream-ended', message: 42 as never })
    ).not.toThrow();
    expect(sink.writeFailures).toBe(0);
    expect(readRecords(dir).map((r) => r.message)).toEqual(['', '42']);
  });

  it('never throws when notify throws', () => {
    const dir = tmpDir('error-notify-throws');
    const sink = createFileErrorSink({
      dir,
      pid: PID,
      notify: () => {
        throw new Error('ui gone');
      },
    });
    expect(() =>
      sink({ severity: 'error', category: 'consume-failed', message: 'x' })
    ).not.toThrow();
    expect(readRecords(dir)[0].notified).toBe(false);
  });
});

describe('errorNameOf', () => {
  it('returns the class name, never the message', () => {
    expect(errorNameOf(new TypeError('secret'))).toBe('TypeError');
    expect(errorNameOf('secret')).toBe('string');
    expect(errorNameOf(undefined)).toBe('undefined');
    expect(errorNameOf(null)).toBe('null');
    expect(errorNameOf({ message: 'secret' })).toBe('object');
  });

  it('returns a bounded, sanitised identifier for a hostile error name (S3)', () => {
    const hostile = new Error('secret');
    hostile.name = `Boom ${'/tmp/fixture-path/with spaces '.repeat(7)}`;
    const name = errorNameOf(hostile);
    expect(name).toMatch(/^[A-Za-z0-9_$]{1,40}$/);
    expect(name).not.toContain('/');
    expect(name).not.toContain(' ');
    const empty = new Error('x');
    empty.name = '';
    expect(errorNameOf(empty)).toBe('Error');
    const symbols = new Error('x');
    symbols.name = '--- !!! ---';
    expect(errorNameOf(symbols)).toBe('Error');
  });
});

describe('errorNameOf bounds', () => {
  const named = (name: string): Error => Object.assign(new Error('synthetic'), { name });

  it('records a name that does not start with an identifier as Error', () => {
    expect(errorNameOf(named('1SyntheticError'))).toBe('Error');
    expect(errorNameOf(named(' SyntheticError'))).toBe('Error');
  });

  it('cuts a name to 40 characters', () => {
    expect(errorNameOf(named('A'.repeat(50)))).toBe('A'.repeat(40));
  });
});

describe('default sink (no sink injected)', () => {
  it('a provider batch-dropped anomaly writes no stderr and creates errors-<pid>.jsonl under HOME with debug:false', () => {
    const home = tmpDir('error-default-home');
    vi.stubEnv('HOME', home);
    const stderr = vi.spyOn(process.stderr, 'write');
    const provider = new MistralProvider({ config: { ...CONFIG, debug: false }, cwd: home });
    // no live turn of the scope: the batch is dropped as an anomaly (same
    // private path the provider tests reach through a cast)
    (provider as unknown as { onBatch(scope: unknown, calls: unknown[]): void }).onBatch({}, [
      { callId: 'c1', piToolName: 'echo', args: { text: 'secret-arg' } },
    ]);
    expect(stderr).not.toHaveBeenCalled();
    const dir = join(home, '.pi', 'agent', 'logs', 'mistral-bridge');
    expect(readdirSync(dir)).toEqual([errorLogFileName()]);
    const records = readRecords(dir, process.pid);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      severity: 'warning',
      category: 'batch-dropped',
      counters: { calls: 1 },
      notified: false,
    });
    expect(JSON.stringify(records[0])).not.toContain('secret-arg');
  });
});

describe('static guard: no stderr, stdout or console on the runtime path', () => {
  const srcDir = fileURLToPath(new URL('../src/', import.meta.url));
  const srcFiles = readdirSync(srcDir, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.ts'));

  // ADR-0025, ADR-0037: the one stdout writer is for user-invoked command output only (src/command-output.ts)
  const STDOUT_WRITERS = new Set(['command-output.ts']);

  it.each(['process.stderr', 'process.stdout', 'console.'])('src/ contains no %s', (needle) => {
    const offenders = srcFiles.filter(
      (file) =>
        !(needle === 'process.stdout' && STDOUT_WRITERS.has(file)) &&
        readFileSync(join(srcDir, file), 'utf8').includes(needle)
    );
    expect(offenders).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('existing log file permissions (S1)', () => {
  it('tightens an existing 0644 log file to 0600 when the bridge appends to it', () => {
    const dir = tmpDir('perms-existing');
    const path = join(dir, errorLogFileName(PID));
    writeFileSync(path, 'old line\n', { mode: 0o644 });
    chmodSync(path, 0o644); // independent of the umask
    appendLogLine(path, 'new line');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe('old line\nnew line\n');
  });
});

describe.skipIf(process.platform === 'win32')('error log file permissions (F6)', () => {
  it('creates a new log directory 0700 and errors-<pid>.jsonl 0600 even under a permissive umask', () => {
    const previousUmask = process.umask(0o022);
    try {
      const dir = join(tmpDir('perms'), 'logs', 'mistral-bridge');
      const sink = createFileErrorSink({ dir, pid: PID });
      sink({ severity: 'warning', category: 'config-unknown-key', message: 'synthetic' });
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, errorLogFileName(PID))).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
    }
  });
});

describe('release review: stored error messages are redacted (ADR-0013, ADR-0025)', () => {
  it.each([
    ['a tab', '\t'],
    ['a newline', '\n'],
    ['a CRLF', '\r\n'],
    ['a vertical tab', '\u000b'],
    ['a NUL', '\u0000'],
    ['a C1 next-line', '\u0085'],
  ])('redacts a Bearer token separated by %s', (_separator, control) => {
    const stored = sanitiseMessage(`got Bearer${control}abc123`);

    expect(stored).not.toContain('abc123');
    expect(stored).toBe('got Bearer <redacted>');
  });

  it.each([
    ['lower-case bearer and a tab', 'got bearer\tabc123'],
    ['upper-case BEARER and a NUL', 'got BEARER\u0000abc123'],
    ['Bearer, a space and a NUL', 'got Bearer \u0000abc123'],
    ['Bearer, a CRLF and a space', 'got Bearer\r\n abc123'],
    ['token= and a tab', 'got token=\tabc123'],
  ])('redacts a value behind %s', (_shape, message) => {
    const stored = sanitiseMessage(message);

    expect(stored).not.toContain('abc123');
    expect(stored).toContain('<redacted>');
  });

  it.each([
    ['a tab', '\t'],
    ['a newline', '\n'],
    ['a CRLF', '\r\n'],
    ['a NUL', '\u0000'],
    ['a C1 next-line', '\u0085'],
  ])('leaves no part of a secret split by %s', (_separator, control) => {
    expect(sanitiseMessage(`got token=abc${control}def123`)).toBe('got token=<redacted>');
    expect(sanitiseMessage(`got Bearer abc${control}def123`)).toBe('got Bearer <redacted>');
    expect(sanitiseMessage(`got Bearer\tabc${control}def123`)).toBe('got Bearer <redacted>');
  });

  it.each([
    ['token=', 'token=abc\u001b[31mdef123'],
    ['password=', 'password=abc\u001b[0mdef123'],
    ['api_key=', 'api_key=abc\u001b]0;title\u0007def123'],
    ['a C1 sequence introducer', 'token=abc\u009b31mdef123'],
    ['Bearer and a space', 'got Bearer \u001b[31mdef123'],
    ['Bearer inside the token', 'got Bearer abc\u001b[31mdef123'],
  ])('leaves no part of a value with an ANSI sequence after %s', (_shape, message) => {
    const stored = sanitiseMessage(message);

    expect(stored).not.toContain('def123');
    expect(stored).toContain('<redacted>');
  });

  it('redacts an environment-style credential assignment before it is stored', () => {
    const stored = sanitiseMessage('config MISTRAL_API_KEY=abc123secretvalue rejected');
    expect(stored).not.toContain('abc123secretvalue');
    expect(stored).toContain('<redacted>');
  });

  it('redacts a quoted JSON credential value before it is stored', () => {
    const stored = sanitiseMessage('reply {"api_key": "abc123secretvalue"}');
    expect(stored).not.toContain('abc123secretvalue');
  });
});
