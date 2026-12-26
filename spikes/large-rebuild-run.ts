/**
 * Spike (throwaway, not shipped, AGENTS.md §4): ONE rebuild turn whose history
 * is slightly larger than the rebuild budget (ADR-0033), against the real
 * vibe-acp, driven through MistralProvider.
 * Budget: at most ONE session/prompt on mistral-vibe-cli-latest, no retry.
 * A guard on the child's stdin drops any second session/prompt and kills the
 * child, so the dead-turn retry (ADR-0010) cannot spend another one. It also
 * drops the first one unless the ACP session reports the expected model.
 * Owner-approved 2026-12-26. History and markers are synthetic.
 *
 *   npx tsx spikes/large-rebuild-run.ts list    # discovery only, no prompt
 *   npx tsx spikes/large-rebuild-run.ts dry     # fake agent, checks guard + size
 *   npx tsx spikes/large-rebuild-run.ts dry-wrong-model   # fake: guard blocks all
 *   MISTRAL_BRIDGE_IT=1 npx tsx spikes/large-rebuild-run.ts real
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import * as acp from '@agentclientprotocol/sdk';
import { normalizeContext, type Message } from '@earendil-works/pi-ai';
import type { SpawnChildFn, VibeChildProcess } from '../src/acp-client.ts';
import { loadConfig } from '../src/config.ts';
import { safeDiagnosticText } from '../src/diagnostic-text.ts';
import { ModelCatalog, modelsToStored } from '../src/models.ts';
import { MistralProvider } from '../src/provider.ts';
import { HISTORY_PREAMBLE, renderTranscript, transcriptBudgetChars } from '../src/transcript.ts';
import { makeFakeSpawn, sendUpdate } from '../test/helpers/fake-acp-agent.ts';

const MODEL = 'mistral-vibe-cli-latest';
const ALIAS = 'mistral-medium-3.5';
const EXPECTED_WINDOW = 400_000;
const OVERSHOOT = 1.025;
const FIRST_MARKER = 'ZORVALTINE';
const LAST_MARKER = 'PELMARIQUE';
const MIDDLE_MESSAGES = 11;
const EDGE_MESSAGE_CHARS = 20_000;
const TIMEOUT_MS = 15 * 60_000;
const SYSTEM_PROMPT = 'You are a helpful assistant.';

const mode = process.argv[2];

// ------------------------------------------------------------ synthetic history

const WORDS = (
  'account adapter archive balance batch bridge buffer builder cache channel client cluster ' +
  'column command config connect context counter cursor daemon deploy device digest document ' +
  'driver engine entry event export factory feature filter folder format gateway handler header ' +
  'health index inventory invoice journal kernel ledger library limit listener loader locale ' +
  'manager mapper message metric module monitor network notice object order output package ' +
  'parser payment pipeline planner policy portal printer process profile project provider queue ' +
  'reader record region registry release report request resolver resource response result ' +
  'router runner sample schedule schema scope sensor server service session setting shipment ' +
  'signal source status storage stream summary supplier switch table tenant thread ticket token ' +
  'tracker transfer trigger update upload vendor version warehouse widget window worker writer'
).split(' ');

let seed = 20261226;
function random(limit: number): number {
  seed = (seed * 48271) % 2147483647;
  return seed % limit;
}
const word = (): string => WORDS[random(WORDS.length)] as string;
const cap = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);
const sentence = (n: number): string => Array.from({ length: n }, word).join(' ');
const hex = (): string => (random(0x40000000) + 0x10000000).toString(16);

function block(): string {
  switch (random(3)) {
    case 0:
      return `2026-01-${10 + random(18)} 12:${10 + random(49)}:${10 + random(49)} INFO ${word()}-${random(90)} [${word()}] id=${hex()} processed the ${word()} ${word()} for ${word()} ${random(5000)} in ${random(900)} ms (status=ok)`;
    case 1: {
      const name = `${word()}${cap(word())}${cap(word())}`;
      const arg = `${word()}${cap(word())}`;
      return `export function ${name}(${arg}: ${cap(word())}): ${cap(word())} {\n  // ref ${hex()}: ${sentence(9)}\n  const ${word()} = ${arg}.${word()}.filter((${word()}) => ${word()}.${word()} > ${random(100)});\n  return this.${word()}.${word()}(${arg});\n}`;
    }
    default:
      return `Note ${hex()}: the ${word()} ${word()} should ${word()} the ${word()} before the ${word()} is ${word()}ed, so that ${sentence(8)}.`;
  }
}

function filler(chars: number): string {
  let text = '';
  while (text.length < chars) text += block() + '\n';
  return text.slice(0, chars);
}

function history(targetChars: number): Message[] {
  const middle = Math.ceil((targetChars - 2 * EDGE_MESSAGE_CHARS) / MIDDLE_MESSAGES);
  const texts = [
    `The first marker word of this conversation is ${FIRST_MARKER}. Remember it.\n\n${filler(EDGE_MESSAGE_CHARS)}`,
    ...Array.from({ length: MIDDLE_MESSAGES }, () => filler(middle)),
    `${filler(EDGE_MESSAGE_CHARS)}\n\nThe second marker word is ${LAST_MARKER}. Do not use any tool. Reply with exactly two words and nothing else: the first marker word (given at the very beginning of this conversation), then the second marker word.`,
  ];
  return texts.map((text, i) =>
    i % 2 === 0
      ? { role: 'user', content: text, timestamp: 1_767_000_000 + i }
      : ({
          role: 'assistant',
          content: [{ type: 'text', text }],
          api: 'pi-mistral-bridge-acp',
          provider: 'mistral-bridge',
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
          timestamp: 1_767_000_000 + i,
        } satisfies Message)
  );
}

/**
 * Rough offline token estimate, no tokenizer involved: every digit and symbol
 * one token, every letter run (camelCase split) one token per started 7 letters.
 */
function heuristicTokens(text: string): number {
  let tokens = 0;
  for (const [run] of text.matchAll(/[A-Z]?[a-z]+|[A-Z]+|[0-9]|[^\sA-Za-z0-9]/g)) {
    tokens += Math.ceil(run.length / 7);
  }
  return tokens;
}

// ------------------------------------------------------ guarded, tapped spawn

/** Everything observed on the ACP wire; no message content except the reply. */
const wire = {
  promptsForwarded: 0,
  promptsBlocked: 0,
  promptChars: 0,
  promptBytes: 0,
  sentTranscriptChars: -1,
  promptSentAt: 0,
  firstChunkAt: 0,
  firstReplyAt: 0,
  promptEndedAt: 0,
  promptId: undefined as unknown,
  response: undefined as unknown,
  responseError: undefined as unknown,
  reply: '',
  thought: '',
  methods: {} as Record<string, number>,
  usageUpdates: [] as unknown[],
  toolCalls: [] as string[],
  compactionSignals: [] as string[],
  permissionRequests: 0,
  /** Model each ACP session reported (session/new, config_option_update). */
  sessionModels: {} as Record<string, { current: string; apiId: string }>,
  promptSessionModel: undefined as unknown,
  guardRefusals: [] as string[],
  otherMessages: [] as string[],
  stderrLines: [] as string[],
};

function noteSessionModel(sessionId: string, configOptions: unknown): void {
  const option = (configOptions as Array<Record<string, any>> | undefined)?.find(
    (o) => o.id === 'model'
  );
  if (!option) return;
  const current = String(option.currentValue);
  const chosen = (option.options as Array<Record<string, any>>).find((o) => o.value === current);
  wire.sessionModels[sessionId] = { current, apiId: String(chosen?.description) };
}

function scrub(text: string): string {
  return safeDiagnosticText(text).split(homedir()).join('<home>');
}

function observeOutgoing(
  line: string,
  childModelEnv: string | undefined,
  block: () => void
): boolean {
  const message = JSON.parse(line) as Record<string, any>;
  if (message.method !== 'session/prompt') return true;
  if (wire.promptsForwarded >= 1) {
    wire.promptsBlocked += 1;
    block();
    return false;
  }
  const model = wire.sessionModels[String(message.params.sessionId)];
  if (childModelEnv !== ALIAS || model?.current !== ALIAS || model.apiId !== MODEL) {
    wire.promptsBlocked += 1;
    wire.guardRefusals.push(JSON.stringify({ childModelEnv, session: model ?? null }));
    block();
    return false;
  }
  wire.promptSessionModel = { childModelEnv, ...model };
  wire.promptsForwarded += 1;
  wire.promptId = message.id;
  const text = (message.params.prompt as Array<{ text?: string }>)
    .map((part) => part.text ?? '')
    .join('');
  wire.promptChars = text.length;
  wire.promptBytes = Buffer.byteLength(text);
  const at = text.indexOf(HISTORY_PREAMBLE);
  wire.sentTranscriptChars = at < 0 ? -1 : text.length - at - HISTORY_PREAMBLE.length - 2;
  wire.promptSentAt = Date.now();
  return true;
}

function observeIncoming(line: string): void {
  let message: Record<string, any>;
  try {
    message = JSON.parse(line) as Record<string, any>;
  } catch {
    return;
  }
  if (message.method === undefined) {
    if (message.result?.sessionId && message.result.configOptions) {
      noteSessionModel(String(message.result.sessionId), message.result.configOptions);
    }
    if (wire.promptId !== undefined && message.id === wire.promptId) {
      wire.promptEndedAt = Date.now();
      wire.response = message.result;
      if (message.error) {
        wire.responseError = {
          code: message.error.code,
          message: scrub(String(message.error.message)).slice(0, 600),
          data: scrub(JSON.stringify(message.error.data ?? null)).slice(0, 600),
        };
      }
    }
    return;
  }
  const update = message.params?.update;
  const kind = update?.sessionUpdate as string | undefined;
  const name = kind ? `${message.method}:${kind}` : String(message.method);
  wire.methods[name] = (wire.methods[name] ?? 0) + 1;
  if (message.method === 'session/request_permission') wire.permissionRequests += 1;
  // the slash-command list always names "compact": it is not a signal
  if (kind !== 'available_commands_update') {
    const envelope = JSON.stringify({
      method: message.method,
      kind,
      meta: update?._meta ?? message.params?._meta,
      title: update?.title,
    });
    if (/compact/i.test(envelope)) wire.compactionSignals.push(scrub(envelope).slice(0, 300));
  }
  if (kind === 'config_option_update') {
    noteSessionModel(String(message.params.sessionId), update.configOptions);
  }
  if (
    !['available_commands_update', 'usage_update', 'agent_message_chunk', 'agent_thought_chunk'].includes(
      kind ?? ''
    ) &&
    wire.otherMessages.length < 40
  ) {
    wire.otherMessages.push(scrub(JSON.stringify(message.params ?? null)).slice(0, 300));
  }
  if (kind === 'usage_update') {
    wire.usageUpdates.push({
      atMs: Date.now() - (wire.promptSentAt || Date.now()),
      used: update.used,
      size: update.size,
      meta: update._meta,
    });
  }
  if (kind === 'tool_call') wire.toolCalls.push(scrub(String(update.title)).slice(0, 80));
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    const text = String(update.content?.text ?? '');
    if (text === '') return;
    wire.firstChunkAt ||= Date.now();
    if (kind === 'agent_message_chunk') {
      wire.firstReplyAt ||= Date.now();
      wire.reply += text;
    } else wire.thought += text;
  }
}

/** Splits a byte stream into lines and hands each to `onLine`. */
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
    const child = inner(command, args, env, cwd);
    children.push(child);
    const stdin = child.stdin!;
    // a write after the guard killed the child must not crash the script
    stdin.on('error', () => {});
    const read = lineReader(observeIncoming);
    const readStderr = lineReader((line) => {
      if (/compact|context|too long|token|error/i.test(line) && wire.stderrLines.length < 40) {
        wire.stderrLines.push(scrub(line).slice(0, 300));
      }
    });
    child.stderr?.on('data', readStderr);
    // a second reader of stdout: the ACP client still receives every byte
    const stdout = new Transform({
      transform(chunk: Buffer, _encoding, done): void {
        read(chunk);
        done(null, chunk);
      },
    });
    child.stdout!.pipe(stdout);
    const forward = lineReader((line) => {
      if (observeOutgoing(line, env.VIBE_ACTIVE_MODEL, () => child.kill('SIGKILL'))) {
        stdin.write(line + '\n');
      }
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
  spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    cwd,
  }) as unknown as VibeChildProcess;

// ------------------------------------------------------------------------ run

async function main(): Promise<void> {
  if (mode !== 'list' && mode !== 'dry' && mode !== 'dry-wrong-model' && mode !== 'real') {
    throw new Error('usage: large-rebuild-run.ts list|dry|dry-wrong-model|real');
  }
  if (mode === 'real' && process.env.MISTRAL_BRIDGE_IT !== '1') {
    throw new Error('refusing to run: needs MISTRAL_BRIDGE_IT=1 (AGENTS.md §4)');
  }
  // dry run: the fake agent answers like a dead turn, so the provider tries its
  // corrective prompt and the guard has to stop it
  const target = { value: ALIAS, name: ALIAS, description: MODEL };
  const other = { value: 'other-alias', name: 'other', description: 'other-model' };
  const fake = makeFakeSpawn({
    // the fake session always runs on the first option
    modelOptions: mode === 'dry-wrong-model' ? [other, target] : [target],
    promptScript: async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '[tool bash {"command": "true"}]' },
      } satisfies acp.SessionUpdate);
      return { stopReason: 'end_turn' };
    },
  });
  const spawnChild = guarded(mode.startsWith('dry') ? fake.spawnChild : realSpawn);

  const cwd = mkdtempSync(join(tmpdir(), 'spike-large-rebuild-'));
  const logDir = mkdtempSync(join(tmpdir(), 'spike-large-rebuild-logs-'));
  const config = {
    ...loadConfig(cwd),
    debug: false,
    providerAllowedReadPaths: [],
    providerDeniedReadPaths: [],
  };
  const anomalies: string[] = [];
  const onAnomaly = (event: { category: string; message: string }): void => {
    anomalies.push(`${event.category}: ${scrub(event.message).slice(0, 300)}`);
  };
  const catalog = new ModelCatalog({ config, cwd, logDir, spawnChild, onAnomaly });
  const provider = new MistralProvider({
    config,
    cwd,
    logDir,
    spawnChild,
    onAnomaly,
    onUsageContextSize: (apiId, size) => catalog.noteContextSize(apiId, size),
    registryContextWindow: (apiId) => catalog.registryContextWindowFor(apiId),
    awaitLiveModels: () => catalog.ensureLive(),
  });
  const timer = setTimeout(() => {
    console.error('GLOBAL TIMEOUT', JSON.stringify({ ...wire, reply: wire.reply.length, thought: wire.thought.length }));
    for (const child of children) child.kill('SIGKILL');
    process.exit(1);
  }, TIMEOUT_MS);

  try {
    const discovered = await catalog.discover();
    provider.setAliasByApiId(catalog.aliasMap);
    const offered = discovered.map((m) => ({
      id: m.id,
      alias: catalog.aliasMap.get(m.id),
      contextWindow: (m as { contextWindow?: number }).contextWindow,
    }));
    const entry = offered.find((m) => m.id === MODEL || m.alias === MODEL);
    if (mode === 'list' || !entry || entry.id !== MODEL || entry.alias !== ALIAS) {
      console.log(JSON.stringify({ agentVersion: catalog.agentVersion, offered }, null, 2));
      if (mode !== 'list') {
        throw new Error(`STOP: vibe-acp does not offer ${MODEL} as ${ALIAS}; nothing was sent`);
      }
      return;
    }
    const discoveredWindow = entry.contextWindow;
    // what the bridge holds after Vibe's first usage_update (noteContextSize)
    catalog.noteContextSize(entry.id, EXPECTED_WINDOW);
    const model = modelsToStored(
      catalog.currentModels.filter((m) => m.id === entry.id),
      { api: 'pi-mistral-bridge-acp', provider: 'mistral-bridge', baseUrl: 'vibe-acp' }
    )[0]!;
    const registryWindow = catalog.registryContextWindowFor(entry.id);
    const budget = transcriptBudgetChars(
      Math.min(model.contextWindow, registryWindow ?? model.contextWindow)
    );
    const messages = history(Math.round(budget * OVERSHOOT));
    const fullChars = renderTranscript(messages).length;
    const sent = renderTranscript(messages, { maxChars: budget });
    const prepared = {
      agentVersion: catalog.agentVersion,
      offered,
      model: entry,
      discoveredWindow,
      contextWindow: model.contextWindow,
      registryWindow,
      budgetChars: budget,
      messages: messages.length,
      fullChars,
      expectedSentChars: sent.length,
      heuristicSentTokens: heuristicTokens(sent),
      heuristicCharsPerToken: Number((sent.length / heuristicTokens(sent)).toFixed(2)),
      expectedOmittedTokens: Math.ceil((fullChars - sent.length) / 4),
      markersInSent: [sent.includes(FIRST_MARKER), sent.includes(LAST_MARKER)],
    };
    console.log('PREPARED ' + JSON.stringify(prepared));
    if (fullChars <= budget || sent.length > budget) {
      throw new Error('STOP: the history does not exercise the cut; nothing was sent');
    }

    const startedAt = Date.now();
    let firstDeltaAt = 0;
    const stream = provider.streamSimple(
      model,
      normalizeContext({ systemPrompt: SYSTEM_PROMPT, messages, tools: [] }) as never,
      { sessionId: 'spike-large-rebuild' }
    );
    for await (const event of stream) {
      if ((event.type === 'text_delta' || event.type === 'thinking_delta') && event.delta !== '') {
        firstDeltaAt ||= Date.now();
      }
    }
    const message = await stream.result();
    const endedAt = Date.now();
    const sinceSent = (at: number): number | null => (at ? at - wire.promptSentAt : null);
    const reply = wire.reply.trim();
    console.log(
      'RESULT ' +
        JSON.stringify(
          {
            promptsForwarded: wire.promptsForwarded,
            promptsBlocked: wire.promptsBlocked,
            promptChars: wire.promptChars,
            promptBytes: wire.promptBytes,
            fullChars,
            sentTranscriptChars: wire.sentTranscriptChars,
            omittedTokens: Math.ceil(Math.max(0, fullChars - wire.sentTranscriptChars) / 4),
            piStopReason: message.stopReason,
            piRawStopReason: message.rawStopReason,
            piErrorMessage: message.errorMessage && scrub(message.errorMessage).slice(0, 600),
            wireStopReason: (wire.response as { stopReason?: string } | undefined)?.stopReason,
            wireUsage: (wire.response as { usage?: unknown } | undefined)?.usage,
            wireError: wire.responseError,
            promptSessionModel: wire.promptSessionModel,
            guardRefusals: wire.guardRefusals,
            otherMessages: wire.otherMessages,
            stderrLines: wire.stderrLines,
            piUsage: message.usage,
            msPromptSentToFirstChunk: sinceSent(wire.firstChunkAt),
            msPromptSentToFirstReply: sinceSent(wire.firstReplyAt),
            msPromptSentToResponse: sinceSent(wire.promptEndedAt),
            msCallToFirstDelta: firstDeltaAt ? firstDeltaAt - startedAt : null,
            msCallToEnd: endedAt - startedAt,
            usageUpdates: wire.usageUpdates,
            firstMarkerInReply: reply.includes(FIRST_MARKER),
            lastMarkerInReply: reply.includes(LAST_MARKER),
            replyChars: reply.length,
            reply: reply.slice(0, 200),
            thoughtChars: wire.thought.length,
            toolCalls: wire.toolCalls,
            permissionRequests: wire.permissionRequests,
            compactionSignals: wire.compactionSignals,
            wireMethods: wire.methods,
            anomalies,
          },
          null,
          2
        )
    );
  } finally {
    clearTimeout(timer);
    await provider.dispose();
    catalog.dispose();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const alive = children.filter((c) => c.exitCode === null && c.signalCode === null);
    console.log(`CHILDREN spawned=${children.length} stillRunning=${alive.length}`);
    for (const child of alive) child.kill('SIGKILL');
  }
}

main().catch((error: unknown) => {
  console.error('SPIKE ERROR:', scrub(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
