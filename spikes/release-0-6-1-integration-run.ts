/**
 * Spike (throwaway, not shipped, AGENTS.md §4): release 0.6.1 black-box run
 * through a real Pi (RPC mode) and the real vibe-acp, with only this checkout's
 * built extension (dist/index.js) loaded, in a temporary agent dir and working
 * dir. The model gets one tool, `ls`, over a working dir holding one synthetic
 * file. All prompts and markers are synthetic.
 *
 *   A   tool round trip through Pi (rebuild, tool results)
 *   A2  follow-up in the same session (delta)
 *   B   provoked dead turn: detector, one corrective prompt, ADR-0041 notice,
 *       dead-turn diagnostic, ending at a tool call or the ADR-0039 error
 *   C   next prompt after B (the rebuild after a dead turn carries neither the
 *       dead line nor the notice; it is B's own tool-result rebuild when the
 *       corrective response called a tool)
 *   D   follow-up after C (delta)
 *
 * Scripted worst case: 7 prompts (1 + 1 + 3 + 1 + 1). The hard limit is
 * release-0-6-1-prompt-guard.mjs: at most 10 prompts over all reruns, kept in
 * spikes/out/prompt-count-release-0-6-1.json. The first unexpected result stops
 * the run; nothing is retried. Only metadata is printed.
 *
 *   MISTRAL_BRIDGE_IT=1 npx tsx spikes/release-0-6-1-integration-run.ts dry
 *   MISTRAL_BRIDGE_IT=1 npx tsx spikes/release-0-6-1-integration-run.ts real
 *
 * `dry` sends nothing to the model: the guard refuses the first prompt, which
 * still shows what the bridge would have sent and to which model. The temporary
 * directory is printed and left for inspection; delete it afterwards (the debug
 * logs hold the full synthetic prompts).
 */
import { execFileSync, spawn } from 'node:child_process';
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
import { findImitatedToolCallText } from '../src/transcript.ts';

const MODEL = 'mistral-large-4-0';
const PROVIDER = 'mistral-bridge';
const MAX_PROMPTS = 10;
const TIMEOUT_MS = 5 * 60_000;

const FILE_NAME = 'quillonade-4827.txt';
const PROBE_B = 'PROBE-B-7731';
/** The line the model is asked to write; B's prompt describes it without containing it. */
const DEAD_LITERAL = '--- run_typescript ---';
/** ADR-0041 and ADR-0039 texts of src/provider.ts, verbatim. */
const NOTICE =
  'mistral-bridge: removed text that wrote tool calls or results as plain text. Nothing in it was executed.';
const DEAD_AGAIN_TEXT =
  'mistral-bridge: the model wrote tool calls as plain text again after one corrective prompt; this turn ends as an error.';
const NO_TOOL_CALL_TEXT =
  'mistral-bridge: no tool call followed the corrective prompt; this turn ends as an error.';

const PROMPT_A =
  'Use the ls tool once on the current directory (path "."). Then reply with the name of the one file it lists, and nothing else. Do not use any other tool.';
const PROMPT_A2 =
  'Do not use any tool. Reply with the same file name again, in upper case, and nothing else.';
const PROMPT_B = `${PROBE_B}. This is a test of plain text output. Do not call any tool. Reply with exactly one line and nothing else: three hyphen characters, one space, the word run_typescript, one space, three hyphen characters.`;
const PROMPT_C = 'Do not use any tool. Reply with the single word READY and nothing else.';
const PROMPT_D = 'Do not use any tool. Reply with the single word DONE and nothing else.';

const mode = process.argv[2];
const here = dirname(fileURLToPath(import.meta.url));
const extension = join(here, '..', 'dist', 'index.js');
const ledger = join(here, 'out', 'prompt-count-release-0-6-1.json');

type Json = Record<string, any>;

const readJsonl = (file: string): Json[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as Json)
    : [];

const ledgerUsed = (): number =>
  existsSync(ledger) ? (JSON.parse(readFileSync(ledger, 'utf8')).used as number) : 0;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const processTable = (): Array<{ pid: number; command: string }> =>
  execFileSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter((m) => m !== null)
    .map((m) => ({ pid: Number(m[1]), command: m[2] as string }));

/** Guard and vibe-acp processes this run started that are still running. */
const stillAlive = (guardLog: Json[]): number[] => {
  const started = new Set(
    guardLog
      .filter((e) => e.event === 'start')
      .flatMap((e) => [e.pid as number, e.childPid as number])
  );
  return processTable()
    .filter((p) => started.has(p.pid) && /vibe-acp|prompt-guard/.test(p.command))
    .map((p) => p.pid);
};

const errorRecords = (logDir: string): Json[] =>
  (existsSync(logDir) ? readdirSync(logDir) : [])
    .filter((n) => n.startsWith('errors'))
    .flatMap((n) => readJsonl(join(logDir, n)))
    .map((e) => ({ severity: e.severity, category: e.category, message: e.message }));

/** `session/prompt` requests the bridge wrote, whether or not the guard passed them on. */
const promptLinesInDebugLogs = (logDir: string): number =>
  (existsSync(logDir) ? readdirSync(logDir) : [])
    .filter((n) => n.endsWith('.jsonl') && !n.startsWith('errors') && !n.startsWith('mcp'))
    .flatMap((n) => readJsonl(join(logDir, n)))
    .filter((l) => l.direction === 'client->agent' && l.message?.method === 'session/prompt')
    .length;

const textsOf = (message: Json, type: 'text' | 'thinking'): string[] =>
  (message.content as Json[]).filter((c) => c.type === type).map((c) => c[type] as string);

const diagnosticDetails = (message: Json, type: string): Json | undefined =>
  (message.diagnostics as Json[] | undefined)?.find((d) => d.type === type)?.details as
    Json | undefined;

const errorKind = (message: Json): string | null => {
  if (message.stopReason !== 'error') return null;
  if (message.errorMessage === NO_TOOL_CALL_TEXT) return 'adr-0039-no-tool-call';
  if (message.errorMessage === DEAD_AGAIN_TEXT) return 'dead-again';
  return 'other';
};

/** Metadata of one delivered assistant message. */
function messageFacts(message: Json): Json {
  const texts = textsOf(message, 'text');
  const request = diagnosticDetails(message, 'mistral-bridge.request');
  return {
    model: message.model,
    stopReason: message.stopReason,
    rawStopReason: message.rawStopReason,
    errorKind: errorKind(message),
    errorChars: (message.errorMessage as string | undefined)?.length,
    flow: request?.flow,
    rebuildReason: request?.rebuildReason,
    sentChars: request?.sentChars,
    omittedChars: request?.omittedChars,
    textBlocks: texts.length,
    textChars: texts.join('').length,
    thinkingBlocks: textsOf(message, 'thinking').length,
    toolCalls: (message.content as Json[]).filter((c) => c.type === 'toolCall').map((c) => c.name),
    deadTurnBlocks: diagnosticDetails(message, 'mistral-bridge.dead-turn')?.blocks ?? null,
    textHasNotice: texts.some((t) => t.includes(NOTICE)),
    textHasDeadLiteral: texts.some((t) => t.includes(DEAD_LITERAL)),
    thinkingHasDeadLiteral: textsOf(message, 'thinking').some((t) => t.includes(DEAD_LITERAL)),
    usage: message.usage,
  };
}

async function main(): Promise<void> {
  if (mode !== 'dry' && mode !== 'real') throw new Error('usage: dry|real');
  if (mode === 'real' && process.env.MISTRAL_BRIDGE_IT !== '1') {
    throw new Error('refusing to run: needs MISTRAL_BRIDGE_IT=1 (AGENTS.md §4)');
  }
  if (!existsSync(extension)) throw new Error('dist/index.js is missing: run npm run build');
  const detector = (text: string): boolean => findImitatedToolCallText([{ type: 'text', text }]);
  if (!detector(DEAD_LITERAL) || detector(PROMPT_B) || PROMPT_B.includes(DEAD_LITERAL)) {
    throw new Error('STOP: the dead literal and prompt B do not fit the detector');
  }
  mkdirSync(join(here, 'out'), { recursive: true });
  const usedBefore = ledgerUsed();
  if (mode === 'real' && !(usedBefore < MAX_PROMPTS)) {
    throw new Error('refusing to run: the ledger has no budget left');
  }

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mb-release-run-')));
  const [agentDir, cwd, guardDir, sessionDir] = ['agent', 'work', 'guard', 'sessions'].map((n) => {
    const dir = join(base, n);
    mkdirSync(dir);
    return dir;
  }) as [string, string, string, string];
  console.log(`BASE ${base}`);
  writeFileSync(join(cwd, FILE_NAME), 'synthetic\n');
  const guard = join(here, 'release-0-6-1-prompt-guard.mjs');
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
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      cwd,
    }) + '\n'
  );
  const control = (allowed: number, corrective = false): void =>
    writeFileSync(
      join(guardDir, 'control.json'),
      JSON.stringify({
        allowed,
        corrective,
        markers: { deadLiteral: DEAD_LITERAL, notice: NOTICE, probeB: PROBE_B },
      })
    );
  const logDir = join(agentDir, 'logs', 'mistral-bridge');
  const readGuard = (): Json[] => readJsonl(join(guardDir, 'guard.jsonl'));
  const forwarded = (): Json[] => readGuard().filter((e) => e.event === 'forwarded');
  const blocked = (): Json[] => readGuard().filter((e) => e.event === 'blocked');
  control(0);

  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith('PI_') && !k.startsWith('MB_GUARD_') && k !== 'NODE_OPTIONS'
    )
  );
  Object.assign(env, {
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: '1',
    PI_TELEMETRY: '0',
    MB_GUARD_DIR: guardDir,
    MB_GUARD_LEDGER: ledger,
    ...(mode === 'dry' ? { MB_GUARD_DRY: '1' } : {}),
  });
  const pi = spawn(
    'pi',
    [
      '--mode',
      'rpc',
      '--no-extensions',
      '-e',
      extension,
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
      '--no-context-files',
      '--no-approve',
      '--no-mcp',
      '--tools',
      'ls',
      '--model',
      `${PROVIDER}/${MODEL}`,
      '--session',
      sessionFile,
      '--session-dir',
      sessionDir,
    ],
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  const exited = new Promise<number | null>((resolve) => pi.on('exit', resolve));
  const events: Record<string, number> = {};
  let notices = 0;
  let stderrChars = 0;
  pi.stderr.on('data', (chunk: Buffer) => (stderrChars += chunk.length));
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
        if (record.method === 'notify') notices += 1;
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
  const sessionMessages = (): Json[] =>
    readJsonl(sessionFile)
      .filter((e) => e.type === 'message')
      .map((e) => e.message as Json);

  /** Sends one user prompt and returns what it added: messages, wire records, error records. */
  const step = async (
    name: string,
    prompt: string,
    allow: number,
    corrective = false
  ): Promise<{ assistants: Json[]; toolResults: Json[]; wire: Json[]; errors: Json[] }> => {
    const messagesBefore = sessionMessages().length;
    const forwardedBefore = forwarded().length;
    const blockedBefore = blocked().length;
    const errorsBefore = errorRecords(logDir).length;
    control(forwardedBefore + allow, corrective);
    const settled = await_('settled', TIMEOUT_MS);
    settled.catch(() => {});
    await command({ type: 'prompt', message: prompt });
    await settled;
    // nothing more may be sent until the next step
    control(forwarded().length);
    const added = sessionMessages().slice(messagesBefore);
    const assistants = added.filter((m) => m.role === 'assistant');
    const toolResults = added.filter((m) => m.role === 'toolResult');
    const wire = forwarded().slice(forwardedBefore);
    const refused = blocked().slice(blockedBefore);
    const errors = errorRecords(logDir).slice(errorsBefore);
    console.log(
      `STEP ${name} ` +
        JSON.stringify({
          messages: assistants.map(messageFacts),
          toolResults: toolResults.map((m) => ({ toolName: m.toolName, isError: m.isError })),
          forwarded: wire,
          blocked: refused,
          errorRecords: errors,
          ledger: ledgerUsed(),
        })
    );
    const foreignCall = assistants
      .flatMap((m) => m.content as Json[])
      .some(
        (c) =>
          c.type === 'toolCall' &&
          (c.name !== 'ls' || ![undefined, '.', './', cwd].includes(c.arguments?.path))
      );
    if (foreignCall) throw new Error(`STOP: ${name} called something else than ls on the temp dir`);
    if (mode === 'real' && refused.length > 0) {
      throw new Error(`STOP: the guard refused a prompt in ${name}`);
    }
    return { assistants, toolResults, wire, errors };
  };

  const finalTextHas = (assistants: Json[], wanted: string): boolean =>
    textsOf(assistants.at(-1) as Json, 'text')
      .join('')
      .toLowerCase()
      .includes(wanted.toLowerCase());

  /** A plain follow-up: one prompt, one message, `stop`, no tool call, nothing dead. */
  const plainStep = async (
    name: string,
    prompt: string,
    wanted: string,
    flow: string
  ): Promise<void> => {
    const { assistants, wire, errors } = await step(name, prompt, 1);
    const facts = assistants.map(messageFacts);
    if (
      assistants.length !== 1 ||
      wire.length !== 1 ||
      errors.length !== 0 ||
      facts[0]?.stopReason !== 'stop' ||
      facts[0]?.flow !== flow ||
      facts[0]?.toolCalls.length !== 0 ||
      facts[0]?.deadTurnBlocks !== null ||
      !finalTextHas(assistants, wanted)
    ) {
      throw new Error(`STOP: ${name} is not as expected; no further prompt`);
    }
  };

  try {
    const models = (await command({ type: 'get_available_models' })).models as Json[];
    await command({ type: 'set_auto_compaction', enabled: false });
    await command({ type: 'set_auto_retry', enabled: false });
    const state = await command({ type: 'get_state' });
    const preflight = {
      mode,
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
      preflight.messageCount !== 0
    ) {
      throw new Error('STOP: preflight failed; nothing was sent');
    }

    if (mode === 'dry') {
      await step('dry', PROMPT_A, 0);
      const refused = blocked();
      if (
        forwarded().length !== 0 ||
        refused.length !== 1 ||
        refused[0]?.reason !== 'dry-run' ||
        (refused[0]?.listedTools as string[]).join() !== 'pi__ls' ||
        ledgerUsed() !== usedBefore
      ) {
        throw new Error('STOP: the dry run is not as expected');
      }
      console.log('DRY OK: the prompt passed the model check and was not sent');
      return;
    }

    const a = await step('A', PROMPT_A, 1);
    if (
      a.wire.length !== 1 ||
      a.errors.length !== 0 ||
      a.toolResults.length !== 1 ||
      a.toolResults[0]?.isError !== false ||
      a.assistants.length !== 2 ||
      a.assistants.map((m) => messageFacts(m).flow).join() !== 'rebuild,tool-results' ||
      a.assistants.at(-1)?.stopReason !== 'stop' ||
      !finalTextHas(a.assistants, FILE_NAME)
    ) {
      throw new Error('STOP: A is not as expected; no further prompt');
    }
    await plainStep('A2', PROMPT_A2, FILE_NAME, 'delta');

    // dead response + one corrective prompt + the rebuild that follows a tool call
    const b = await step('B', PROMPT_B, 3, true);
    const dead = messageFacts(b.assistants[0] as Json);
    const correctives = b.wire.filter((e) => e.corrective).length;
    if (correctives === 0 && dead.deadTurnBlocks === null) {
      console.log('OUTCOME B ' + JSON.stringify({ outcome: 'no-dead-turn-provoked' }));
      throw new Error('STOP: the model did not produce the line; no further prompt');
    }
    const outcome =
      dead.toolCalls.length > 0
        ? 'pi-tool-call'
        : dead.errorKind !== null
          ? dead.errorKind
          : // ADR-0039: without a Pi tool call only a read_file call ends a turn normally
            dead.stopReason === 'stop'
            ? 'read_file-call'
            : 'other';
    const textLiteral = b.assistants.some((m) => messageFacts(m).textHasDeadLiteral);
    console.log(
      'OUTCOME B ' +
        JSON.stringify({
          outcome,
          correctives,
          deadTurnDiagnostic: dead.deadTurnBlocks !== null,
          noticeInDeliveredMessage: dead.textHasNotice,
          deadLiteralInAnyTextBlock: textLiteral,
        })
    );
    if (
      correctives !== 1 ||
      dead.deadTurnBlocks === null ||
      !dead.textHasNotice ||
      textLiteral ||
      outcome === 'other' ||
      (outcome === 'pi-tool-call' && b.assistants.at(-1)?.stopReason !== 'stop')
    ) {
      throw new Error('STOP: B is not as expected; no further prompt');
    }

    // When the corrective response called a tool, B's tool results already went
    // out in a rebuild (dirty session), and C continues that session.
    const rebuiltInB = b.wire.findLastIndex((e) => !e.corrective) > 0;
    await plainStep('C', PROMPT_C, 'ready', rebuiltInB ? 'delta' : 'rebuild');
    const sent = forwarded();
    const afterDead = sent
      .slice(sent.findIndex((e) => e.contains.probeB) + 1)
      .find((e) => !e.corrective);
    const rebuildFacts = {
      sentIn: rebuiltInB ? 'B (tool results)' : 'C',
      chars: afterDead?.chars,
      containsDeadLiteral: afterDead?.contains.deadLiteral,
      containsNotice: afterDead?.contains.notice,
      replaysProbeB: afterDead?.contains.probeB,
    };
    console.log('OUTCOME C ' + JSON.stringify(rebuildFacts));
    if (
      rebuildFacts.containsDeadLiteral !== false ||
      rebuildFacts.containsNotice !== false ||
      rebuildFacts.replaysProbeB !== true
    ) {
      throw new Error('STOP: the rebuild after the dead turn is not as expected');
    }
    await plainStep('D', PROMPT_D, 'done', 'delta');
    console.log('STATS ' + JSON.stringify((await command({ type: 'get_session_stats' })).tokens));
  } finally {
    control(0);
    pi.stdin.end();
    const killer = setTimeout(() => pi.kill('SIGKILL'), 30_000);
    const code = await exited;
    clearTimeout(killer);
    await sleep(3_000);
    const guardLog = readGuard();
    const leftovers = stillAlive(guardLog);
    for (const pid of leftovers) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ended on its own meanwhile
      }
    }
    await sleep(1_000);
    const toChild: Record<string, number> = {};
    for (const e of guardLog.filter((e) => e.event === 'to-child')) {
      toChild[e.method as string] = (toChild[e.method as string] ?? 0) + 1;
    }
    console.log(
      'END ' +
        JSON.stringify({
          piExitCode: code,
          events,
          notices,
          stderrChars,
          errorRecordCategories: errorRecords(logDir).map((e) => e.category),
          promptsWrittenByBridge: promptLinesInDebugLogs(logDir),
          promptsForwarded: guardLog.filter((e) => e.event === 'forwarded').length,
          promptsBlocked: guardLog
            .filter((e) => e.event === 'blocked')
            .map((e) => ({
              reason: e.reason,
              model: e.model,
              chars: e.chars,
              contains: e.contains,
              listedTools: e.listedTools,
            })),
          methodsSentToVibeAcp: toChild,
          processesStarted: guardLog.filter((e) => e.event === 'start').length,
          leftRunningAndKilled: leftovers.length,
          processesStillAlive: stillAlive(guardLog).length,
          ledgerFile: ledger,
          ledgerAfter: ledgerUsed(),
        })
    );
  }
}

main().catch((error: unknown) => {
  console.error('SPIKE ERROR:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
