/**
 * Throwaway measurement (spike, not shipped): which usage_update.size values
 * vibe-acp reports around session/new. NEVER sends session/prompt: the child's
 * stdin forwards only `initialize` and `session/new`; anything else kills the
 * child. A ledger caps real spawns at 3.
 *
 *   npx tsx spikes/probe-usage-size.ts dry                       # fake agent, checks the guard
 *   npx tsx spikes/probe-usage-size.ts real <label> <alias|default> [thinkingLevel]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  VibeProcessPool,
  type SpawnChildFn,
  type VibeChildProcess,
} from '../src/acp-client.ts';
import { loadConfig } from '../src/config.ts';
import { safeDiagnosticText } from '../src/diagnostic-text.ts';
import { createMcpBridge } from '../src/mcp-bridge.ts';
import { thinkingLevelMapFor } from '../src/models.ts';
import { sessionMcpServerName } from '../src/vibe-protocol.ts';
import { makeFakeSpawn } from '../test/helpers/fake-acp-agent.ts';

const MODEL = 'mistral-vibe-cli-latest';
const MAX_REAL_SPAWNS = 3;
const LISTEN_MS = 30_000;
const ALLOWED_METHODS = new Set(['initialize', 'session/new']);

// ledger and results go to the temp dir, never into the repo
const here = join(tmpdir(), 'probe-usage-size');
mkdirSync(here, { recursive: true });
const ledgerFile = join(here, 'ledger.json');
const [mode, label = 'dry', aliasArg = 'mistral-medium-3.5', level] = process.argv.slice(2);
if (mode !== 'dry' && mode !== 'real') throw new Error('usage: probe-usage-size.ts dry | real <label> <alias|default> [level]');
const alias = aliasArg === 'default' ? undefined : aliasArg;

const scrub = (text: string): string => safeDiagnosticText(text).split(homedir()).join('<home>');

type Row = Record<string, unknown>;
const timeline: Row[] = [];
const outgoing: string[] = [];
const refused: string[] = [];
const stderrLines: string[] = [];
let sessionNewSentAt = 0;
let sessionNewId: unknown;
let initializeId: unknown;
let responseAt = 0;
let childEnv: Record<string, string> = {};

const now = (): number => (sessionNewSentAt ? Date.now() - sessionNewSentAt : NaN);

function modelView(configOptions: any[] | undefined): Row | undefined {
  const option = configOptions?.find((o) => o.id === 'model');
  if (!option) return undefined;
  const chosen = option.options.find((o: any) => o.value === option.currentValue);
  const target = option.options.find((o: any) => o.description === MODEL);
  const thinking = configOptions?.find((o) => o.id === 'thinking');
  return {
    current: option.currentValue,
    currentApiId: chosen?.description,
    targetAlias: target?.value,
    targetThinkingLevels: target?._meta?.thinking_levels,
    currentThinking: thinking?.currentValue,
    offeredAliases: option.options.map((o: any) => o.value),
  };
}

function observeIncoming(line: string): void {
  let message: any;
  try {
    message = JSON.parse(line);
  } catch {
    timeline.push({ ms: now(), type: 'non-json line', bytes: line.length });
    return;
  }
  const row: Row = { ms: now(), at: Date.now() };
  if (message.method === undefined) {
    row.type =
      message.id === sessionNewId
        ? 'response session/new'
        : message.id === initializeId
          ? 'response initialize'
          : 'response (other)';
    if (message.id === sessionNewId) {
      responseAt = Date.now();
      row.model = modelView(message.result?.configOptions);
    }
    if (message.error) row.error = scrub(JSON.stringify(message.error)).slice(0, 400);
  } else {
    const update = message.params?.update;
    row.type = update ? `${message.method} ${update.sessionUpdate}` : message.method;
    if (update?.sessionUpdate === 'usage_update') {
      row.size = update.size;
      row.used = update.used;
      row.steps = update._meta?.steps;
    }
    if (update?.sessionUpdate === 'config_option_update') row.model = modelView(update.configOptions);
    if (!update) row.params = scrub(JSON.stringify(message.params ?? null)).slice(0, 200);
  }
  timeline.push(row);
}

function lineReader(onLine: (line: string) => void): (chunk: Buffer) => void {
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  return (chunk) => {
    buffered += decoder.write(chunk);
    let end: number;
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line.trim() !== '') onLine(line);
    }
  };
}

const children: VibeChildProcess[] = [];

function guarded(inner: SpawnChildFn): SpawnChildFn {
  return (command, args, env, cwd) => {
    if (mode === 'real') {
      const used = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')).spawns : 0;
      if (used >= MAX_REAL_SPAWNS) throw new Error('spawn budget exhausted');
      writeFileSync(ledgerFile, JSON.stringify({ spawns: used + 1 }));
    }
    childEnv = Object.fromEntries(
      Object.entries(env)
        .filter(([key]) => key.startsWith('VIBE_'))
        .map(([key, value]) => [key, key === 'VIBE_HOME' ? '(inherited, set)' : String(value)])
    );
    const child = inner(command, args, env, cwd);
    children.push(child);
    const stdin = child.stdin!;
    stdin.on('error', () => {});
    child.stderr?.on(
      'data',
      lineReader((line) => {
        if (/catalog|model|compact|threshold|context|error|warn/i.test(line) && stderrLines.length < 40) {
          stderrLines.push(`${now()} ms: ${scrub(line).slice(0, 300)}`);
        }
      })
    );
    const read = lineReader(observeIncoming);
    const stdout = new Transform({
      transform(chunk: Buffer, _encoding, done): void {
        read(chunk);
        done(null, chunk);
      },
    });
    child.stdout!.pipe(stdout);
    const forward = lineReader((line) => {
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        refused.push('non-json');
        child.kill('SIGKILL');
        return;
      }
      if (!ALLOWED_METHODS.has(message.method)) {
        refused.push(String(message.method));
        child.kill('SIGKILL');
        return;
      }
      outgoing.push(message.method);
      if (message.method === 'initialize') initializeId = message.id;
      if (message.method === 'session/new') {
        sessionNewId = message.id;
        sessionNewSentAt = Date.now();
      }
      stdin.write(line + '\n');
    });
    const guardedStdin = new Transform({
      transform(chunk: Buffer, _encoding, done): void {
        forward(chunk);
        done();
      },
      flush(done): void {
        stdin.end();
        done();
      },
    });
    guardedStdin.resume();
    return new Proxy(child, {
      get(target, property): unknown {
        if (property === 'stdin') return guardedStdin;
        if (property === 'stdout') return stdout;
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
}

const realSpawn: SpawnChildFn = (command, args, env, cwd) =>
  spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd }) as unknown as VibeChildProcess;

const fake = mode === 'dry' ? makeFakeSpawn({}) : undefined;
const spawnChild = guarded(fake ? fake.spawnChild : realSpawn);

const cwd = mkdtempSync(join(tmpdir(), 'probe-size-cwd-'));
const logDir = mkdtempSync(join(tmpdir(), 'probe-size-logs-'));
const config = { ...loadConfig(cwd), debug: false };

// same resources and order as MistralProvider.createResources / startRebuild
const bridge = await createMcpBridge({ toolPreTimeoutMs: config.toolPreTimeoutMs });
await bridge.closeDefaultScope();
const pool = new VibeProcessPool({
  vibeAcpPath: config.vibeAcpPath,
  processIdleTimeoutMs: config.processIdleTimeoutMs,
  abortWatchdogMs: config.abortWatchdogMs,
  debug: false,
  // discovery (src/models.ts discoverModels) has no MCP server
  mcpServer: alias ? { name: bridge.serverName, url: bridge.url, token: bridge.token } : undefined,
  providerReadAllowlist: {
    allowed: config.providerAllowedReadPaths,
    denied: config.providerDeniedReadPaths,
  },
  cwd,
  logDir,
  spawnChild,
  onAnomaly: (event) => stderrLines.push(`anomaly ${event.category}`),
});

let failure: string | undefined;
let promptCheck: string | undefined;
try {
  const proc = await pool.get(alias, level ? { apiId: MODEL, level } : undefined);
  const scope = await bridge.openScope();
  const session = await proc.newSession({
    cwd,
    mcpServer: alias
      ? {
          name: sessionMcpServerName(bridge.serverName, scope.label),
          url: scope.url,
          token: scope.token,
        }
      : undefined,
  });
  scope.setTools([]);
  if (mode === 'dry') {
    // prove the guard: a prompt attempt must be refused and kill the child
    try {
      const prompt = session.prompt('guard check');
      await prompt.result();
      promptCheck = 'prompt resolved (guard FAILED)';
    } catch {
      promptCheck = 'prompt rejected';
    }
  } else {
    await new Promise((resolve) => setTimeout(resolve, LISTEN_MS));
  }
} catch (error) {
  failure = scrub(error instanceof Error ? error.message : String(error));
} finally {
  await pool.dispose();
  await bridge.close();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
}

const stillRunning = children.filter((c) => c.exitCode === null && c.signalCode === null);
for (const child of stillRunning) child.kill('SIGKILL');

// rows that arrived before session/new was sent get a negative offset
const rows = timeline.map(({ at, ms, ...rest }) => ({
  ms: typeof at === 'number' && sessionNewSentAt ? at - sessionNewSentAt : ms,
  ...rest,
}));
const map = thinkingLevelMapFor(
  (rows.find((r: any) => r.model)?.['model' as keyof object] as any)?.targetThinkingLevels
);
const result = {
  label,
  mode,
  alias: alias ?? '(default: no VIBE_ACTIVE_MODEL)',
  thinking: level ?? null,
  startedAt: new Date(sessionNewSentAt || Date.now()).toISOString(),
  childEnv,
  outgoing,
  refused,
  promptCheck,
  failure,
  responseMs: responseAt ? responseAt - sessionNewSentAt : null,
  bridgeThinkingMap: map,
  timeline: rows,
  stderrLines,
  childrenSpawned: children.length,
  childrenStillRunning: stillRunning.length,
};
const json = JSON.stringify(result, null, 2);
writeFileSync(join(here, `result-${label}.json`), json);
console.log(json);
process.exit(0);
