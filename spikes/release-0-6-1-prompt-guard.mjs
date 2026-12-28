#!/usr/bin/env node
/**
 * Spike (throwaway, not shipped, AGENTS.md §4): a stdio pass-through to
 * `vibe-acp`, used as `vibeAcpPath` by release-0-6-1-integration-run.ts. It is
 * the hard limit of that run: a `session/prompt` reaches vibe-acp only if all
 * of these hold, and is answered with a JSON-RPC error otherwise:
 *   - the process and its ACP session run the expected model,
 *   - the persistent ledger (MB_GUARD_LEDGER) is below MAX_PROMPTS,
 *   - MB_GUARD_DRY is not set,
 *   - the driver currently allows it (control.json in MB_GUARD_DIR),
 *   - the bridge's dead-turn corrective prompt (ADR-0010) only while the driver
 *     expects one, and only once per run.
 * A missing or unreadable control.json or a damaged ledger refuses. It records
 * methods, counts, sizes, booleans, tool names, model ids and process ids only,
 * never message content.
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

/** Owner-approved budget of the 0.6.1 run, over all reruns. */
const MAX_PROMPTS = 10;
const MODEL = 'mistral-large-4-0';
const CORRECTIVE_PREFIX = 'Your last reply contained tool calls written as plain text';

const dir = process.env.MB_GUARD_DIR;
const ledger = process.env.MB_GUARD_LEDGER;
if (!dir || !ledger) throw new Error('MB_GUARD_DIR and MB_GUARD_LEDGER are required');
const guardLog = join(dir, 'guard.jsonl');

const record = (entry) =>
  appendFileSync(guardLog, JSON.stringify({ pid: process.pid, ...entry }) + '\n');

const child = spawn('vibe-acp', process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] });
record({ event: 'start', childPid: child.pid });
child.stdin.on('error', () => {});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => {
  record({ event: 'exit', childPid: child.pid, code, signal });
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  process.exitCode = code ?? 1;
  process.stdin.destroy();
});

/** Splits on LF only (node:readline would also split inside JSON strings). */
function onLines(stream, onLine) {
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  stream.on('data', (chunk) => {
    buffered += decoder.write(chunk);
    const lines = buffered.split('\n');
    buffered = lines.pop();
    for (const line of lines) onLine(line);
  });
}

const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/** The model each ACP session reports as current. */
const sessionModels = new Map();

function noteModel(sessionId, configOptions) {
  const option = configOptions?.find((o) => o.id === 'model');
  if (!option) return;
  const chosen = option.options?.find((o) => o.value === option.currentValue);
  sessionModels.set(sessionId, {
    alias: option.currentValue,
    apiId: chosen?.description || option.currentValue,
  });
}

// forwarded line by line, so that a refusal reply never splits a line of the child
onLines(child.stdout, (line) => {
  const message = parse(line);
  if (message?.result?.sessionId) {
    noteModel(message.result.sessionId, message.result.configOptions);
  }
  const update = message?.params?.update;
  if (update?.sessionUpdate === 'config_option_update') {
    noteModel(message.params.sessionId, update.configOptions);
  }
  process.stdout.write(line + '\n');
});

/** Null without a readable control file: nothing is allowed then. */
function readControl() {
  const controlFile = join(dir, 'control.json');
  return existsSync(controlFile) ? parse(readFileSync(controlFile, 'utf8')) : null;
}

const forwardedRecords = () =>
  readFileSync(guardLog, 'utf8')
    .split('\n')
    .map(parse)
    .filter((e) => e?.event === 'forwarded');

/** Counts the prompt in the ledger before it is sent: a failed prompt counts too. */
function reserve(allow) {
  const lock = `${ledger}.lock`;
  try {
    mkdirSync(lock);
  } catch {
    return { reason: 'ledger-locked' };
  }
  try {
    const used = existsSync(ledger) ? parse(readFileSync(ledger, 'utf8'))?.used : 0;
    if (!Number.isInteger(used) || used < 0) return { reason: 'ledger-invalid' };
    if (used >= MAX_PROMPTS) return { reason: 'budget-exhausted' };
    const refused = allow();
    if (refused) return { reason: refused };
    writeFileSync(ledger, JSON.stringify({ used: used + 1 }));
    return { used: used + 1 };
  } finally {
    rmdirSync(lock);
  }
}

/** What the run checks on the wire: sizes, booleans and tool names, no content. */
function wireFacts(message) {
  const text = (message.params?.prompt ?? []).map((part) => part.text ?? '').join('');
  const markers = readControl()?.markers ?? {};
  return {
    chars: text.length,
    corrective: text.startsWith(CORRECTIVE_PREFIX),
    contains: Object.fromEntries(
      Object.entries(markers).map(([name, marker]) => [name, text.includes(marker)])
    ),
    bridgeRecordLines: text.match(/^\[bridge record\]$/gm)?.length ?? 0,
    // the signature lines of the tool guide (ADR-0023); the fixed guidance also
    // names tools that this session does not serve
    listedTools: [...text.matchAll(/^- `tools\.[^(`]*?\b(pi__[A-Za-z0-9_]+)\(/gm)].map((m) => m[1]),
  };
}

/** Returns true when the prompt may be written to vibe-acp. */
function admit(message) {
  const facts = wireFacts(message);
  const model = sessionModels.get(message.params?.sessionId) ?? null;
  const expectedModel =
    model !== null && model.apiId === MODEL && process.env.VIBE_ACTIVE_MODEL === model.alias;
  const outcome = !expectedModel
    ? { reason: 'unexpected-model' }
    : reserve(() => {
        if (process.env.MB_GUARD_DRY === '1') return 'dry-run';
        const control = readControl();
        const forwarded = forwardedRecords();
        if (facts.corrective && control?.corrective !== true) return 'corrective-not-expected';
        if (facts.corrective && forwarded.some((e) => e.corrective)) return 'second-corrective';
        if (!(forwarded.length < control?.allowed)) return 'not-allowed';
        return null;
      });
  if (outcome.reason) {
    record({ event: 'blocked', reason: outcome.reason, model, ...facts });
    return false;
  }
  record({ event: 'forwarded', ledgerUsed: outcome.used, model, ...facts });
  return true;
}

onLines(process.stdin, (line) => {
  const message = parse(line);
  // anything that is not one JSON-RPC object (a batch could hide a prompt) is dropped
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    record({ event: 'dropped-unparsed', chars: line.length });
    return;
  }
  if (message.method === 'session/prompt' && !admit(message)) {
    const reason = 'refused by the prompt guard';
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: reason } }) +
        '\n'
    );
    return;
  }
  if (message.method) record({ event: 'to-child', method: message.method });
  child.stdin.write(line + '\n');
});
process.stdin.on('end', () => child.stdin.end());
