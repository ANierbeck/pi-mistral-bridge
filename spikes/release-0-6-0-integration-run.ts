/**
 * Spike (throwaway, not shipped, AGENTS.md §4): release 0.6.0 black-box run
 * through a real Pi (RPC mode) and the real vibe-acp, with only the built
 * bridge extension loaded, in a temporary agent dir and working dir.
 * Prompt 1 resumes a synthetic ~300,000-character session (rebuild), prompt 2
 * follows up in the same session (delta). The budget is enforced by
 * vibe-acp-prompt-guard.mjs (at most 3 prompts in total, kept in
 * spikes/out/); Pi auto-compaction, auto-retry and cache warming are off.
 * Owner-approved 2026-12-26. All history and markers are synthetic.
 *
 *   MB_EXTENSION=<bridge>/dist/index.js npx tsx spikes/release-0-6-0-integration-run.ts dry
 *   MB_EXTENSION=... MISTRAL_BRIDGE_IT=1 npx tsx spikes/release-0-6-0-integration-run.ts real
 *
 * `dry` sends nothing to the model: the guard drops the first prompt, which
 * still shows what the bridge would have sent. The temporary directory is
 * printed and left for inspection; delete it afterwards (the debug logs hold
 * the full synthetic prompts).
 */
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const MODEL = 'mistral-vibe-cli-latest';
const PROVIDER = 'mistral-bridge';
const MARKER = 'QUILLONADE-4827';
const HISTORY_CHARS = 300_000;
const HISTORY_MESSAGES = 12;
const TIMEOUT_MS = 10 * 60_000;
const PROMPTS = [
  'What is the archive keyword stated in the very first message of this conversation? Do not use any tool. Reply with the keyword only.',
  'Do not use any tool. Reply with the same keyword again, in lower case, and nothing else.',
];

const mode = process.argv[2];
const here = dirname(fileURLToPath(import.meta.url));
const ledger = join(here, 'out', 'prompt-count-release-0-6-0.json');

type Json = Record<string, any>;

const WORDS = (
  'account adapter archive balance batch bridge buffer builder cache channel client cluster ' +
  'column command config connect context counter cursor daemon deploy device digest document ' +
  'driver engine entry event export factory feature filter folder format gateway handler header ' +
  'health index inventory invoice journal kernel ledger library limit listener loader locale ' +
  'manager mapper message metric module monitor network notice object order output package ' +
  'parser payment pipeline planner policy portal printer process profile project provider queue'
).split(' ');

let seed = 20261226;
function random(limit: number): number {
  seed = (seed * 48271) % 2147483647;
  return seed % limit;
}
const word = (): string => WORDS[random(WORDS.length)] as string;

function filler(chars: number): string {
  let text = '';
  while (text.length < chars) {
    text += `Note ${random(100_000)}: the ${word()} ${word()} should ${word()} the ${word()} before the ${word()} is checked, so that the ${word()} ${word()} stays consistent.\n`;
  }
  return text.slice(0, chars);
}

function writeSession(file: string, cwd: string): number {
  const at = (i: number): string => new Date(Date.UTC(2026, 0, 1, 12, 0, i)).toISOString();
  const lines: Json[] = [
    { type: 'session', version: 3, id: crypto.randomUUID(), timestamp: at(0), cwd },
  ];
  let chars = 0;
  let parentId: string | null = null;
  for (let i = 0; i < HISTORY_MESSAGES; i++) {
    const body = filler(Math.ceil(HISTORY_CHARS / HISTORY_MESSAGES));
    const text = i === 0 ? `The archive keyword is ${MARKER}. Remember it.\n\n${body}` : body;
    chars += text.length;
    const timestamp = Date.parse(at(i + 1));
    const message =
      i % 2 === 0
        ? { role: 'user', content: text, timestamp }
        : {
            role: 'assistant',
            content: [{ type: 'text', text }],
            api: 'pi-mistral-bridge-acp',
            provider: PROVIDER,
            model: MODEL,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp,
          };
    const id = (0x10000000 + i).toString(16);
    lines.push({ type: 'message', id, parentId, timestamp: at(i + 1), message });
    parentId = id;
  }
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return chars;
}

const readJsonl = (file: string): Json[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as Json)
    : [];

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Counts, Vibe's counters and response usage from the bridge's ACP debug logs. */
function debugLogFacts(logDir: string): Json {
  const prompts: Json[] = [];
  let promptLines = 0;
  for (const name of existsSync(logDir) ? readdirSync(logDir).sort() : []) {
    if (!name.endsWith('.jsonl') || name.startsWith('errors') || name.startsWith('mcp')) continue;
    const open = new Map<unknown, Json>();
    let current: Json | undefined;
    let size: number | undefined;
    for (const line of readJsonl(join(logDir, name))) {
      const message = line.message as Json;
      const update = message?.params?.update as Json | undefined;
      if (line.direction === 'client->agent' && message.method === 'session/prompt') {
        promptLines += 1;
        current = {
          log: name.replace(/-\d+(-\d+)?\.jsonl$/, ''),
          sentAt: line.t,
          promptChars: (message.params.prompt as Array<{ text?: string }>)
            .map((p) => p.text ?? '')
            .join('').length,
          usageUpdates: 0,
          compaction: false,
        };
        prompts.push(current);
        open.set(message.id, current);
      } else if (update?.sessionUpdate === 'usage_update') {
        size = update.size as number;
        if (current) {
          current.usageUpdates += 1;
          current.lastCounters = update._meta;
          current.lastUsed = update.used;
          current.size = size;
        }
      } else if (current && update?.sessionUpdate === 'tool_call') {
        if (/compact/i.test(String(update.title))) current.compaction = true;
        (current.toolCalls ??= []).push(String(update.title).slice(0, 60));
      } else if (line.direction === 'agent->client' && open.has(message.id) && !message.method) {
        const prompt = open.get(message.id)!;
        prompt.stopReason = message.result?.stopReason;
        prompt.responseUsage = message.result?.usage;
        prompt.error = message.error?.code;
        prompt.ms = Date.parse(line.t as string) - Date.parse(prompt.sentAt as string);
      }
    }
  }
  return { sessionPromptLines: promptLines, prompts };
}

async function main(): Promise<void> {
  if (mode !== 'dry' && mode !== 'real') throw new Error('usage: dry|real');
  if (mode === 'real' && process.env.MISTRAL_BRIDGE_IT !== '1') {
    throw new Error('refusing to run: needs MISTRAL_BRIDGE_IT=1 (AGENTS.md §4)');
  }
  const extension = process.env.MB_EXTENSION;
  if (!extension || !existsSync(extension)) throw new Error('MB_EXTENSION must name dist/index.js');
  mkdirSync(join(here, 'out'), { recursive: true });
  const usedBefore = existsSync(ledger) ? (JSON.parse(readFileSync(ledger, 'utf8')).used as number) : 0;

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mb-release-run-')));
  const [agentDir, cwd, guardDir, sessionDir] = ['agent', 'work', 'guard', 'sessions'].map((n) => {
    const dir = join(base, n);
    mkdirSync(dir);
    return dir;
  }) as [string, string, string, string];
  console.log(`BASE ${base}`);
  const guard = join(here, 'vibe-acp-prompt-guard.mjs');
  chmodSync(guard, 0o755);
  writeFileSync(
    join(agentDir, 'settings.json'),
    JSON.stringify({
      compaction: { enabled: false },
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      cacheWarming: 'off',
      defaultThinkingLevel: 'off',
      defaultProjectTrust: 'never',
    })
  );
  writeFileSync(
    join(agentDir, 'mistral-bridge.json'),
    JSON.stringify({ debug: true, vibeAcpPath: guard, askVibe: { enabled: false } })
  );
  const sessionFile = join(sessionDir, 'synthetic.jsonl');
  const historyChars = writeSession(sessionFile, cwd);
  const allow = (allowed: number): void =>
    writeFileSync(join(guardDir, 'control.json'), JSON.stringify({ allowed }));
  allow(0);

  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('PI_') && k !== 'NODE_OPTIONS')
  );
  Object.assign(env, {
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: '1',
    PI_TELEMETRY: '0',
    MB_GUARD_DIR: guardDir,
    MB_GUARD_LEDGER: ledger,
  });
  const pi = spawn(
    'pi',
    [
      '--mode', 'rpc',
      '--no-extensions', '-e', extension,
      '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve',
      '--no-tools',
      '--model', `${PROVIDER}/${MODEL}`,
      '--session', sessionFile,
      '--session-dir', sessionDir,
    ],
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  const exited = new Promise<number | null>((resolve) => pi.on('exit', resolve));
  const events: Record<string, number> = {};
  const notices: string[] = [];
  const stderr: string[] = [];
  pi.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
  const waiting = new Map<string, (value: Json) => void>();
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  const write = (record: Json): void => void pi.stdin.write(JSON.stringify(record) + '\n');
  pi.stdout.on('data', (chunk: Buffer) => {
    buffered += decoder.write(chunk);
    const lines = buffered.split('\n');
    buffered = lines.pop() as string;
    for (const line of lines) {
      if (line.trim() === '') continue;
      const record = JSON.parse(line) as Json;
      events[record.type] = (events[record.type] ?? 0) + 1;
      if (record.type === 'response') waiting.get(record.id)?.(record);
      else if (record.type === 'agent_settled') waiting.get('settled')?.(record);
      else if (record.type === 'extension_ui_request') {
        if (record.method === 'notify') notices.push(String(record.message).slice(0, 300));
        else write({ type: 'extension_ui_response', id: record.id, cancelled: true });
      }
    }
  });
  const await_ = (key: string, ms: number): Promise<Json> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${key}`)), ms);
      waiting.set(key, (value) => {
        clearTimeout(timer);
        waiting.delete(key);
        resolve(value);
      });
    });
  let nextId = 0;
  const command = async (record: Json): Promise<Json> => {
    const id = `c${++nextId}`;
    const response = await_(id, 120_000);
    write({ id, ...record });
    const result = await response;
    if (!result.success) throw new Error(`${record.type} failed: ${result.error}`);
    return (result.data ?? {}) as Json;
  };
  const bridgeMessages = (): Json[] =>
    readJsonl(sessionFile)
      .filter((e) => e.type === 'message' && e.message.role === 'assistant')
      .slice(HISTORY_MESSAGES / 2)
      .map((e) => e.message as Json);

  const forwarded = (): number =>
    readJsonl(join(guardDir, 'guard.jsonl')).filter((e) => e.event === 'forwarded').length;
  const report = (message: Json): Json => {
    const reply = (message.content as Json[])
      .filter((c) => c.type === 'text')
      .map((c) => c.text as string)
      .join('');
    return {
      provider: message.provider,
      model: message.model,
      stopReason: message.stopReason,
      errorMessage: message.errorMessage,
      usage: message.usage,
      diagnostics: message.diagnostics,
      replyChars: reply.length,
      reply: reply.slice(0, 120),
      replyHasMarker: reply.toUpperCase().includes(MARKER),
    };
  };

  try {
    const models = (await command({ type: 'get_available_models' })).models as Json[];
    await command({ type: 'set_auto_compaction', enabled: false });
    await command({ type: 'set_auto_retry', enabled: false });
    const state = await command({ type: 'get_state' });
    const preflight = {
      mode,
      historyChars,
      ledgerBefore: usedBefore,
      providers: [...new Set(models.map((m) => m.provider as string))],
      bridgeModels: models
        .filter((m) => m.provider === PROVIDER)
        .map((m) => ({ id: m.id, contextWindow: m.contextWindow })),
      model: { provider: state.model?.provider, id: state.model?.id, api: state.model?.api },
      thinkingLevel: state.thinkingLevel,
      autoCompactionEnabled: state.autoCompactionEnabled,
      messageCount: state.messageCount,
    };
    console.log('PREFLIGHT ' + JSON.stringify(preflight));
    if (
      preflight.model.provider !== PROVIDER ||
      preflight.model.id !== MODEL ||
      preflight.autoCompactionEnabled !== false ||
      preflight.messageCount !== HISTORY_MESSAGES
    ) {
      throw new Error('STOP: preflight failed; nothing was sent');
    }

    const turns = mode === 'dry' ? 1 : PROMPTS.length;
    for (let turn = 0; turn < turns; turn++) {
      allow(mode === 'dry' ? 0 : turn + 1);
      const settled = await_('settled', TIMEOUT_MS);
      await command({ type: 'prompt', message: PROMPTS[turn] });
      await settled;
      const messages = bridgeMessages();
      const message = messages.at(-1) as Json;
      const result = report(message);
      console.log(`TURN ${turn + 1} ` + JSON.stringify(result));
      if (mode === 'dry') break;
      const details = (message.diagnostics as Json[] | undefined)?.find(
        (d) => d.type === 'mistral-bridge.request'
      )?.details as Json | undefined;
      if (
        messages.length !== turn + 1 ||
        forwarded() !== turn + 1 ||
        message.stopReason !== 'stop' ||
        details?.flow !== (turn === 0 ? 'rebuild' : 'delta') ||
        !result.replyHasMarker
      ) {
        throw new Error(`STOP: turn ${turn + 1} is not as expected; no further prompt`);
      }
    }
    console.log('STATS ' + JSON.stringify((await command({ type: 'get_session_stats' })).tokens));
  } finally {
    allow(0);
    pi.stdin.end();
    const killer = setTimeout(() => pi.kill('SIGKILL'), 30_000);
    const code = await exited;
    clearTimeout(killer);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const guardLog = readJsonl(join(guardDir, 'guard.jsonl'));
    const pids = guardLog
      .filter((e) => e.event === 'start')
      .flatMap((e) => [e.pid as number, e.childPid as number]);
    const logDir = join(agentDir, 'logs', 'mistral-bridge');
    console.log('DEBUGLOG ' + JSON.stringify(debugLogFacts(logDir)));
    console.log(
      'END ' +
        JSON.stringify({
          piExitCode: code,
          events,
          notices,
          stderr: stderr.join('').slice(0, 600),
          errorRecords: (existsSync(logDir) ? readdirSync(logDir) : [])
            .filter((n) => n.startsWith('errors'))
            .flatMap((n) => readJsonl(join(logDir, n)))
            .map((e) => ({ severity: e.severity, category: e.category, message: e.message })),
          guardForwarded: guardLog.filter((e) => e.event === 'forwarded'),
          guardBlocked: guardLog.filter((e) => e.event === 'blocked'),
          vibeProcessesStarted: pids.length / 2,
          processesStillAlive: pids.filter(isAlive).length,
          ledgerAfter: existsSync(ledger) ? JSON.parse(readFileSync(ledger, 'utf8')).used : 0,
        })
    );
  }
}

main().catch((error: unknown) => {
  console.error('SPIKE ERROR:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
