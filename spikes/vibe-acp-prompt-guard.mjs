#!/usr/bin/env node
/**
 * Spike (throwaway, not shipped, AGENTS.md §4): a stdio pass-through to
 * `vibe-acp`, used as `vibeAcpPath` by release-0-6-0-integration-run.ts. It
 * forwards every line unchanged, except that a `session/prompt` is dropped
 * (and the child killed) unless all of these hold:
 *   - the driver currently allows it (control.json in MB_GUARD_DIR),
 *   - the persistent ledger (MB_GUARD_LEDGER) is below the hard maximum,
 *   - the process and its ACP session run the expected model,
 *   - it is not the bridge's dead-turn corrective prompt (ADR-0010).
 * With `hold` set in control.json a prompt that is only not allowed yet is
 * dropped without killing the child, so that the driver can rehearse killing it
 * under a running prompt. A child ended by a signal ends the guard with the same
 * signal, so the bridge sees the real exit.
 * It records counts and process ids only, never message content.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const MAX_PROMPTS = 3;
const MODEL = 'mistral-vibe-cli-latest';
const ALIAS = 'mistral-medium-3.5';

const dir = process.env.MB_GUARD_DIR;
const ledger = process.env.MB_GUARD_LEDGER;
if (!dir || !ledger) throw new Error('MB_GUARD_DIR and MB_GUARD_LEDGER are required');

const record = (entry) =>
  appendFileSync(join(dir, 'guard.jsonl'), JSON.stringify({ pid: process.pid, ...entry }) + '\n');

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

/** API model id each ACP session reports as current. */
const sessionModels = new Map();

function noteModel(sessionId, configOptions) {
  const option = configOptions?.find((o) => o.id === 'model');
  if (!option) return;
  const chosen = option.options?.find((o) => o.value === option.currentValue);
  sessionModels.set(sessionId, { alias: option.currentValue, apiId: chosen?.description });
}

child.stdout.pipe(process.stdout);
onLines(child.stdout, (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.result?.sessionId) {
    noteModel(message.result.sessionId, message.result.configOptions);
  }
  const update = message.params?.update;
  if (update?.sessionUpdate === 'config_option_update') {
    noteModel(message.params.sessionId, update.configOptions);
  }
});

function readControl() {
  const controlFile = join(dir, 'control.json');
  return existsSync(controlFile) ? JSON.parse(readFileSync(controlFile, 'utf8')) : { allowed: 0 };
}

function refusal(message) {
  const { allowed } = readControl();
  const used = existsSync(ledger) ? JSON.parse(readFileSync(ledger, 'utf8')).used : 0;
  const forwardedThisRun = existsSync(join(dir, 'forwarded'))
    ? readFileSync(join(dir, 'forwarded'), 'utf8').length
    : 0;
  const text = (message.params?.prompt ?? []).map((part) => part.text ?? '').join('');
  const model = sessionModels.get(message.params?.sessionId);
  if (text.startsWith('Your last reply contained tool calls written as plain text')) {
    return { reason: 'dead-turn-corrective', chars: text.length };
  }
  if (process.env.VIBE_ACTIVE_MODEL !== ALIAS || model?.alias !== ALIAS || model.apiId !== MODEL) {
    return { reason: 'unexpected-model', chars: text.length, model: model ?? null };
  }
  if (used >= MAX_PROMPTS) return { reason: 'budget-exhausted', chars: text.length };
  if (forwardedThisRun >= allowed) return { reason: 'not-allowed', chars: text.length };
  // reserved before the send: a failed prompt counts
  writeFileSync(ledger, JSON.stringify({ used: used + 1 }));
  appendFileSync(join(dir, 'forwarded'), '.');
  record({ event: 'forwarded', chars: text.length, ledgerUsed: used + 1 });
  return null;
}

onLines(process.stdin, (line) => {
  let message = null;
  try {
    message = JSON.parse(line);
  } catch {
    // not JSON: passed on unchanged
  }
  if (message?.method === 'session/prompt') {
    const refused = refusal(message);
    if (refused) {
      const held = refused.reason === 'not-allowed' && readControl().hold === true;
      record({ event: 'blocked', ...refused, held });
      if (!held) child.kill('SIGKILL');
      return;
    }
  }
  child.stdin.write(line + '\n');
});
process.stdin.on('end', () => child.stdin.end());
