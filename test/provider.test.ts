// Unit tests for src/provider.ts (T5 slice C1): provider-mode `streamSimple`
// orchestration (ADR-0002/0003). The ACP side runs against the shared in-process
// fake ACP agent (test/helpers/fake-acp-agent.ts, AGENTS.md §4: no real
// vibe-acp); the MCP side is the REAL loopback bridge with a real MCP client
// playing Vibe's role (parallel tool calls arrive as one batch, ADR-0006).
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolResultMessage,
  type UserMessage,
} from '@earendil-works/pi-ai';
import type { BridgeConfig } from '../src/config.ts';
import {
  AcpClientError,
  AcpSession,
  QUOTA_ERROR_PREFIX,
  AUTH_ERROR_HINT,
} from '../src/acp-client.ts';
import { createFileErrorSink, errorLogFileName } from '../src/error-log.ts';
import {
  createMcpBridge,
  type BridgeScope,
  type CreateMcpBridgeOptions,
  type McpBridge,
} from '../src/mcp-bridge.ts';
import { MistralProvider, type MistralProviderOptions } from '../src/provider.ts';
import { DEAD_TURN_DIAGNOSTIC, REQUEST_DIAGNOSTIC } from '../src/request-diagnostics.ts';
import { HISTORY_PREAMBLE, PROVIDER_TOOL_GUIDANCE, renderTranscript } from '../src/transcript.ts';
import { renderToolGuide, toolPath } from '../src/tool-guide.ts';
import {
  PROMPT_RESPONSE_USAGE,
  TOOL_CALL_META_TOOL_NAME,
  UNIFIED_HARNESS_DISCOVERY_TOOL,
  VIBE_ENV,
  VIBE_RATE_LIMIT_ERROR_CODE,
} from '../src/vibe-protocol.ts';
import {
  makeFakeSpawn,
  sendUpdate,
  type FakeBehavior,
  type FakeSpawnHarness,
  type PromptScript,
} from './helpers/fake-acp-agent.ts';

// real behaviour, wrapped in spies: one test makes renderToolGuide throw once
vi.mock('../src/tool-guide.ts', { spy: true });

const CWD = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-cwd-'));
const LOG_DIR = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-logs-'));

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

// The Pi model registered from the discovered API id; the alias is the
// volatile `value` of the `model` config option (ADR-0005/0007). Tests may use
// model literals freely (AGENTS.md §9).
const MODEL: Model<Api> = {
  id: 'devstral-small-latest',
  name: 'Devstral Small',
  api: 'mistral-bridge-acp',
  provider: 'mistral-bridge',
  baseUrl: 'vibe-acp',
  input: ['text'],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

const ALIAS_BY_API_ID = new Map([
  ['devstral-small-latest', 'devstral-small'],
  ['mistral-medium-3.5', 'mistral-medium-3.5'],
]);

/** A second Pi model routing to a different Vibe alias (pool key, ADR-0007). */
const MODEL2: Model<Api> = {
  ...MODEL,
  id: 'mistral-medium-3.5',
  name: 'Mistral Medium 3.5',
};

const TOOLS: Tool[] = [
  {
    name: 'echo',
    description: 'Echo text back',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

const SYSTEM_PROMPT = 'You are a helpful assistant.';

/** Captured result of a parked MCP call. */
interface ParkedResult {
  isError: boolean | undefined;
  text: string | undefined;
}

/** A second Pi tool so a batch can contain two different parked calls. */
const READ_TOOL: Tool = {
  name: 'read',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

const ts = 1_700_000_000_000;

function user(content: UserMessage['content']): UserMessage {
  return { role: 'user', content, timestamp: ts };
}

function toolResult(toolCallId: string, toolName: string, text: string): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: ts,
  };
}

/** A synthetic assistant message for the rebuild transcript (tests may use model literals, AGENTS.md §9). */
function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: ts,
  };
}

function contextOf(messages: Message[], tools: Tool[] = TOOLS) {
  return normalizeContext({ systemPrompt: SYSTEM_PROMPT, messages, tools });
}

// ------------------------------------------------------------------- harness

interface ProviderHarness {
  provider: MistralProvider;
  fake: FakeSpawnHarness;
  anomalies: string[];
  bridge: () => McpBridge;
  bridgeCount: () => number;
  /** Batches the bridge handed to the provider's batch handler so far. */
  batchCount: () => number;
  /** Session scopes opened so far, in openScope order (ADR-0018). */
  scopes: () => BridgeScope[];
  mcpClient: () => Promise<Client>;
  prompts: () => Array<{ method: string; params: any }>;
  sessionNews: () => number;
}

const bridges: McpBridge[] = [];
const clients: Client[] = [];

afterEach(async () => {
  vi.useRealTimers(); // a timed-out test must not leak fake timers into the next one
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const bridge of bridges.splice(0)) await bridge.close().catch(() => {});
});

function makeProvider(
  behavior: FakeBehavior = {},
  configOverrides: Partial<BridgeConfig> = {},
  providerOverrides: Partial<MistralProviderOptions> = {}
): ProviderHarness {
  const fake = makeFakeSpawn(behavior);
  const anomalies: string[] = [];
  let bridge: McpBridge | null = null;
  let bridgeCount = 0;
  let batchCount = 0;
  const clientsByToken = new Map<string, Client>();
  const openedScopes: BridgeScope[] = [];
  const provider = new MistralProvider({
    config: { ...CONFIG, ...configOverrides },
    cwd: CWD,
    aliasByApiId: ALIAS_BY_API_ID,
    spawnChild: fake.spawnChild,
    onAnomaly: (event) => anomalies.push(event.message),
    logDir: LOG_DIR,
    createBridge: async (options: CreateMcpBridgeOptions) => {
      bridgeCount += 1;
      const created = await createMcpBridge({ batchWindowMs: 30, ...options });
      const registerBatchHandler = created.onBatch.bind(created);
      created.onBatch = (handler) =>
        registerBatchHandler((calls) => {
          batchCount += 1;
          handler(calls);
        });
      // the provider registers its batch handler on each session scope
      // (ADR-0018), so counting wraps openScope as well
      const openScopeOriginal = created.openScope.bind(created);
      created.openScope = async () => {
        const scope = await openScopeOriginal();
        openedScopes.push(scope);
        const registerScopeBatchHandler = scope.onBatch.bind(scope);
        scope.onBatch = (handler) =>
          registerScopeBatchHandler((calls) => {
            batchCount += 1;
            handler(calls);
          });
        return scope;
      };
      bridge = created;
      bridges.push(created);
      return created;
    },
    ...providerOverrides,
  });
  return {
    provider,
    fake,
    anomalies,
    bridge: () => {
      if (!bridge) throw new Error('bridge not created yet');
      return bridge;
    },
    bridgeCount: () => bridgeCount,
    batchCount: () => batchCount,
    scopes: () => openedScopes.slice(),
    mcpClient: async () => {
      // tools live in per-session scopes (ADR-0018): connect with the token of
      // the most recent session/new, or the default scope before any session
      const news = fake.agents.flatMap((a) => a.recorded).filter((r) => r.method === 'session/new');
      const latest = news[news.length - 1];
      const token = latest ? bearerOfSessionNew(latest) : bridge!.token;
      const url = latest ? urlOfSessionNew(latest) : bridge!.url;
      let c = clientsByToken.get(token);
      if (!c) {
        c = await connectScopeClient(url, token);
        clientsByToken.set(token, c);
      }
      return c;
    },
    prompts: () =>
      fake.agents.flatMap((a) => a.recorded).filter((r) => r.method === 'session/prompt'),
    sessionNews: () =>
      fake.agents.reduce(
        (n, a) => n + a.recorded.filter((r) => r.method === 'session/new').length,
        0
      ),
  };
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

async function collectStream(
  stream: AssistantMessageEventStream
): Promise<{ types: string[]; events: AssistantMessageEvent[]; message: AssistantMessage }> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { types: events.map((e) => e.type), events, message: await stream.result() };
}

/** The details of a message's request diagnostic (ADR-0034), undefined while absent. */
function details(message: AssistantMessage): Record<string, unknown> | undefined {
  return message.diagnostics?.find((d) => d.type === REQUEST_DIAGNOSTIC)?.details;
}

/**
 * The usage parts Pi sums for its session totals, all zero: what a message
 * without new counters reports (ADR-0038).
 */
const NO_PARTS = { input: 0, output: 0, cacheRead: 0 };

/** The bearer token of a session/new mcpServers entry (the session's bridge scope, ADR-0018). */
function bearerOfSessionNew(record: { method: string; params: any }): string {
  const value = record.params?.mcpServers?.[0]?.headers?.[0]?.value ?? '';
  return String(value).replace(/^Bearer /, '');
}

/** The own listener URL of a session/new mcpServers entry (one listener per scope, ADR-0018). */
function urlOfSessionNew(record: { method: string; params: any }): string {
  return String(record.params?.mcpServers?.[0]?.url ?? '');
}

/** The MCP server name of a session/new mcpServers entry (the per-session name, ADR-0019). */
function nameOfSessionNew(record: { method: string; params: any }): string {
  return String(record.params?.mcpServers?.[0]?.name ?? '');
}

/** The recorded session/new requests of all fake agents, agent by agent in wire order. */
function recordedSessionNews(h: ProviderHarness): Array<{ method: string; params: any }> {
  return h.fake.agents.flatMap((a) => a.recorded).filter((r) => r.method === 'session/new');
}

/**
 * Waits until the scope's listener refuses connections at the TCP level. The
 * provider closes a superseded scope in the background (state at once,
 * listener shortly after), so poll for ECONNREFUSED instead of sleeping a
 * fixed time (ADR-0018). Only ECONNREFUSED proves the listener is gone: a
 * successful connect keeps polling until the deadline; any other error code
 * (e.g. ECONNRESET/EPIPE on a socket the dying listener accepted first)
 * fails the helper immediately.
 */
async function expectPortRefused(url: string, timeoutMs = 2_000): Promise<void> {
  const port = Number(new URL(url).port);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const failure = await new Promise<string | null>((resolve) => {
      const socket = netConnect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(`connect succeeded, a listener is still accepting on ${url}`);
      });
      socket.once('error', (error: NodeJS.ErrnoException) => {
        resolve(
          error.code === 'ECONNREFUSED'
            ? null
            : `${error.code ?? 'error'} connecting to ${url}: only ECONNREFUSED proves the listener is gone`
        );
      });
    });
    if (failure === null) return;
    if (Date.now() > deadline) throw new Error(`port not refused: ${failure}`);
    await sleep(10);
  }
}

/** Connects a fresh MCP client with an explicit bearer token (a session scope, ADR-0018). */
async function connectScopeClient(url: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'fake-vibe-mcp', version: '0.0.0' }, { capabilities: {} });
  await client.connect(transport);
  clients.push(client);
  return client;
}

/** A plain text turn: thinking + two text chunks + usage, then end_turn. */
const textTurnScript: PromptScript = async (params, agent) => {
  const sessionId = params.sessionId;
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'let me think' },
  });
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Hello' },
  });
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: ' world' },
  });
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'usage_update',
    used: 100,
    size: 200_000,
    cost: { amount: 0.001, currency: 'USD' },
    _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 105, steps: 2 },
  });
  return {
    stopReason: 'end_turn',
    [PROMPT_RESPONSE_USAGE]: {
      totalTokens: 105,
      inputTokens: 80,
      outputTokens: 20,
      cachedReadTokens: 5,
    },
  };
};

/** Emits one bridge tool call update (the ACP-side view of a Pi tool call). */
async function sendToolCallUpdate(
  agent: acp.AgentContext,
  sessionId: string,
  toolCallId: string,
  args: unknown
): Promise<void> {
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'mcp_pi.pi__echo',
    status: 'in_progress',
    rawInput: args,
    _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo', effect_kind: 'tool' },
  });
}

// --------------------------------------------------------------------- tests

describe('MistralProvider.streamSimple: text turn + delta reuse (ADR-0003)', () => {
  it('rebuilds on first call (system prompt + transcript), streams text/thinking, reports usage with cost 0, then reuses the ACP session for a delta', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      // --- first turn: rebuild ---
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);

      expect(first.types).toEqual([
        'start',
        'thinking_start',
        'thinking_delta',
        'thinking_end',
        'text_start',
        'text_delta',
        'text_delta',
        'text_end',
        'done',
      ]);
      expect(first.message.stopReason).toBe('stop');
      expect(first.message.content).toEqual([
        { type: 'thinking', thinking: 'let me think' },
        { type: 'text', text: 'Hello world' },
      ]);
      // usage of the last model call from the ACP side; `input` excludes the
      // cached tokens (80 prompt tokens incl. 5 cached); cost forced to 0 (ADR-0003)
      expect(first.message.usage).toEqual({
        input: 75,
        output: 20,
        cacheRead: 5,
        cacheWrite: 0,
        totalTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });

      // one ACP session, spawned with the model alias from the alias map
      expect(h.sessionNews()).toBe(1);
      expect(h.fake.spawns[0].env[VIBE_ENV.ACTIVE_MODEL]).toBe('devstral-small');
      const prompt1 = h.prompts()[0].params;
      expect(prompt1.prompt).toHaveLength(1);
      expect(prompt1.prompt[0].type).toBe('text');
      // rebuild prompt = system prompt + rendered transcript (ADR-0003)
      expect(prompt1.prompt[0].text).toContain(SYSTEM_PROMPT);
      expect(prompt1.prompt[0].text).toContain('[user]\nhi');

      // Pi tools were pushed into the bridge before the prompt
      const client = await h.mcpClient();
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(['pi__echo']);

      // --- second turn: delta on the SAME ACP session ---
      const assistant1 = first.message;
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('hi'), assistant1, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.types).toEqual([
        'start',
        'thinking_start',
        'thinking_delta',
        'thinking_end',
        'text_start',
        'text_delta',
        'text_delta',
        'text_end',
        'done',
      ]);
      expect(second.message.stopReason).toBe('stop');
      // still one ACP session, but a second prompt carrying ONLY the new message
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe('again');
    } finally {
      await h.provider.dispose();
    }
  });

  it('rebuild prompt = system prompt + HISTORY_PREAMBLE + transcript (log framed as history); a delta turn carries no preamble', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      // a history that already contains a tool call and its result, so the
      // transcript has a bridge record of the call that the
      // model must not imitate as text (ADR-0010)
      const messages: Message[] = [
        user('hi'),
        assistant([
          { type: 'text', text: 'let me check' },
          { type: 'toolCall', id: 'call-1', name: 'echo', arguments: { text: 'ping' } },
        ]),
        toolResult('call-1', 'echo', 'ping'),
        user('what next'),
      ];
      const stream1 = h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(1);
      const text1 = h.prompts()[0].params.prompt[0].text as string;
      // (a) the rebuild prompt carries the history preamble
      expect(text1).toContain(HISTORY_PREAMBLE);
      // the tool hint: Vibe's gated builtins always fail, use the pi__ tools
      expect(text1).toContain(PROVIDER_TOOL_GUIDANCE);
      // (b) exactly after the system prompt and before the first [user] line; the tool
      // guide names THIS session's per-session MCP server (ADR-0019/0023), taken from
      // the recorded session/new, not the family-only spawn name
      const sessionName = nameOfSessionNew(recordedSessionNews(h)[0]);
      expect(text1).toBe(
        `${SYSTEM_PROMPT}\n\n${PROVIDER_TOOL_GUIDANCE}\n\n${renderToolGuide(TOOLS, sessionName)}\n\n${HISTORY_PREAMBLE}\n\n${renderTranscript(messages)}`
      );
      expect(text1).toContain(`\`${toolPath('echo', sessionName)}({ text: string })\``);
      expect(text1.indexOf(SYSTEM_PROMPT)).toBeLessThan(text1.indexOf(PROVIDER_TOOL_GUIDANCE));
      expect(text1.indexOf(PROVIDER_TOOL_GUIDANCE)).toBeLessThan(
        text1.indexOf('## Calling this session')
      );
      expect(text1.indexOf('## Calling this session')).toBeLessThan(
        text1.indexOf(HISTORY_PREAMBLE)
      );
      expect(text1.indexOf(HISTORY_PREAMBLE)).toBeLessThan(text1.indexOf('[user]\n'));
      // the transcript itself carries the bridge record (ADR-0040) — and
      // never the old `[tool pi__…]` shape the model imitated as text in a
      // real run (ADR-0010)
      expect(text1).toContain(
        '[bridge record]\nThe bridge ran pi__echo for the assistant (call call-1).\nArguments: {"text":"ping"}\nOutput:\n> ping'
      );
      expect(text1).not.toContain('[tool pi__');

      // (c) a delta turn's prompt is only the new message — no preamble
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([...messages, first.message, user('more')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(2);
      const text2 = h.prompts()[1].params.prompt[0].text as string;
      expect(text2).toBe('more');
      expect(text2).not.toContain(HISTORY_PREAMBLE);
      expect(text2).not.toContain(PROVIDER_TOOL_GUIDANCE);
    } finally {
      await h.provider.dispose();
    }
  });

  it('rebuild with an EMPTY system prompt sends exactly tool guidance + HISTORY_PREAMBLE + transcript (guidance first, no leading blank lines)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages: Message[] = [
        user('hi'),
        assistant([
          { type: 'text', text: 'let me check' },
          { type: 'toolCall', id: 'call-1', name: 'echo', arguments: { text: 'ping' } },
        ]),
        toolResult('call-1', 'echo', 'ping'),
        user('what next'),
      ];
      // contextOf hard-codes SYSTEM_PROMPT; the provider reads the prompt via
      // getCurrentSystemPrompt(context.messages), which is '' for an empty one
      // (src/provider.ts ~553 takes the empty branch on a falsy prompt)
      const stream1 = h.provider.streamSimple(
        MODEL,
        normalizeContext({ systemPrompt: '', messages, tools: TOOLS }),
        { sessionId: 'pi-1' }
      );
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(1);
      const text1 = h.prompts()[0].params.prompt[0].text as string;
      // exactly guidance + tool guide + preamble + transcript: no system prompt, no leading "\n\n"
      const sessionName = nameOfSessionNew(recordedSessionNews(h)[0]);
      expect(text1).toBe(
        `${PROVIDER_TOOL_GUIDANCE}\n\n${renderToolGuide(TOOLS, sessionName)}\n\n${HISTORY_PREAMBLE}\n\n${renderTranscript(messages)}`
      );
      expect(text1.startsWith(PROVIDER_TOOL_GUIDANCE)).toBe(true);
      expect(text1).not.toContain(SYSTEM_PROMPT);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('request diagnostics (ADR-0034)', () => {
  it('marks the first turn as a rebuild and the next one as a delta', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages = [user('hello')];
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
      );
      expect(details(first.message)).toMatchObject({
        v: 1,
        flow: 'rebuild',
        rebuildReason: 'new-session',
        sentChars: h.prompts()[0].params.prompt[0].text.length,
        omittedChars: 0,
      });

      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([...messages, first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(h.sessionNews()).toBe(1); // the diagnostic does not change the digest
      expect(details(second.message)).toMatchObject({ flow: 'delta', sentChars: 5 });
      expect(details(second.message)).not.toHaveProperty('rebuildReason');
    } finally {
      await h.provider.dispose();
    }
  });

  it('marks the message after a tool result as tool-results with the result text as sentChars', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Calling tool' },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        // Vibe's role: the HTTP call parks until the next streamSimple delivers the result
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done after tool' },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run the tool')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      expect(details(first.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'new-session',
      });

      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('no tool call parked');
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([
            user('run the tool'),
            first.message,
            toolResult(call.id, 'echo', 'tool output'),
          ]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      expect(details(second.message)).toMatchObject({
        flow: 'tool-results',
        sentChars: 'tool output'.length,
        omittedChars: 0,
      });
      expect(details(second.message)).not.toHaveProperty('rebuildReason');
    } finally {
      await h.provider.dispose();
    }
  });

  describe('holds no content (AGENTS.md §15)', () => {
    const SENTINEL = 'SENTINEL-CONTENT';
    const COST_KEYS = ['billed', 'contextReading', 'omittedTokens'];
    /** Every input the bridge handles carries the sentinel: system prompt, tools, history. */
    const sentinelContext = (messages: Message[]) =>
      normalizeContext({
        systemPrompt: `system ${SENTINEL}`,
        messages,
        tools: [{ ...TOOLS[0], description: `description ${SENTINEL}` }],
      });
    /** One reply and one usage reading, so the cost fields are sealed too. */
    const replyScript: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `reply ${SENTINEL}` },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'usage_update',
        used: 100,
        size: 200_000,
        _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 100 },
      });
      return { stopReason: 'end_turn' };
    };

    function expectContentFree(message: AssistantMessage, flow: string, keys: string[]): void {
      expect(message.diagnostics).toHaveLength(1);
      expect(Object.keys(message.diagnostics![0]).sort()).toEqual(['details', 'timestamp', 'type']);
      expect(details(message)?.flow).toBe(flow);
      expect(Object.keys(details(message)!).sort()).toEqual(
        ['v', 'flow', 'sentChars', 'omittedChars', ...keys].sort()
      );
      expect(JSON.stringify(message.diagnostics)).not.toContain(SENTINEL);
    }

    it('in a rebuild', async () => {
      const h = makeProvider({ promptScript: replyScript });
      onTestFinished(() => h.provider.dispose());
      const history = [
        user(`question ${SENTINEL}`),
        assistant([
          { type: 'toolCall', id: 'call-1', name: 'echo', arguments: { text: SENTINEL } },
        ]),
        toolResult('call-1', 'echo', `result ${SENTINEL}`),
        user(`follow-up ${SENTINEL}`),
      ];
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, sentinelContext(history), { sessionId: 'pi-1' })
      );
      // the sentinel reached the prompt, so it could have leaked
      expect(h.prompts()[0].params.prompt[0].text).toContain(`follow-up ${SENTINEL}`);
      expectContentFree(message, 'rebuild', ['rebuildReason', ...COST_KEYS]);
    });

    it('in a tool-results continuation', async () => {
      const toolOutputs: string[] = [];
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          const args = { text: `argument ${SENTINEL}` };
          await sendToolCallUpdate(agent, params.sessionId, 'effect-1', args);
          const client = await h.mcpClient();
          const result = await client.callTool({ name: 'pi__echo', arguments: args });
          toolOutputs.push(JSON.stringify(result.content));
          return replyScript(params, agent, fake);
        },
      });
      onTestFinished(() => h.provider.dispose());
      const question = user(`question ${SENTINEL}`);
      const first = await collectStream(
        h.provider.streamSimple(MODEL, sentinelContext([question]), { sessionId: 'pi-1' })
      );
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('no tool call parked');
      const messages = [question, first.message, toolResult(call.id, 'echo', `result ${SENTINEL}`)];
      const second = await collectStream(
        h.provider.streamSimple(MODEL, sentinelContext(messages), { sessionId: 'pi-1' })
      );
      expect(toolOutputs.join()).toContain(`result ${SENTINEL}`);
      expectContentFree(second.message, 'tool-results', COST_KEYS);
    });

    it('in a delta', async () => {
      const h = makeProvider({ promptScript: replyScript });
      onTestFinished(() => h.provider.dispose());
      const messages: Message[] = [user('hello')];
      const first = await collectStream(
        h.provider.streamSimple(MODEL, sentinelContext(messages), { sessionId: 'pi-1' })
      );
      messages.push(first.message, user(`follow-up ${SENTINEL}`));
      const second = await collectStream(
        h.provider.streamSimple(MODEL, sentinelContext(messages), { sessionId: 'pi-1' })
      );
      expect(h.prompts()[1].params.prompt[0].text).toBe(`follow-up ${SENTINEL}`);
      expectContentFree(second.message, 'delta', COST_KEYS);
    });
  });

  it('counts only the text blocks of a delta with an image in sentChars', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      const withImage = user([
        { type: 'text', text: 'look' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      ]);
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), first.message, withImage]), {
          sessionId: 'pi-1',
        })
      );
      expect(h.prompts()[1].params.prompt).toHaveLength(2);
      expect(details(second.message)).toMatchObject({ flow: 'delta', sentChars: 'look'.length });
    } finally {
      await h.provider.dispose();
    }
  });

  it('names after-abort as the reason of the rebuild that follows an abort', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount > 1) return textTurnScript(params, agent, fake);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'partial' },
        });
        // the prompt settles only when session/cancel arrives
        return new Promise<acp.PromptResponse>((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        });
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      await waitFor(() => h.prompts().length === 1, 'the first prompt');
      controller.abort();
      const first = await collectStream(stream);
      expect(first.message.stopReason).toBe('aborted');
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(details(second.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'after-abort',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('names after-failure as the reason of the rebuild that follows a crash mid-prompt', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount > 1) return textTurnScript(params, agent, fake);
        h.fake.children[0].crash(1);
        return new Promise<acp.PromptResponse>(() => {}); // a dead child never answers
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(details(second.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'after-failure',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('names session-unusable when the ACP session died between two turns', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      h.fake.children[0].crash(1);
      await sleep(20);
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(details(second.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'session-unusable',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('names tool-run-ended when the parked prompt settled before its results arrived', async () => {
    const release = gate();
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount > 1) return textTurnScript(params, agent, fake);
        const client = await h.mcpClient();
        void client.callTool({ name: 'pi__echo', arguments: { text: 'a' } }).catch(() => {});
        await release.opened;
        return { stopReason: 'end_turn' };
      },
    });
    try {
      // Holds open the window between the prompt settling and finishTurn
      // clearing the parked batch: finishTurn is replaced through a cast (pin
      // pattern) and does nothing for the parked prompt
      const internals = h.provider as unknown as { finishTurn: (...args: unknown[]) => boolean };
      const original = internals.finishTurn.bind(h.provider);
      let held = false;
      internals.finishTurn = (...args: unknown[]) => {
        if (held) return original(...args);
        held = true;
        return false;
      };
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('no tool call parked');
      release.open();
      await waitFor(() => held, 'the parked prompt to settle');
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('run'), first.message, toolResult(call.id, 'echo', 'a')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(details(second.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'tool-run-ended',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('names tool-run-ended after a pre-emptive tool timeout ended the Vibe turn', async () => {
    const h = makeProvider(
      {
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount > 1) return textTurnScript(params, agent, fake);
          const client = await h.mcpClient();
          // Pi never answers in time: the bridge answers 'killed at budget'
          // and Vibe ends its turn on that result (ADR-0006)
          await client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 100 }
    );
    try {
      // calls through: only observes when the parked prompt has settled
      const finishTurn = vi.spyOn(
        h.provider as unknown as { finishTurn: () => boolean },
        'finishTurn'
      );
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('no tool call parked');
      await waitFor(() => finishTurn.mock.calls.length === 1, 'the parked prompt to settle');
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('run'), first.message, toolResult(call.id, 'echo', 'late')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // the flow is a rebuild, as before
      expect(details(second.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'tool-run-ended',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it.each([
    ['quota', new acp.RequestError(-32000, 'HTTP 429: Mistral quota exceeded, retry later')],
    ['auth', acp.RequestError.authRequired('not signed in')],
    ['protocol', new acp.RequestError(-32000, 'boom')],
  ])(
    'names after-failure when Pi retries a failed turn that left the session clean: %s',
    async (_kind, error) => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 1) throw error;
          return textTurnScript(params, agent, fake);
        },
      });
      try {
        const first = await collectStream(
          h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
        );
        expect(first.message.stopReason).toBe('error');
        // Pi's auto-retry drops the failed assistant message from the context
        const retry = await collectStream(
          h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
        );
        expect(h.sessionNews()).toBe(2); // the flow is a rebuild, as before
        expect(details(retry.message)).toMatchObject({
          flow: 'rebuild',
          rebuildReason: 'after-failure',
        });
      } finally {
        await h.provider.dispose();
      }
    }
  );

  it('forgets a failed turn once a later turn succeeded', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) throw acp.RequestError.authRequired('not signed in');
        return textTurnScript(params, agent, fake);
      },
    });
    try {
      const messages: Message[] = [user('hi')];
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
      );
      // the failed message stays in the context: the next turn is a delta
      messages.push(first.message, user('again'));
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
      );
      expect(details(second.message)).toMatchObject({ flow: 'delta' });
      const third = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('edited')]), { sessionId: 'pi-1' })
      );
      expect(details(third.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'history-diverged',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('forgets a failed turn once the session was rebuilt', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) throw acp.RequestError.authRequired('not signed in');
        // the retry stays open until it is abandoned, so no turn end resets the hint
        if (fake.promptCount === 2) {
          return new Promise<acp.PromptResponse>((resolve) => {
            h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
          });
        }
        return textTurnScript(params, agent, fake);
      },
    });
    try {
      await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      await waitFor(() => h.prompts().length === 2, 'the retry prompt');
      const third = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('edited')]), { sessionId: 'pi-1' })
      );
      expect(details(third.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'history-diverged',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('names after-failure after a turn that failed before its prompt, which carries no diagnostic', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    onTestFinished(() => h.provider.dispose());
    onTestFinished(() => {
      vi.mocked(renderToolGuide).mockReset();
    });
    vi.mocked(renderToolGuide).mockImplementationOnce(() => {
      throw new Error('synthetic tool guide failure');
    });
    const first = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(first.message.stopReason).toBe('error');
    expect(details(first.message)).toBeUndefined();
    const second = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(details(second.message)).toMatchObject({
      flow: 'rebuild',
      rebuildReason: 'after-failure',
    });
  });

  it('names after-abort after a turn aborted before it started, which carries no diagnostic', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    onTestFinished(() => h.provider.dispose());
    const messages: Message[] = [user('hi')];
    const first = await collectStream(
      h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
    );
    messages.push(first.message, user('again'));
    const controller = new AbortController();
    controller.abort();
    const aborted = await collectStream(
      h.provider.streamSimple(MODEL, contextOf(messages), {
        sessionId: 'pi-1',
        signal: controller.signal,
      })
    );
    expect(aborted.message.stopReason).toBe('aborted');
    expect(details(aborted.message)).toBeUndefined();
    const next = await collectStream(
      h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
    );
    expect(details(next.message)).toMatchObject({
      flow: 'rebuild',
      rebuildReason: 'after-abort',
    });
  });

  it('names after-failure as the reason of the rebuild that follows a consume loop failure', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    onTestFinished(() => h.provider.dispose());
    vi.spyOn(
      h.provider as unknown as { finishTurn: () => boolean },
      'finishTurn'
    ).mockImplementationOnce(() => {
      throw new TypeError('synthetic finishTurn failure');
    });
    const first = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(first.message.stopReason).toBe('error');
    const second = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(details(second.message)).toMatchObject({
      flow: 'rebuild',
      rebuildReason: 'after-failure',
    });
  });

  /** Two model calls in one prompt: the cumulative counters grow twice. */
  const twoStepScript: PromptScript = async (params, agent) => {
    for (const [promptTokens, completionTokens, cachedTokens, used] of [
      [80, 20, 5, 100],
      [200, 50, 15, 130],
    ]) {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'usage_update',
        used,
        size: 200_000,
        _meta: {
          promptTokens,
          completionTokens,
          cachedTokens,
          totalTokens: promptTokens + completionTokens,
          steps: 1,
        },
      });
    }
    return { stopReason: 'end_turn' };
  };

  it('reports every model call of a message in billed', async () => {
    const h = makeProvider({ promptScript: twoStepScript });
    try {
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(details(message)).toMatchObject({
        billed: { input: 185, output: 50, cacheRead: 15 },
        contextReading: 130,
        omittedTokens: 0,
      });
      expect(message.usage.output).toBe(30); // the last call only
    } finally {
      await h.provider.dispose();
    }
  });

  /** Repeats the counters of textTurnScript: no new model call was counted. */
  async function sendRepeatedCounters(agent: acp.AgentContext, sessionId: string): Promise<void> {
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'usage_update',
      used: 100,
      size: 200_000,
      _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 105 },
    });
  }

  /** textTurnScript for the session's first prompt, `later` for every prompt after it. */
  function afterTextTurn(later: PromptScript): PromptScript {
    return async (params, agent, fake) =>
      fake.promptCount === 1 ? textTurnScript(params, agent, fake) : later(params, agent, fake);
  }

  /** Runs two messages in one ACP session and returns both. */
  async function twoMessages(
    h: ProviderHarness
  ): Promise<{ first: AssistantMessage; second: AssistantMessage }> {
    const messages = [user('hi')];
    const first = await collectStream(
      h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
    );
    const second = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([...messages, first.message, user('again')]), {
        sessionId: 'pi-1',
      })
    );
    expect(h.sessionNews()).toBe(1);
    return { first: first.message, second: second.message };
  }

  it('reports only totalTokens and no usage parts when the counters repeat (ADR-0038)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    onTestFinished(() => h.provider.dispose());
    const { first, second } = await twoMessages(h);
    expect(details(second)).toMatchObject({ billed: NO_PARTS });
    expect(second.usage).toMatchObject({ ...NO_PARTS, totalTokens: 100 });
    // the already delivered message keeps what it reported
    expect(first.usage).toMatchObject({ input: 75, output: 20, cacheRead: 5 });
  });

  it('reports no usage parts on a toolUse message that saw only repeated counters (ADR-0038)', async () => {
    const h = makeProvider({
      promptScript: afterTextTurn(async (params, agent) => {
        await sendRepeatedCounters(agent, params.sessionId);
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        // never answered: the turn stays parked until dispose
        await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } }).catch(() => {});
        return { stopReason: 'end_turn' };
      }),
    });
    onTestFinished(() => h.provider.dispose());
    const { second } = await twoMessages(h);
    expect(second.stopReason).toBe('toolUse');
    expect(second.usage).toMatchObject({ ...NO_PARTS, totalTokens: 100 });
  });

  it('reports no usage parts when repeated counters are followed by an error (ADR-0038)', async () => {
    const h = makeProvider({
      promptScript: afterTextTurn(async (params, agent) => {
        await sendRepeatedCounters(agent, params.sessionId);
        throw new Error('synthetic prompt failure');
      }),
    });
    onTestFinished(() => h.provider.dispose());
    const { second } = await twoMessages(h);
    expect(second.stopReason).toBe('error');
    expect(second.usage).toMatchObject({ ...NO_PARTS, totalTokens: 100 });
  });

  it('reports no usage parts for a 2nd prompt that only has usage in its response (ADR-0038)', async () => {
    const h = makeProvider({
      // vibe-acp 3.2.3: the response of a 2nd+ prompt carries that prompt's
      // delta, which the bridge reads as a reset counter and billed ignores
      promptScript: afterTextTurn(async () => ({
        stopReason: 'end_turn',
        [PROMPT_RESPONSE_USAGE]: {
          totalTokens: 40,
          inputTokens: 30,
          outputTokens: 10,
          cachedReadTokens: 2,
        },
      })),
    });
    onTestFinished(() => h.provider.dispose());
    const { second } = await twoMessages(h);
    expect(details(second)).toMatchObject({ billed: NO_PARTS });
    expect(second.usage).toMatchObject({ ...NO_PARTS, totalTokens: 100 });
  });

  it('keeps the response-derived usage parts of a first prompt without usage_update (ADR-0038)', async () => {
    const h = makeProvider({
      promptScript: async () => ({
        stopReason: 'end_turn',
        [PROMPT_RESPONSE_USAGE]: {
          totalTokens: 105,
          inputTokens: 80,
          outputTokens: 20,
          cachedReadTokens: 5,
        },
      }),
    });
    onTestFinished(() => h.provider.dispose());
    const { message } = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(details(message)).toMatchObject({ billed: { input: 75, output: 20, cacheRead: 5 } });
    expect(message.usage).toMatchObject({ input: 75, output: 20, cacheRead: 5 });
  });

  it('attributes usage that arrives while a turn is parked to the next message (ADR-0034)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'usage_update',
          used: 100,
          size: 200_000,
          _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 105 },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        // Vibe's role: the HTTP call parks until the next streamSimple delivers the result
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done after tool' },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');

      // the next model call's counters arrive while the turn is parked on the
      // tool batch: they must count for the NEXT message, not the parked one
      const agent = h.fake.agents[0]?.agentCtx;
      const sessionId = h.prompts()[0].params.sessionId as string;
      if (!agent) throw new Error('no fake agent context');
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'usage_update',
        used: 130,
        size: 200_000,
        _meta: { promptTokens: 180, completionTokens: 50, cachedTokens: 15, totalTokens: 230 },
      });

      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('no tool call parked');
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('run'), first.message, toolResult(call.id, 'echo', 'tool output')]),
          { sessionId: 'pi-1' }
        )
      );

      expect(details(first.message)?.billed).toEqual({ input: 75, output: 20, cacheRead: 5 });
      expect(details(second.message)?.billed).toEqual({ input: 90, output: 30, cacheRead: 10 });
      // the sum over both messages equals the final counters (input without cached)
      const parked = details(first.message)?.billed as {
        input: number;
        output: number;
        cacheRead: number;
      };
      const next = details(second.message)?.billed as {
        input: number;
        output: number;
        cacheRead: number;
      };
      expect(parked.input + next.input).toBe(180 - 15);
      expect(parked.output + next.output).toBe(50);
      expect(parked.cacheRead + next.cacheRead).toBe(15);
      expect(details(second.message)).toMatchObject({ contextReading: 130 });
    } finally {
      await h.provider.dispose();
    }
  });

  /** A promise plus its resolver, to sequence the fake Vibe script against the test. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  it('seals the cost data when dispose() ends a turn still in flight', async () => {
    const never = gate();
    const usageSent = gate();
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'usage_update',
          used: 100,
          size: 200_000,
          _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 100 },
        });
        usageSent.open();
        await never.opened; // the turn stays in flight until dispose()
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      let partial: AssistantMessage | null = null;
      const done = (async () => {
        for await (const event of stream) {
          if (event.type === 'start') partial = event.partial;
        }
      })();
      await usageSent.opened;
      await waitFor(
        () => partial !== null && partial.usage.totalTokens > 0,
        'the usage update to be processed'
      );
      await h.provider.dispose();
      await done;
      const message = await stream.result();
      expect(message.stopReason).toBe('aborted');
      expect(details(message)).toMatchObject({
        billed: { input: 75, output: 20, cacheRead: 5 },
        contextReading: 100,
        omittedTokens: 0,
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it.each([
    ['fails', 'error'],
    ['is cancelled', 'aborted'],
  ] as const)('seals the cost data when the prompt %s', async (outcome, stopReason) => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'usage_update',
          used: 100,
          size: 200_000,
          _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 105 },
        });
        if (outcome === 'fails') throw new Error('synthetic prompt failure');
        return { stopReason: 'cancelled' };
      },
    });
    try {
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(message.stopReason).toBe(stopReason);
      expect(details(message)).toMatchObject({
        billed: { input: 75, output: 20, cacheRead: 5 },
        contextReading: 100,
        omittedTokens: 0,
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('seals the cost data when the consume loop ends the turn in its last-resort catch', async () => {
    const h = makeProvider({ promptScript: twoStepScript });
    try {
      // the catch exists for a throw out of finishTurn; no public path produces
      // one, so the private method is replaced through a cast (pin pattern)
      const internals = h.provider as unknown as {
        finishTurn: (...args: unknown[]) => boolean;
      };
      const original = internals.finishTurn.bind(h.provider);
      let thrown = false;
      internals.finishTurn = (...args: unknown[]) => {
        if (!thrown) {
          thrown = true;
          throw new Error('boom');
        }
        return original(...args);
      };
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(message.stopReason).toBe('error');
      expect(h.anomalies.some((a) => a.startsWith('consumeLoop failed'))).toBe(true);
      expect(details(message)).toMatchObject({
        billed: { input: 185, output: 50, cacheRead: 15 },
        contextReading: 130,
        omittedTokens: 0,
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('counts only delivered results in sentChars when a parked call already timed out', async () => {
    const finish = gate();
    let timedOut = false;
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          const client = await h.mcpClient();
          const result = await client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
          // Pi is slower than the pre-emptive timeout: the bridge answers the
          // call 'killed at budget' before Pi's toolResult arrives
          timedOut = (result as { isError?: boolean }).isError === true;
          await finish.opened;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'after the timeout' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 300 }
    );
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('slow tool')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('no tool call parked');
      await waitFor(() => timedOut, 'the parked call to time out');

      const deliverResults = vi.spyOn(h.scopes()[0], 'deliverResults');
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('slow tool'), first.message, toolResult(call.id, 'echo', 'late answer')]),
        { sessionId: 'pi-1' }
      );
      await waitFor(
        () => deliverResults.mock.calls.length === 1,
        'the late result to be delivered'
      );
      finish.open();
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      // deliverResults ignored the late result (the call was already answered),
      // so no character of it reached Vibe (ADR-0034 sentChars)
      expect(details(second.message)).toMatchObject({ flow: 'tool-results', sentChars: 0 });
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: tool turn (park/resume, ADR-0002)', () => {
  it('parks the MCP batch as Pi toolCalls (stopReason toolUse, ACP prompt stays open), delivers toolResults on the next call and streams the continuation on the same ACP session', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Calling tool' },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        // Vibe's role: call the bridge MCP tool; the HTTP call parks until the
        // provider delivers the Pi tool result on the next streamSimple call
        const client = await h.mcpClient();
        const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        const result = (await pending) as { content: Array<{ type: string; text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'effect-1',
          status: 'completed',
          rawOutput: { type: 'success', content: result.content },
        });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done after tool' },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run the tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);

      // the batch became one Pi toolCall block; the stream ended with toolUse
      // while the ACP prompt stayed parked
      expect(first.types).toEqual([
        'start',
        'text_start',
        'text_delta',
        'text_end',
        'toolcall_start',
        'toolcall_end',
        'done',
      ]);
      expect(first.message.stopReason).toBe('toolUse');
      const toolCalls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(toolCalls).toHaveLength(1);
      const call = toolCalls[0];
      if (call.type !== 'toolCall') throw new Error('unreachable');
      // bridge callId as the tool-call id, Pi tool name without the pi__ prefix, parsed args
      expect(call.id).toMatch(/^[0-9a-f]{64}$/);
      expect(call.name).toBe('echo');
      expect(call.arguments).toEqual({ text: 'hi' });
      expect(h.prompts()).toHaveLength(1);

      // --- Pi executed the tool; next streamSimple delivers the toolResult ---
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('run the tool'),
          first.message,
          toolResult(call.id, 'echo', 'tool output'),
        ]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);

      expect(second.types).toEqual(['start', 'text_start', 'text_delta', 'text_end', 'done']);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.content).toEqual([{ type: 'text', text: 'done after tool' }]);
      // continuation: NO new ACP session and NO new prompt — the parked one resumed
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('handles parallel tool calls in one batch (ADR-0006)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-a', { text: 'a' });
        await sendToolCallUpdate(agent, sessionId, 'effect-b', { text: 'b' });
        const client = await h.mcpClient();
        const results = await Promise.all([
          client.callTool({ name: 'pi__echo', arguments: { text: 'a' } }),
          client.callTool({ name: 'pi__echo', arguments: { text: 'b' } }),
        ]);
        const texts = results.map(
          (r) => (r as { content: Array<{ text?: string }> }).content[0].text
        );
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `both done: ${texts.join(',')}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('two tools')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const calls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(calls).toHaveLength(2);
      const ids = calls.map((c) => (c.type === 'toolCall' ? c.id : ''));
      expect(new Set(ids).size).toBe(2);
      expect(calls.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'a' },
        { text: 'b' },
      ]);

      // answer both in one continuation call
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('two tools'),
          first.message,
          toolResult(ids[0], 'echo', 'A'),
          toolResult(ids[1], 'echo', 'B'),
        ]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.content).toEqual([{ type: 'text', text: 'both done: A,B' }]);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: late MCP call waves while a batch is parked (ADR-0002)', () => {
  /** A promise plus its resolver, to sequence the fake Vibe script against the test. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  const textOfResult = (r: unknown): string =>
    (r as { content: Array<{ text?: string }> }).content[0]?.text ?? '';

  it('queues a second wave that parks while batch A is with Pi and emits it as the next toolUse batch', async () => {
    const secondWave = gate();
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-a', { text: 'a' });
        const client = await h.mcpClient();
        const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        // Vibe issues the next call of the same step after the batch window
        await secondWave.opened;
        await sendToolCallUpdate(agent, sessionId, 'effect-b', { text: 'b' });
        const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } });
        const results = await Promise.all([a, b]);
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `both done: ${results.map(textOfResult).join(',')}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two waves')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const callsA = first.message.content.filter((b) => b.type === 'toolCall');
      expect(callsA.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'a' },
      ]);
      const idA = callsA[0].type === 'toolCall' ? callsA[0].id : '';

      // the second wave reaches the provider while batch A is with Pi
      secondWave.open();
      await waitFor(() => h.batchCount() === 2, 'second-wave batch');
      expect(h.anomalies).toEqual([]);

      // delivering A's result surfaces B as the next batch on the new stream
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('two waves'), first.message, toolResult(idA, 'echo', 'A')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.types).toEqual(['start', 'toolcall_start', 'toolcall_end', 'done']);
      expect(second.message.stopReason).toBe('toolUse');
      const callsB = second.message.content.filter((b) => b.type === 'toolCall');
      expect(callsB).toHaveLength(1);
      const callB = callsB[0];
      if (callB.type !== 'toolCall') throw new Error('unreachable');
      expect(callB.name).toBe('echo');
      expect(callB.arguments).toEqual({ text: 'b' });
      expect(callB.id).not.toBe(idA);

      // answering B lets the parked prompt finish; Vibe got both results
      const third = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([
            user('two waves'),
            first.message,
            toolResult(idA, 'echo', 'A'),
            second.message,
            toolResult(callB.id, 'echo', 'B'),
          ]),
          { sessionId: 'pi-1' }
        )
      );
      expect(third.message.stopReason).toBe('stop');
      expect(third.message.content).toEqual([{ type: 'text', text: 'both done: A,B' }]);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
      expect(h.anomalies).toEqual([]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('does not emit a queued late call the bridge already timed out; the turn continues normally', async () => {
    const secondWave = gate();
    const finish = gate();
    let timedOut: boolean[] | null = null;
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          const client = await h.mcpClient();
          const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
          await secondWave.opened;
          const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } });
          // Pi is slower than the pre-emptive timeout: both calls time out
          const results = await Promise.all([a, b]);
          timedOut = results.map((r) => (r as { isError?: boolean }).isError === true);
          await finish.opened;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'after the timeouts' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 300 }
    );
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('slow tools')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const callA = first.message.content.find((b) => b.type === 'toolCall');
      if (callA?.type !== 'toolCall') throw new Error('no toolCall for A');

      secondWave.open();
      await waitFor(() => h.batchCount() === 2, 'second-wave batch');
      expect(h.anomalies).toEqual([]);
      await waitFor(() => timedOut !== null, 'both calls timed out');
      expect(timedOut).toEqual([true, true]);

      // Pi finally answers A: the timed-out late call B must not reach Pi
      // (delivery goes through the session's scope, ADR-0018)
      const deliverResults = vi.spyOn(h.scopes()[0], 'deliverResults');
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('slow tools'), first.message, toolResult(callA.id, 'echo', 'A')]),
        { sessionId: 'pi-1' }
      );
      await waitFor(() => deliverResults.mock.calls.length === 1, 'continue branch delivered');
      finish.open();
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.content).toEqual([{ type: 'text', text: 'after the timeouts' }]);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('steering while a late call is queued: the queued call is released with the abandon error and never reaches the new stream (pin)', async () => {
    const lateWave = gate();
    let lateResult: { isError: boolean | undefined; text: string } | null = null;
    const h = makeProvider({
      promptScript: async (_params, _agent, fake) => {
        // only the FIRST prompt parks; the steering rebuild prompt answers at once
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const client = await h.mcpClient();
        const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        await lateWave.opened;
        const b = (await client.callTool({ name: 'pi__echo', arguments: { text: 'b' } })) as {
          isError?: boolean;
          content: Array<{ text?: string }>;
        };
        lateResult = { isError: b.isError, text: textOfResult(b) };
        await a;
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two waves')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');

      // B is queued on the parked prompt while batch A is with Pi
      lateWave.open();
      await waitFor(() => h.batchCount() === 2, 'late batch queued');
      expect(h.anomalies).toEqual([]);

      // steering instead of A's result: the rebuild abandons the parked prompt
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('two waves'), first.message, user('forget it, do something else')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      // the queued call died with the old LiveTurn: nothing of it is emitted
      expect(second.types).not.toContain('toolcall_start');
      expect(second.message.content).toEqual([]);
      await waitFor(() => lateResult !== null, 'late call released');
      expect(lateResult).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('emits only the still-pending call of a mixed late wave: a timed-out B is skipped, a pending C is emitted (pin)', async () => {
    const gateB = gate();
    const gateC = gate();
    const finish = gate();
    let bTimedOut = false;
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const client = await h.mcpClient();
          const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
          await gateB.opened;
          const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } }).then((r) => {
            bTimedOut = (r as { isError?: boolean }).isError === true;
          });
          await b;
          await gateC.opened;
          const c = client.callTool({ name: 'pi__echo', arguments: { text: 'c' } });
          await finish.opened;
          await Promise.all([a, c]);
          await sendUpdate(agent, params.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'mixed wave done' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { toolPreTimeoutMs: 300 }
    );
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('mixed')]), { sessionId: 'pi-1' })
      );
      const callA = first.message.content.find((b) => b.type === 'toolCall');
      if (callA?.type !== 'toolCall') throw new Error('no toolCall for A');

      gateB.open();
      await waitFor(() => h.batchCount() === 2, 'B queued');
      await waitFor(() => bTimedOut, 'B timed out');
      gateC.open();
      await waitFor(() => h.batchCount() === 3, 'C queued');
      expect(h.anomalies).toEqual([]);

      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('mixed'), first.message, toolResult(callA.id, 'echo', 'A')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('toolUse');
      const emitted = second.message.content.filter((b) => b.type === 'toolCall');
      expect(emitted.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'c' },
      ]);
      finish.open();
    } finally {
      await h.provider.dispose();
    }
  });

  it('emits two late waves that parked before Pi answered A as ONE batch, in arrival order (pin)', async () => {
    const gateB = gate();
    const gateC = gate();
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const client = await h.mcpClient();
        const a = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        await gateB.opened;
        const b = client.callTool({ name: 'pi__echo', arguments: { text: 'b' } });
        await gateC.opened;
        const c = client.callTool({ name: 'pi__echo', arguments: { text: 'c' } });
        const results = await Promise.all([a, b, c]);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `all done: ${results.map(textOfResult).join(',')}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('three waves')]), { sessionId: 'pi-1' })
      );
      const callA = first.message.content.find((b) => b.type === 'toolCall');
      if (callA?.type !== 'toolCall') throw new Error('no toolCall for A');

      gateB.open();
      await waitFor(() => h.batchCount() === 2, 'B queued');
      gateC.open();
      await waitFor(() => h.batchCount() === 3, 'C queued');
      expect(h.anomalies).toEqual([]);

      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('three waves'), first.message, toolResult(callA.id, 'echo', 'A')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.types).toEqual([
        'start',
        'toolcall_start',
        'toolcall_end',
        'toolcall_start',
        'toolcall_end',
        'done',
      ]);
      const batch = second.message.content.filter((b) => b.type === 'toolCall');
      expect(batch.map((c) => (c.type === 'toolCall' ? c.arguments : null))).toEqual([
        { text: 'b' },
        { text: 'c' },
      ]);
      const [callB, callC] = batch;
      if (callB.type !== 'toolCall' || callC.type !== 'toolCall') throw new Error('unreachable');

      const third = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([
            user('three waves'),
            first.message,
            toolResult(callA.id, 'echo', 'A'),
            second.message,
            toolResult(callB.id, 'echo', 'B'),
            toolResult(callC.id, 'echo', 'C'),
          ]),
          { sessionId: 'pi-1' }
        )
      );
      expect(third.message.content).toEqual([{ type: 'text', text: 'all done: A,B,C' }]);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('refuses to emit a batch on an ended stream: reports an anomaly and leaves the delivered turn untouched (defensive invariant, reached through a cast)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('park')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');

      // no public path hands emitBatch an ended turn (onBatch and the continue
      // branch both pass an open one), so the private guard is called directly
      const internals = h.provider as unknown as {
        live: Map<string, { current: { ended: boolean; message: AssistantMessage } }>;
        emitBatch(live: unknown, calls: unknown): void;
      };
      const [live] = [...internals.live.values()];
      expect(live.current.ended).toBe(true);
      const before = JSON.stringify(live.current.message);
      internals.emitBatch(live, [{ callId: 'x', piToolName: 'echo', args: {} }]);
      expect(h.anomalies).toEqual(['emitBatch on an ended stream — dropped']);
      expect(JSON.stringify(live.current.message)).toBe(before);
    } finally {
      await h.provider.dispose();
    }
  });

  it('attributes a late wave to the parked prompt of its own session even while another session is parked (ADR-0018)', async () => {
    const lateWave = gate();
    let promptCount = 0;
    const h = makeProvider({
      promptScript: async () => {
        promptCount += 1;
        const own = `parked-${promptCount}`;
        const client = await h.mcpClient();
        const calls = [client.callTool({ name: 'pi__echo', arguments: { text: own } })];
        if (promptCount === 1) {
          await lateWave.opened;
          calls.push(client.callTool({ name: 'pi__echo', arguments: { text: 'late' } }));
        }
        await Promise.all(calls);
        return { stopReason: 'end_turn' };
      },
    });
    try {
      // two Pi sessions, each with a parked batch: a late call is ambiguous
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('one')]), { sessionId: 'pi-1' })
      );
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('two')]), { sessionId: 'pi-2' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      expect(second.message.stopReason).toBe('toolUse');

      lateWave.open();
      await waitFor(() => h.batchCount() === 3, 'late batch');
      // the scope attributes the wave exactly (ADR-0018): no drop anomaly, the
      // call is queued on pi-1's parked prompt, pi-2's stays untouched
      expect(h.anomalies).toEqual([]);

      const callOne = first.message.content.find((b) => b.type === 'toolCall');
      if (callOne?.type !== 'toolCall') throw new Error('no toolCall on the first turn');
      const continued = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('one'), first.message, toolResult(callOne.id, 'echo', 'one')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(continued.message.stopReason).toBe('toolUse');
      const late = continued.message.content.filter((b) => b.type === 'toolCall');
      expect(late).toHaveLength(1);
      if (late[0].type !== 'toolCall') throw new Error('unreachable');
      expect(late[0].arguments).toEqual({ text: 'late' });
      // pi-2's parked prompt was never touched: one prompt per session
      expect(h.prompts()).toHaveLength(2);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: divergence and abort rebuild (ADR-0003)', () => {
  it('rebuilds with the full transcript when the history diverges from the sent prefix', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(h.sessionNews()).toBe(1);

      // the first user message was edited → prefix digest mismatch → rebuild
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('hello edited'), first.message, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // fresh ACP session
      expect(h.prompts()).toHaveLength(2);
      const prompt2 = h.prompts()[1].params.prompt[0].text as string;
      expect(prompt2).toContain('[user]\nhello edited');
      expect(prompt2).toContain('[user]\nagain');
      expect(prompt2).toContain(SYSTEM_PROMPT);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort mid-turn: the aborted message keeps the partial content streamed before the abort', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'partial answer' },
        });
        // hang until session/cancel resolves the prompt as cancelled
        return new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        });
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === 'partial answer'),
        'partial text delivered'
      );
      controller.abort();
      const message = await done;
      expect(message.stopReason).toBe('aborted');
      expect(message.errorMessage).toBeTruthy();
      // the partial content streamed before the abort is preserved on the
      // aborted message, not replaced by a fresh empty one
      expect(message.content).toEqual([{ type: 'text', text: 'partial answer' }]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() after a cancelled abort leaves the delivered message untouched (0.1.3 release review)', async () => {
    const h = makeProvider({
      promptScript: () =>
        new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        }),
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const { message } = await collectStream(stream);
      const delivered = message.errorMessage;
      expect(delivered).toBe('prompt was cancelled');

      await h.provider.dispose();
      expect(message.errorMessage).toBe(delivered);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() after an abort that ended via the watchdog failure path leaves the delivered message untouched (0.1.3 release review)', async () => {
    const h = makeProvider(
      {
        promptScript: () => new Promise(() => {}), // the agent never answers session/cancel
      },
      { abortWatchdogMs: 50 }
    );
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const { message } = await collectStream(stream);
      expect(message.stopReason).toBe('aborted');
      const delivered = message.errorMessage;
      expect(delivered).toContain('session/cancel did not resolve');

      await h.provider.dispose();
      expect(message.errorMessage).toBe(delivered);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort: session/cancel + stopReason aborted, session dirty, next call rebuilds', async () => {
    const h = makeProvider({
      promptScript: () =>
        new Promise((resolve) => {
          // the prompt settles only when session/cancel arrives (fake answers cancelled)
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        }),
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('long turn')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const result = await collectStream(stream);

      expect(result.types).toEqual(['start', 'error']);
      const errorEvent = result.events[1];
      if (errorEvent.type !== 'error') throw new Error('unreachable');
      expect(errorEvent.reason).toBe('aborted');
      expect(result.message.stopReason).toBe('aborted');
      expect(result.message.errorMessage).toBeTruthy();
      // the provider sent session/cancel to the ACP session
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);

      // the session is dirty → the next call rebuilds (new ACP session);
      // the fake answers the rebuilt prompt immediately
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('long turn'), user('retry')]),
        {
          sessionId: 'pi-1',
        }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: rebuild cap and context reading (ADR-0033)', () => {
  const LARGE_WINDOW: Model<Api> = { ...MODEL, contextWindow: 400_000 };
  /** transcriptBudgetChars(15_000) = 13_125 characters. */
  const SMALL_WINDOW: Model<Api> = { ...MODEL, contextWindow: 15_000 };
  const SMALL_WINDOW_CHARS = 13_125;
  const LONG_TEXT = 'x'.repeat(300_000);
  /** The reading of {@link textTurnScript} (`usage_update.used`). */
  const REPORTED_USAGE = {
    input: 75,
    output: 20,
    cacheRead: 5,
    cacheWrite: 0,
    totalTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  /** The transcript part of the rebuild prompt the fake agent received. */
  function sentTranscript(h: ProviderHarness, promptIndex = 0): string {
    const text = h.prompts()[promptIndex].params.prompt[0].text as string;
    const start = text.indexOf(HISTORY_PREAMBLE);
    expect(start).toBeGreaterThanOrEqual(0);
    return text.slice(start + HISTORY_PREAMBLE.length + 2);
  }

  /** What the reading must add for the part of `messages` that was not sent. */
  function omittedTokens(h: ProviderHarness, messages: Message[]): number {
    return Math.ceil((renderTranscript(messages).length - sentTranscript(h).length) / 4);
  }

  it('sends a history that fits the model window whole and leaves the reading unchanged', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages = [user(LONG_TEXT)];
      const { message } = await collectStream(
        h.provider.streamSimple(LARGE_WINDOW, contextOf(messages), { sessionId: 'pi-1' })
      );
      expect(sentTranscript(h)).toBe(`[user]\n${LONG_TEXT}`);
      expect(message.usage).toEqual(REPORTED_USAGE);
    } finally {
      await h.provider.dispose();
    }
  });

  it('cuts to the window budget, counts the cut in totalTokens on every turn of that ACP session, and the next rebuild recounts', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      // --- rebuild with a history far above the budget ---
      const messages = [user(LONG_TEXT)];
      const first = await collectStream(
        h.provider.streamSimple(SMALL_WINDOW, contextOf(messages), { sessionId: 'pi-1' })
      );
      expect(sentTranscript(h).length).toBeLessThanOrEqual(SMALL_WINDOW_CHARS);
      const omitted = omittedTokens(h, messages);
      expect(omitted).toBeGreaterThan(70_000);
      expect(first.message.usage).toEqual({ ...REPORTED_USAGE, totalTokens: 100 + omitted });

      // --- a delta turn in the same ACP session carries the same addition ---
      const second = await collectStream(
        h.provider.streamSimple(
          SMALL_WINDOW,
          contextOf([...messages, first.message, user('again')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(h.sessionNews()).toBe(1);
      expect(second.message.usage).toEqual({
        ...REPORTED_USAGE,
        ...NO_PARTS,
        totalTokens: 100 + omitted,
      });

      // --- a later rebuild with a short history adds nothing ---
      const third = await collectStream(
        h.provider.streamSimple(SMALL_WINDOW, contextOf([user('short')]), { sessionId: 'pi-1' })
      );
      expect(h.sessionNews()).toBe(2);
      expect(third.message.usage).toEqual(REPORTED_USAGE);
    } finally {
      await h.provider.dispose();
    }
  });

  it('counts the cut characters in omittedChars of the request diagnostic (ADR-0034)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages = [user(LONG_TEXT)];
      const { message } = await collectStream(
        h.provider.streamSimple(SMALL_WINDOW, contextOf(messages), { sessionId: 'pi-1' })
      );
      expect(details(message)).toMatchObject({
        v: 1,
        flow: 'rebuild',
        rebuildReason: 'new-session',
        sentChars: h.prompts()[0].params.prompt[0].text.length,
        omittedChars: renderTranscript(messages).length - sentTranscript(h).length,
      });
      expect(details(message)?.omittedChars as number).toBeGreaterThan(70_000);
    } finally {
      await h.provider.dispose();
    }
  });

  it('reports the context reading and the omitted token estimate on a cut rebuild (ADR-0034)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages = [user(LONG_TEXT)];
      const { message } = await collectStream(
        h.provider.streamSimple(SMALL_WINDOW, contextOf(messages), { sessionId: 'pi-1' })
      );
      expect(details(message)).toMatchObject({
        contextReading: 100,
        omittedTokens: omittedTokens(h, messages),
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('counts the cut in the reading of a turn that parks on a tool batch', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'usage_update',
          used: 100,
          size: 200_000,
          _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 105 },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      // the message of a parked turn never sees the prompt result: its reading
      // comes from the usage_update event alone
      const messages = [user(LONG_TEXT)];
      const { message } = await collectStream(
        h.provider.streamSimple(SMALL_WINDOW, contextOf(messages), { sessionId: 'pi-1' })
      );
      expect(message.stopReason).toBe('toolUse');
      expect(sentTranscript(h).length).toBeLessThanOrEqual(SMALL_WINDOW_CHARS);
      expect(message.usage).toEqual({
        ...REPORTED_USAGE,
        totalTokens: 100 + omittedTokens(h, messages),
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('counts what was not sent when tool results are cut below the budget', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages = [
        user('run it'),
        assistant([{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: { text: 'x' } }]),
        toolResult('call-1', 'echo', 'x'.repeat(20_000)),
        user('the latest question'),
      ];
      const { message } = await collectStream(
        h.provider.streamSimple(SMALL_WINDOW, contextOf(messages), { sessionId: 'pi-1' })
      );
      // capping the tool result leaves the sent text well below the budget
      expect(sentTranscript(h).length).toBeLessThan(SMALL_WINDOW_CHARS / 2);
      expect(message.usage.totalTokens).toBe(
        REPORTED_USAGE.totalTokens + omittedTokens(h, messages)
      );
    } finally {
      await h.provider.dispose();
    }
  });

  /** One rebuild turn over `text`; returns the sent transcript and the reading. */
  async function rebuildOnce(
    model: Model<Api>,
    text: string,
    registryContextWindow: (apiId: string) => number | undefined
  ): Promise<{ sent: string; omitted: number; totalTokens: number }> {
    const h = makeProvider({ promptScript: textTurnScript }, {}, { registryContextWindow });
    try {
      const messages = [user(text)];
      const { message } = await collectStream(
        h.provider.streamSimple(model, contextOf(messages), { sessionId: 'pi-1' })
      );
      return {
        sent: sentTranscript(h),
        omitted: omittedTokens(h, messages),
        totalTokens: message.usage.totalTokens,
      };
    } finally {
      await h.provider.dispose();
    }
  }

  it('limits the budget by a smaller registry window of the same API id and counts the cut', async () => {
    const prefixed = { ...LARGE_WINDOW, id: `${LARGE_WINDOW.provider}/${LARGE_WINDOW.id}` };
    const { sent, omitted, totalTokens } = await rebuildOnce(prefixed, LONG_TEXT, (apiId) =>
      apiId === MODEL.id ? 15_000 : undefined
    );
    expect(sent.length).toBeLessThanOrEqual(SMALL_WINDOW_CHARS);
    expect(omitted).toBeGreaterThan(70_000);
    expect(totalTokens).toBe(100 + omitted);
  });

  it('keeps the model window when the registry window is larger', async () => {
    const { sent } = await rebuildOnce(SMALL_WINDOW, LONG_TEXT, () => 400_000);
    expect(sent.length).toBeLessThanOrEqual(SMALL_WINDOW_CHARS);
  });

  it('keeps the model window when the registry does not know the id', async () => {
    const { sent } = await rebuildOnce(LARGE_WINDOW, LONG_TEXT, () => undefined);
    expect(sent).toBe(`[user]\n${LONG_TEXT}`);
  });

  it('never sizes the budget above that of a 400,000 token window', async () => {
    /** transcriptBudgetChars(400_000) */
    const largestChars = 1_172_500;
    const { sent, omitted, totalTokens } = await rebuildOnce(
      { ...MODEL, contextWindow: 1_048_576 },
      'x'.repeat(1_300_000),
      () => 1_048_576
    );
    expect(sent.length).toBeLessThanOrEqual(largestChars);
    expect(sent.length).toBeGreaterThan(largestChars - 100);
    expect(omitted).toBeGreaterThan(30_000);
    expect(totalTokens).toBe(100 + omitted);
  });

  it.each([0, Number.NaN, Number.POSITIVE_INFINITY])(
    'uses the fallback window for a model contextWindow of %s',
    async (contextWindow) => {
      /** transcriptBudgetChars(FALLBACK_CONTEXT_WINDOW) */
      const fallbackChars = 315_700;
      const { sent } = await rebuildOnce(
        { ...MODEL, contextWindow },
        'x'.repeat(400_000),
        () => undefined
      );
      expect(sent.length).toBeLessThanOrEqual(fallbackChars);
      expect(sent.length).toBeGreaterThan(fallbackChars - 100);
    }
  );

  it('leaves an all-zero usage all zero after a cut', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Hello' },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const { message } = await collectStream(
        h.provider.streamSimple(SMALL_WINDOW, contextOf([user(LONG_TEXT)]), { sessionId: 'pi-1' })
      );
      expect(sentTranscript(h).length).toBeLessThanOrEqual(SMALL_WINDOW_CHARS);
      expect(message.stopReason).toBe('stop');
      expect(message.usage).toEqual({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: rebuild budget from the session context size (ADR-0035)', () => {
  /** transcriptBudgetChars(200_000) */
  const SIZE_200K_CHARS = 542_500;

  /** The transcript of one rebuild over a single user message of `length` characters. */
  async function sentAfterRebuild(
    length: number,
    contextWindow: number,
    usageSizeBeforeSessionNew: number | undefined,
    providerOverrides: Partial<MistralProviderOptions> = {}
  ): Promise<{ sent: string; full: string }> {
    const h = makeProvider(
      { promptScript: textTurnScript, usageSizeBeforeSessionNew },
      {},
      providerOverrides
    );
    try {
      const messages = [user('x'.repeat(length))];
      await collectStream(
        h.provider.streamSimple({ ...MODEL, contextWindow }, contextOf(messages), {
          sessionId: 'pi-1',
        })
      );
      const text = h.prompts()[0].params.prompt[0].text as string;
      const start = text.indexOf(HISTORY_PREAMBLE) + HISTORY_PREAMBLE.length + 2;
      return { sent: text.slice(start), full: renderTranscript(messages) };
    } finally {
      await h.provider.dispose();
    }
  }

  it('cuts to the budget of the session size when the model window is larger', async () => {
    const { sent } = await sentAfterRebuild(600_000, 400_000, 200_000);
    expect(sent.length).toBeLessThanOrEqual(SIZE_200K_CHARS);
    expect(sent.length).toBeGreaterThan(SIZE_200K_CHARS - 100);
  });

  it('cuts nothing when the session size covers a history above the model window budget', async () => {
    const { sent, full } = await sentAfterRebuild(400_000, 128_000, 400_000);
    expect(sent).toBe(full);
  });

  it('sizes by the model window when Vibe reported no size', async () => {
    const { sent, full } = await sentAfterRebuild(400_000, 128_000, undefined);
    expect(sent.length).toBeLessThan(full.length);
  });

  it('limits the session size by a smaller registry window', async () => {
    const { sent } = await sentAfterRebuild(300_000, 400_000, 200_000, {
      registryContextWindow: () => 15_000,
    });
    /** transcriptBudgetChars(15_000) */
    expect(sent.length).toBeLessThanOrEqual(13_125);
  });

  it('limits the session size by the largest window of 400,000 tokens', async () => {
    const { sent } = await sentAfterRebuild(1_300_000, 128_000, 1_048_576);
    /** transcriptBudgetChars(400_000) */
    expect(sent.length).toBeLessThanOrEqual(1_172_500);
    expect(sent.length).toBeGreaterThan(1_172_500 - 100);
  });

  it('reports the early size through onUsageContextSize', async () => {
    const onUsageContextSize = vi.fn();
    const h = makeProvider({ usageSizeBeforeSessionNew: 200_000 }, {}, { onUsageContextSize });
    try {
      await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(onUsageContextSize.mock.calls).toEqual([[MODEL.id, 200_000]]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('reports no size when Vibe reported none', async () => {
    const onUsageContextSize = vi.fn();
    const h = makeProvider(
      { promptScript: async () => ({ stopReason: 'end_turn' }) },
      {},
      { onUsageContextSize }
    );
    try {
      await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(onUsageContextSize).not.toHaveBeenCalled();
    } finally {
      await h.provider.dispose();
    }
  });

  it('reports the early size under the API id of a prefixed model id', async () => {
    const onUsageContextSize = vi.fn();
    const h = makeProvider(
      {
        promptScript: async () => ({ stopReason: 'end_turn' }),
        usageSizeBeforeSessionNew: 200_000,
      },
      {},
      { onUsageContextSize }
    );
    try {
      const prefixed = { ...MODEL, id: `${MODEL.provider}/${MODEL.id}` };
      await collectStream(
        h.provider.streamSimple(prefixed, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(onUsageContextSize.mock.calls).toEqual([[MODEL.id, 200_000]]);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: Vibe compacted the session (ADR-0035)', () => {
  const WARNING = expect.stringContaining('Vibe compacted');
  const MEASURED = {
    input: 75,
    output: 20,
    cacheRead: 5,
    cacheWrite: 0,
    totalTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  /** The reading of a compacted session: the reported size, above MODEL's 128,000 window. */
  const RAISED = { ...MEASURED, totalTokens: 200_000 };

  async function sendCompaction(agent: acp.AgentContext, sessionId: string): Promise<void> {
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'checkpoint-1',
      title: 'Compacting conversation',
      status: 'in_progress',
      _meta: { checkpoint_kind: 'compaction' },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'checkpoint-1',
      status: 'completed',
    });
  }

  async function sendReading(agent: acp.AgentContext, sessionId: string): Promise<void> {
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'usage_update',
      used: 100,
      size: 200_000,
      _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 105 },
    });
  }

  /** Vibe compacts in the first prompt it gets; every prompt reports a reading of 100. */
  function compactsOnce(): PromptScript {
    let compacted = false;
    return async (params, agent) => {
      if (!compacted) await sendCompaction(agent, params.sessionId);
      compacted = true;
      return textTurnScript(params, agent, undefined as never);
    };
  }

  it.each([
    [128_000, 200_000],
    [400_000, 400_000],
  ])(
    'reports a full context on a final answer (model window %i) and keeps the measured values',
    async (contextWindow, totalTokens) => {
      const h = makeProvider({ promptScript: compactsOnce() });
      try {
        const { message } = await collectStream(
          h.provider.streamSimple({ ...MODEL, contextWindow }, contextOf([user('hi')]), {
            sessionId: 'pi-1',
          })
        );
        expect(message.usage).toEqual({ ...MEASURED, totalTokens });
        expect(details(message)).toMatchObject({
          vibeCompacted: true,
          contextReading: 100,
          billed: { input: 75, output: 20, cacheRead: 5 },
        });
        expect(h.anomalies).toEqual([WARNING]);
      } finally {
        await h.provider.dispose();
      }
    }
  );

  it('keeps the reading full on later turns of the ACP session until a rebuild', async () => {
    const h = makeProvider({ promptScript: compactsOnce() });
    try {
      const messages = [user('hi')];
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
      );
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([...messages, first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(h.sessionNews()).toBe(1);
      expect(second.message.usage).toEqual({ ...RAISED, ...NO_PARTS });
      expect(details(second.message)).toMatchObject({ vibeCompacted: true });

      const third = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('after compaction')]), {
          sessionId: 'pi-1',
        })
      );
      expect(h.sessionNews()).toBe(2);
      expect(third.message.usage).toEqual(MEASURED);
      expect(details(third.message)).not.toHaveProperty('vibeCompacted');
    } finally {
      await h.provider.dispose();
    }
  });

  it('keeps a compaction that arrives between two prompts', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const messages = [user('hi')];
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
      );
      await sendCompaction(h.fake.agents[0].agentCtx!, 'sess-1');
      await waitFor(() => h.anomalies.length > 0, 'the compaction warning');
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([...messages, first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.usage).toEqual({ ...RAISED, ...NO_PARTS });
    } finally {
      await h.provider.dispose();
    }
  });

  it('raises the reading of a turn that only has the prompt response usage', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendCompaction(agent, params.sessionId);
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: { totalTokens: 105, inputTokens: 80, outputTokens: 20 },
        };
      },
    });
    try {
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(message.usage.totalTokens).toBe(128_000);
      expect(message.usage.input).toBe(80);
    } finally {
      await h.provider.dispose();
    }
  });

  it('leaves a zero usage zero', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendCompaction(agent, params.sessionId);
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(message.usage).toEqual({
        ...MEASURED,
        input: 0,
        output: 0,
        cacheRead: 0,
        totalTokens: 0,
      });
      expect(details(message)).toMatchObject({ vibeCompacted: true });
    } finally {
      await h.provider.dispose();
    }
  });

  it.each([
    ['the reported size covers', 300_000],
    ['the measured total with the omitted tokens exceeds', 1_300_000],
  ])('counts the omitted tokens of a cut history once when %s them', async (_relation, length) => {
    const h = makeProvider(
      { promptScript: compactsOnce() },
      {},
      { registryContextWindow: () => 15_000 }
    );
    try {
      const messages = [user('x'.repeat(length))];
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
      );
      const text = h.prompts()[0].params.prompt[0].text as string;
      const sent = text.slice(text.indexOf(HISTORY_PREAMBLE) + HISTORY_PREAMBLE.length + 2);
      const omitted = Math.ceil((renderTranscript(messages).length - sent.length) / 4);
      expect(message.usage.totalTokens).toBe(
        Math.max(MEASURED.totalTokens + omitted, RAISED.totalTokens)
      );
    } finally {
      await h.provider.dispose();
    }
  });

  it.each([Number.NaN, undefined as unknown as number])(
    'reports the session size for a model window of %s',
    async (contextWindow) => {
      const h = makeProvider({ promptScript: compactsOnce() });
      try {
        const { message } = await collectStream(
          h.provider.streamSimple({ ...MODEL, contextWindow }, contextOf([user('hi')]), {
            sessionId: 'pi-1',
          })
        );
        expect(message.usage).toEqual(RAISED);
      } finally {
        await h.provider.dispose();
      }
    }
  );

  /**
   * A turn whose reading the provider has already handled when Vibe compacts,
   * so only the seal of the ending message can raise it. `end` settles the prompt.
   */
  async function compactAfterReading(
    end: () => Promise<acp.PromptResponse>,
    prepare: (provider: MistralProvider) => void = () => {}
  ) {
    const readingHandled = Promise.withResolvers<void>();
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendReading(agent, params.sessionId);
        await readingHandled.promise;
        await sendCompaction(agent, params.sessionId);
        return end();
      },
    });
    prepare(h.provider);
    const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
    const start = (await stream[Symbol.asyncIterator]().next()).value as {
      partial: AssistantMessage;
    };
    await waitFor(() => start.partial.usage.totalTokens > 0, 'the reading to be handled');
    expect(start.partial.usage).toEqual(MEASURED);
    readingHandled.resolve();
    return { h, stream };
  }

  it('raises the message that dispose() ends after the compaction', async () => {
    const { h, stream } = await compactAfterReading(() => new Promise(() => {}));
    try {
      await waitFor(() => h.anomalies.length > 0, 'the compaction warning');
      await h.provider.dispose();
      const message = await stream.result();
      expect(message.stopReason).toBe('aborted');
      expect(message.usage).toEqual(RAISED);
    } finally {
      await h.provider.dispose();
    }
  });

  it.each([
    ['fails', 'error'],
    ['is cancelled', 'aborted'],
  ] as const)(
    'raises the message of a prompt that %s after the compaction',
    async (outcome, stopReason) => {
      const { h, stream } = await compactAfterReading(async () => {
        if (outcome === 'fails') throw new Error('synthetic prompt failure');
        return { stopReason: 'cancelled' };
      });
      try {
        const message = await stream.result();
        expect(message.stopReason).toBe(stopReason);
        expect(message.usage).toEqual(RAISED);
      } finally {
        await h.provider.dispose();
      }
    }
  );

  it('raises the message the consume loop ends in its last-resort catch', async () => {
    const { h, stream } = await compactAfterReading(
      async () => ({ stopReason: 'end_turn' }),
      (provider) => {
        // no public path throws out of finishTurn (pin pattern, cast)
        const internals = provider as unknown as { finishTurn: () => boolean };
        internals.finishTurn = () => {
          throw new Error('boom');
        };
      }
    );
    try {
      const message = await stream.result();
      expect(message.stopReason).toBe('error');
      expect(message.usage).toEqual(RAISED);
    } finally {
      await h.provider.dispose();
    }
  });

  /**
   * One tool step: `before` runs before the tool call parks, `whileParked` once
   * it is parked, `later` in every prompt after the first.
   */
  async function toolTurn(
    before: (agent: acp.AgentContext, sessionId: string) => Promise<void>,
    whileParked?: (agent: acp.AgentContext, sessionId: string) => Promise<void>,
    later?: (agent: acp.AgentContext, sessionId: string) => Promise<void>
  ) {
    const parked = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    let prompts = 0;
    const h: ProviderHarness = makeProvider({
      promptScript: async (params, agent) => {
        if (prompts++ > 0) {
          await later?.(agent, params.sessionId);
          await sendReading(agent, params.sessionId);
          return { stopReason: 'end_turn' };
        }
        await before(agent, params.sessionId);
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const call = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        await parked.promise;
        await whileParked?.(agent, params.sessionId);
        done.resolve();
        await call.catch(() => {});
        await sendReading(agent, params.sessionId);
        return { stopReason: 'end_turn' };
      },
    });
    const messages = [user('hi')];
    const first = await collectStream(
      h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
    );
    parked.resolve();
    await done.promise;
    const call = first.message.content.find((c) => c.type === 'toolCall')!;
    const results = [...messages, first.message, toolResult(call.id, 'echo', 'hi')];
    return { h, first: first.message, results };
  }

  it.each([
    ['before its last reading', [sendCompaction, sendReading]],
    ['after its last reading', [sendReading, sendCompaction]],
  ])(
    'raises the parked message and the continuation when Vibe compacts %s',
    async (_when, steps) => {
      const { h, first, results } = await toolTurn(async (agent, sessionId) => {
        for (const step of steps) await step(agent, sessionId);
      });
      try {
        expect(first.stopReason).toBe('toolUse');
        expect(first.usage).toEqual(RAISED);
        expect(details(first)).toMatchObject({ vibeCompacted: true, contextReading: 100 });
        const second = await collectStream(
          h.provider.streamSimple(MODEL, contextOf(results), { sessionId: 'pi-1' })
        );
        expect(second.message.usage).toEqual({ ...RAISED, ...NO_PARTS });
        expect(h.sessionNews()).toBe(1);
      } finally {
        await h.provider.dispose();
      }
    }
  );

  it('raises the continuation when Vibe compacts while the turn is parked', async () => {
    const { h, first, results } = await toolTurn(sendReading, sendCompaction);
    try {
      expect(first.usage).toEqual(MEASURED);
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(results), { sessionId: 'pi-1' })
      );
      expect(second.message.usage).toEqual({ ...RAISED, ...NO_PARTS });
    } finally {
      await h.provider.dispose();
    }
  });

  it('rebuilds with a measured reading when Pi compacts between the two tool steps', async () => {
    const { h, results } = await toolTurn(async (agent, sessionId) => {
      await sendCompaction(agent, sessionId);
      await sendReading(agent, sessionId);
    });
    try {
      // Pi replaced the first user message by its summary
      const compacted = [user('summary of the history'), ...results.slice(1)];
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(compacted), { sessionId: 'pi-1' })
      );
      expect(h.sessionNews()).toBe(2);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.usage).toEqual(MEASURED);
      expect(details(second.message)).toMatchObject({ rebuildReason: 'tool-batch-unanswered' });
    } finally {
      await h.provider.dispose();
    }
  });

  it('leaves a second Pi session unaffected', async () => {
    const h = makeProvider({ promptScript: compactsOnce() });
    try {
      await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      const other = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-2' })
      );
      expect(other.message.usage).toEqual(MEASURED);
      expect(details(other.message)).not.toHaveProperty('vibeCompacted');
    } finally {
      await h.provider.dispose();
    }
  });

  describe('no second forced compaction (ADR-0036)', () => {
    const BRAKED =
      'Vibe compacted the replaced session and, in its first prompt, the new one — Pi is not asked to ' +
      'compact; histories can differ until a later raised compaction or the next rebuild';

    /** Vibe compacts in the prompts with these numbers, counted over all ACP sessions. */
    function compactsInPrompts(...numbers: number[]): PromptScript {
      return async (params, agent, fake) => {
        if (numbers.includes(fake.promptCount)) await sendCompaction(agent, params.sessionId);
        return textTurnScript(params, agent, fake);
      };
    }

    /** A turn of `pi-1` on a history of one user message: a new `text` means a rebuild. */
    function turn(h: ProviderHarness, text: string, sessionId = 'pi-1') {
      return collectStream(h.provider.streamSimple(MODEL, contextOf([user(text)]), { sessionId }));
    }

    it('keeps the measured reading when the rebuilt session is compacted again', async () => {
      const h = makeProvider({ promptScript: compactsInPrompts(1, 2) });
      try {
        expect((await turn(h, 'hi')).message.usage).toEqual(RAISED);
        const { message } = await turn(h, 'summary');
        expect(h.sessionNews()).toBe(2);
        expect(message.usage).toEqual(MEASURED);
        expect(details(message)).toMatchObject({ vibeCompacted: true, contextReading: 100 });
        expect(h.anomalies).toEqual([WARNING, BRAKED]);
      } finally {
        await h.provider.dispose();
      }
    });

    it('brakes again after a session whose compaction was not raised', async () => {
      const h = makeProvider({ promptScript: compactsInPrompts(1, 2, 3) });
      try {
        await turn(h, 'hi');
        await turn(h, 'first summary');
        const { message } = await turn(h, 'second summary');
        expect(h.sessionNews()).toBe(3);
        expect(message.usage).toEqual(MEASURED);
        expect(h.anomalies).toEqual([WARNING, BRAKED, BRAKED]);
      } finally {
        await h.provider.dispose();
      }
    });

    it('keeps the measured reading when Pi compacts between the two tool steps', async () => {
      const { h, results } = await toolTurn(
        async (agent, sessionId) => {
          await sendCompaction(agent, sessionId);
          await sendReading(agent, sessionId);
        },
        undefined,
        sendCompaction
      );
      try {
        const compacted = [user('summary of the history'), ...results.slice(1)];
        const { message } = await collectStream(
          h.provider.streamSimple(MODEL, contextOf(compacted), { sessionId: 'pi-1' })
        );
        expect(h.sessionNews()).toBe(2);
        expect(message.usage).toEqual(MEASURED);
        expect(details(message)).toMatchObject({
          rebuildReason: 'tool-batch-unanswered',
          vibeCompacted: true,
        });
      } finally {
        await h.provider.dispose();
      }
    });

    it.each([
      ['had compacted it too', [1, 2, 3]],
      ['had not compacted it', [1, 3]],
    ])(
      'raises for a later prompt of a rebuilt session whose first prompt %s',
      async (_first, numbers) => {
        const h = makeProvider({ promptScript: compactsInPrompts(...numbers) });
        try {
          await turn(h, 'hi');
          const messages = [user('summary')];
          const rebuilt = await turn(h, 'summary');
          const { message } = await collectStream(
            h.provider.streamSimple(
              MODEL,
              contextOf([...messages, rebuilt.message, user('again')]),
              { sessionId: 'pi-1' }
            )
          );
          expect(h.sessionNews()).toBe(2);
          expect(message.usage).toEqual({ ...RAISED, ...NO_PARTS });
        } finally {
          await h.provider.dispose();
        }
      }
    );

    it('raises for a compaction between the first and the second prompt', async () => {
      const h = makeProvider({ promptScript: compactsInPrompts(1) });
      try {
        await turn(h, 'hi');
        const rebuilt = await turn(h, 'summary');
        await sendCompaction(h.fake.agents[0].agentCtx!, 'sess-2');
        await waitFor(() => h.anomalies.length > 1, 'the second compaction warning');
        const { message } = await collectStream(
          h.provider.streamSimple(
            MODEL,
            contextOf([user('summary'), rebuilt.message, user('again')]),
            { sessionId: 'pi-1' }
          )
        );
        expect(message.usage).toEqual({ ...RAISED, ...NO_PARTS });
        expect(h.anomalies).toEqual([WARNING, WARNING]);
        expect(h.anomalies[1]).not.toEqual(BRAKED);
      } finally {
        await h.provider.dispose();
      }
    });

    it('counts the dead-turn retry of the first prompt as part of it', async () => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 2) {
            await sendUpdate(agent, params.sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '[tool pi__echo {"text":"hi"}]' },
            });
          } else {
            await sendCompaction(agent, params.sessionId);
          }
          await sendReading(agent, params.sessionId);
          return { stopReason: 'end_turn' };
        },
      });
      try {
        await turn(h, 'hi');
        const { message } = await turn(h, 'summary');
        expect(h.prompts()).toHaveLength(3);
        expect(message.usage.totalTokens).toBe(MEASURED.totalTokens);
        expect(details(message)).toMatchObject({ vibeCompacted: true });
      } finally {
        await h.provider.dispose();
      }
    });

    it('counts the continuation after a tool step as part of the first prompt', async () => {
      const parked = Promise.withResolvers<void>();
      let prompts = 0;
      const h: ProviderHarness = makeProvider({
        promptScript: async (params, agent) => {
          if (prompts++ === 0) {
            await sendCompaction(agent, params.sessionId);
          } else {
            await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
            const client = await h.mcpClient();
            const call = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
            parked.resolve();
            await call;
            await sendCompaction(agent, params.sessionId);
          }
          await sendReading(agent, params.sessionId);
          return { stopReason: 'end_turn' };
        },
      });
      try {
        await turn(h, 'hi');
        const first = await turn(h, 'summary');
        await parked.promise;
        const call = first.message.content.find((c) => c.type === 'toolCall')!;
        const { message } = await collectStream(
          h.provider.streamSimple(
            MODEL,
            contextOf([user('summary'), first.message, toolResult(call.id, 'echo', 'hi')]),
            { sessionId: 'pi-1' }
          )
        );
        expect(h.sessionNews()).toBe(2);
        expect(message.usage.totalTokens).toBe(MEASURED.totalTokens);
        expect(details(message)).toMatchObject({ vibeCompacted: true });
      } finally {
        await h.provider.dispose();
      }
    });

    it.each([
      ['right after it', [2]],
      ['after an uncompacted rebuild in between', [1, 3]],
    ])('raises in a rebuild after an uncompacted session, %s', async (_when, numbers) => {
      const h = makeProvider({ promptScript: compactsInPrompts(...numbers) });
      try {
        let message = (await turn(h, 'hi')).message;
        for (let n = 2; n <= Math.max(...numbers); n++) {
          message = (await turn(h, `summary ${n}`)).message;
        }
        expect(h.sessionNews()).toBe(Math.max(...numbers));
        expect(message.usage).toEqual(RAISED);
      } finally {
        await h.provider.dispose();
      }
    });

    it.each(['an abort', 'a failed prompt', 'a crashed process'])(
      'still brakes a session rebuilt after %s released the compacted one',
      async (release) => {
        const controller = new AbortController();
        const cancelled = Promise.withResolvers<void>();
        const h: ProviderHarness = makeProvider({
          onCancel: () => cancelled.resolve(),
          promptScript: async (params, agent, fake) => {
            await sendCompaction(agent, params.sessionId);
            if (fake.promptCount > 1) return textTurnScript(params, agent, fake);
            if (release === 'a failed prompt') throw new Error('synthetic prompt failure');
            if (release === 'a crashed process') {
              h.fake.children[0].crash(1);
              return new Promise<never>(() => {}); // a dead child never answers
            }
            await cancelled.promise;
            return { stopReason: 'cancelled' };
          },
        });
        try {
          const first = collectStream(
            h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
              sessionId: 'pi-1',
              signal: controller.signal,
            })
          );
          await waitFor(() => h.anomalies.length > 0, 'the compaction warning');
          if (release === 'an abort') controller.abort();
          expect((await first).message.stopReason).toBe(
            release === 'an abort' ? 'aborted' : 'error'
          );
          const { message } = await turn(h, 'summary');
          expect(h.sessionNews()).toBe(2);
          expect(message.usage).toEqual(MEASURED);
          expect(h.anomalies.at(-1)).toEqual(BRAKED);
        } finally {
          await h.provider.dispose();
        }
      }
    );

    it('still brakes after a rebuild that failed to open its session', async () => {
      let sessionNews = 0;
      const h = makeProvider({
        onSessionNew: async () => {
          if (++sessionNews === 2) throw new Error('synthetic session/new failure');
        },
        promptScript: compactsInPrompts(1, 2),
      });
      try {
        await turn(h, 'hi');
        expect((await turn(h, 'summary')).message.stopReason).toBe('error');
        const { message } = await turn(h, 'summary');
        expect(h.sessionNews()).toBe(3);
        expect(message.usage).toEqual(MEASURED);
        expect(h.anomalies.at(-1)).toEqual(BRAKED);
      } finally {
        await h.provider.dispose();
      }
    });

    it.each([
      ['steering', MODEL, 'tool-batch-unanswered'],
      ['a model switch', MODEL2, 'model-switch'],
    ])(
      'brakes after a session that was compacted while %s cancelled it',
      async (_rebuild, model, rebuildReason) => {
        const compactedOnCancel = Promise.withResolvers<void>();
        const h: ProviderHarness = makeProvider({
          onCancel: () => {
            void sendCompaction(h.fake.agents[0].agentCtx!, 'sess-1').then(() =>
              compactedOnCancel.resolve()
            );
          },
          promptScript: async (params, agent, fake) => {
            if (fake.promptCount > 1) {
              await sendCompaction(agent, params.sessionId);
              return textTurnScript(params, agent, fake);
            }
            await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
            const client = await h.mcpClient();
            await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } }).catch(() => {});
            await compactedOnCancel.promise;
            return { stopReason: 'cancelled' };
          },
        });
        try {
          const first = (await turn(h, 'hi')).message;
          expect(first.stopReason).toBe('toolUse');
          expect(details(first)).not.toHaveProperty('vibeCompacted');
          const call = first.content.find((c) => c.type === 'toolCall')!;
          const next =
            rebuildReason === 'model-switch'
              ? toolResult(call.id, 'echo', 'hi')
              : user('do something else');
          const { message } = await collectStream(
            h.provider.streamSimple(model, contextOf([user('hi'), first, next]), {
              sessionId: 'pi-1',
            })
          );
          expect(h.sessionNews()).toBe(2);
          expect(details(message)).toMatchObject({ rebuildReason, vibeCompacted: true });
          expect(message.usage).toEqual(MEASURED);
          expect(h.anomalies).toEqual([WARNING, BRAKED]);
        } finally {
          await h.provider.dispose();
        }
      }
    );

    it('leaves another Pi session unaffected', async () => {
      const h = makeProvider({ promptScript: compactsInPrompts(1, 3) });
      try {
        await turn(h, 'hi');
        await turn(h, 'summary'); // pi-1 now runs a braked session
        const other = await turn(h, 'hi', 'pi-2');
        expect(other.message.usage).toEqual(RAISED);
        expect(h.anomalies).toEqual([WARNING, WARNING]);
        expect(h.anomalies[1]).not.toEqual(BRAKED);
      } finally {
        await h.provider.dispose();
      }
    });
  });

  it('treats a summariser call with the same Pi session id like any rebuild', async () => {
    const h = makeProvider({ promptScript: compactsOnce() });
    try {
      const messages = [user('hi')];
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf(messages), { sessionId: 'pi-1' })
      );
      const summary = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('Summarize the conversation.')], []), {
          sessionId: 'pi-1',
        })
      );
      expect(summary.message.usage).toEqual(MEASURED);
      const next = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([...messages, first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(h.sessionNews()).toBe(3);
      expect(next.message.usage).toEqual(MEASURED);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: error surfaces', () => {
  it('quota/429 errors carry the stable prefix (ADR-0002)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        throw new acp.RequestError(-32000, 'HTTP 429: Mistral quota exceeded, retry later');
      },
    });
    try {
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      const result = await collectStream(stream);
      expect(result.types).toEqual(['start', 'error']);
      const errorEvent = result.events[1];
      if (errorEvent.type !== 'error') throw new Error('unreachable');
      expect(errorEvent.reason).toBe('error');
      expect(result.message.stopReason).toBe('error');
      expect(result.message.errorMessage).toBeTruthy();
      expect(result.message.errorMessage!.startsWith(QUOTA_ERROR_PREFIX)).toBe(true);
    } finally {
      await h.provider.dispose();
    }
  });

  it('a crash of the consume loop surfaces a content-free message, never the raw error text (F5)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      vi.spyOn(
        h.provider as unknown as { finishTurn: () => boolean },
        'finishTurn'
      ).mockImplementation(() => {
        throw new TypeError('SECRET-PAYLOAD: private detail that must not leak');
      });
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      const result = await collectStream(stream);
      expect(result.message.stopReason).toBe('error');
      expect(result.message.errorMessage).toContain('TypeError');
      expect(result.message.errorMessage).not.toContain('SECRET-PAYLOAD');
      // the error log carries the same content-free category (ADR-0013)
      expect(h.anomalies.some((m) => m.includes('consumeLoop failed: TypeError'))).toBe(true);
      expect(h.anomalies.join('\n')).not.toContain('SECRET-PAYLOAD');
    } finally {
      await h.provider.dispose();
    }
  });

  it('a crash with a hostile error name surfaces only a bounded identifier (S3)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const hostile = new Error('SECRET-PAYLOAD');
      hostile.name = `Boom /tmp/fixture-secret ${'x'.repeat(200)}`;
      vi.spyOn(
        h.provider as unknown as { finishTurn: () => boolean },
        'finishTurn'
      ).mockImplementation(() => {
        throw hostile;
      });
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      const result = await collectStream(stream);
      expect(result.message.errorMessage).toBe(
        'Mistral bridge internal error (Boom) — see the error log'
      );
      expect(h.anomalies.join('\n')).not.toContain('/tmp/fixture-secret');
      expect(h.anomalies.join('\n')).not.toContain('x'.repeat(41));
    } finally {
      await h.provider.dispose();
    }
  });

  it('auth errors point at vibe-acp --setup (Vibe owns authentication, AGENTS.md §14)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        throw acp.RequestError.authRequired('not signed in');
      },
    });
    try {
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      const result = await collectStream(stream);
      expect(result.types).toEqual(['start', 'error']);
      expect(result.message.errorMessage).toContain(AUTH_ERROR_HINT);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: rate limit reported through onResponse (Vibe -31001)', () => {
  const rateLimitScript: PromptScript = async () => {
    throw new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please', {
      provider: 'mistral',
      model: 'devstral-small',
    });
  };

  /** Runs one turn; returns the outcome of the stream. */
  async function runTurn(
    h: ProviderHarness,
    onResponse: unknown,
    signal?: AbortSignal
  ): Promise<{ types: string[]; message: AssistantMessage }> {
    const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
      sessionId: 'pi-1',
      onResponse,
      signal,
    } as SimpleStreamOptions);
    const { types, message } = await collectStream(stream);
    return { types, message };
  }

  it('calls onResponse once with {status 429, headers {}} and the served model BEFORE the error event', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    try {
      const order: string[] = [];
      const calls: unknown[][] = [];
      const onResponse = vi.fn((...args: unknown[]) => {
        calls.push(args);
        order.push('onResponse');
      });
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        onResponse,
      });
      for await (const event of stream) order.push(event.type);
      const message = await stream.result();
      expect(order).toEqual(['start', 'onResponse', 'error']);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual([{ status: 429, headers: {} }, MODEL]);
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
    } finally {
      await h.provider.dispose();
    }
  });

  it('also reports a regex-classified quota error (text path)', async () => {
    const h = makeProvider({
      promptScript: async () => {
        throw new acp.RequestError(-32000, 'HTTP 429: Mistral quota exceeded, retry later');
      },
    });
    try {
      const onResponse = vi.fn();
      await runTurn(h, onResponse);
      expect(onResponse).toHaveBeenCalledTimes(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('a throwing and a rejecting onResponse leave the stream outcome identical', async () => {
    const outcomes: Array<{
      types: string[];
      stopReason: string;
      errorMessage: string | undefined;
    }> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const onResponse of [
        undefined,
        (): void => {
          throw new Error('sync boom');
        },
        (): Promise<void> => Promise.reject(new Error('async boom')),
      ]) {
        const h = makeProvider({ promptScript: rateLimitScript });
        try {
          const { types, message } = await runTurn(h, onResponse);
          outcomes.push({
            types,
            stopReason: message.stopReason,
            errorMessage: message.errorMessage,
          });
        } finally {
          await h.provider.dispose();
        }
      }
      await sleep(20);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(outcomes[0]).toEqual({
      types: ['start', 'error'],
      stopReason: 'error',
      errorMessage: `${QUOTA_ERROR_PREFIX}: Slow down, please`,
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[2]).toEqual(outcomes[0]);
    expect(unhandled).toEqual([]);
  });

  it('does not call onResponse for auth errors, protocol errors, successful or aborted turns', async () => {
    const scripts: Array<[string, PromptScript]> = [
      [
        'auth',
        async () => {
          throw acp.RequestError.authRequired('not signed in');
        },
      ],
      [
        'protocol',
        async () => {
          throw new acp.RequestError(-32000, 'boom');
        },
      ],
      ['success', textTurnScript],
    ];
    for (const [label, promptScript] of scripts) {
      const h = makeProvider({ promptScript });
      try {
        const onResponse = vi.fn();
        await runTurn(h, onResponse);
        expect(onResponse, label).not.toHaveBeenCalled();
      } finally {
        await h.provider.dispose();
      }
    }

    // aborted turn: the prompt is cancelled, not failed
    const h = makeProvider({
      promptScript: () =>
        new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        }),
    });
    try {
      const onResponse = vi.fn();
      const controller = new AbortController();
      const done = runTurn(h, onResponse, controller.signal);
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      const { message } = await done;
      expect(message.stopReason).toBe('aborted');
      expect(onResponse).not.toHaveBeenCalled();
    } finally {
      await h.provider.dispose();
    }
  });

  it('works without onResponse (undefined or not a function)', async () => {
    for (const onResponse of [undefined, 'nope', 42]) {
      const h = makeProvider({ promptScript: rateLimitScript });
      try {
        const { message } = await runTurn(h, onResponse);
        expect(message.stopReason).toBe('error');
        expect(message.errorMessage!.startsWith(QUOTA_ERROR_PREFIX)).toBe(true);
      } finally {
        await h.provider.dispose();
      }
    }
  });

  it('a never-resolving onResponse does not keep the stream open', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(() => new Promise<void>(() => {}));
      const pending = runTurn(h, onResponse);
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(5_000);
      const { message } = await pending;
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('reports a quota failure of the last-resort path (turn crashed before it started)', async () => {
    const h = makeProvider();
    try {
      const onResponse = vi.fn();
      // the pool cannot hand out a process: runTurn rejects before startTurn
      (h.provider as unknown as { ensureResources: () => Promise<void> }).ensureResources =
        async () => {
          throw new AcpClientError('quota', `${QUOTA_ERROR_PREFIX}: early`);
        };
      const { types, message } = await runTurn(h, onResponse);
      expect(types).toEqual(['error']);
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: early`);
      expect(onResponse).toHaveBeenCalledTimes(1);
      expect(onResponse).toHaveBeenCalledWith({ status: 429, headers: {} }, MODEL);
    } finally {
      await h.provider.dispose();
    }
  });

  it('an abort during the onResponse wait ends the stream as aborted, once, without a second report', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(() => new Promise<void>(() => {}));
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        onResponse,
        signal: controller.signal,
      });
      const collected = collectStream(stream);
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      controller.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      const { types, message } = await collected;
      expect(message.stopReason).toBe('aborted');
      expect(types.filter((t) => t === 'error' || t === 'done')).toEqual(['error']);
      expect(types.at(-1)).toBe('error');
      expect(onResponse).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('an abort before the quota failure settles reports nothing and ends aborted', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = makeProvider({
      promptScript: async () => {
        await gate;
        throw new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please');
      },
    });
    try {
      const onResponse = vi.fn();
      const controller = new AbortController();
      const done = runTurn(h, onResponse, controller.signal);
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      controller.abort();
      release();
      const { types, message } = await done;
      expect(message.stopReason).toBe('aborted');
      expect(types.filter((t) => t === 'error' || t === 'done')).toHaveLength(1);
      expect(onResponse).not.toHaveBeenCalled();
    } finally {
      release();
      await h.provider.dispose();
    }
  });

  it('waits for an asynchronous onResponse before the error event', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const order: string[] = [];
      const onResponse = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              order.push('spy-resolved');
              resolve();
            }, 100);
          })
      );
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        onResponse,
      });
      const consumed = (async () => {
        for await (const event of stream) order.push(event.type);
      })();
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      expect(order).toEqual(['start']);
      await vi.advanceTimersByTimeAsync(100);
      await consumed;
      expect(order).toEqual(['start', 'spy-resolved', 'error']);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('a callback that rejects after the wait timed out is not an unhandled rejection', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new Error('late boom')), 3_000);
          })
      );
      const pending = runTurn(h, onResponse);
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(1_500);
      const { message } = await pending;
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
      await vi.advanceTimersByTimeAsync(5_000); // the rejection fires after the timeout won
      vi.useRealTimers();
      await sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
      await h.provider.dispose();
    }
  });

  it('reports to the onResponse of the continuation call, not the first call', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        throw new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please');
      },
    });
    try {
      const firstSpy = vi.fn();
      const secondSpy = vi.fn();
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run the tool')]), {
          sessionId: 'pi-1',
          onResponse: firstSpy,
        })
      );
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a parked toolCall');
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('run the tool'), first.message, toolResult(call.id, 'echo', 'out')]),
          { sessionId: 'pi-1', onResponse: secondSpy }
        )
      );
      expect(second.message.stopReason).toBe('error');
      expect(second.message.errorMessage).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);
      expect(secondSpy).toHaveBeenCalledTimes(1);
      expect(secondSpy).toHaveBeenCalledWith({ status: 429, headers: {} }, MODEL);
      expect(firstSpy).not.toHaveBeenCalled();
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() during the onResponse wait neither throws nor ends the stream twice', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const onResponse = vi.fn(() => new Promise<void>(() => {}));
      const collected = collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1', onResponse })
      );
      await vi.waitFor(() => expect(onResponse).toHaveBeenCalledTimes(1));
      // dispose() may itself wait on (faked) timers: advance while it runs
      const disposed = h.provider.dispose();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(disposed).resolves.toBeUndefined();
      const { types } = await collected;
      expect(types.filter((t) => t === 'error' || t === 'done')).toHaveLength(1);
      expect(onResponse).toHaveBeenCalledTimes(1);
      expect(h.anomalies).toEqual([]);
    } finally {
      vi.useRealTimers();
      await h.provider.dispose();
    }
  });

  it('calls onResponse as a method of the options object (this is preserved)', async () => {
    const h = makeProvider({ promptScript: rateLimitScript });
    try {
      const seen: unknown[] = [];
      const options = {
        sessionId: 'pi-1',
        marker: 'the-options',
        onResponse(this: { marker: string }, response: { status: number }): void {
          seen.push([this, this.marker, response.status]);
        },
      };
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), options as SimpleStreamOptions)
      );
      expect(message.stopReason).toBe('error');
      expect(seen).toEqual([[options, 'the-options', 429]]);
      expect(h.anomalies).toEqual([]);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: turn scope of the bridge de-dup cache (ADR-0006)', () => {
  it('does not reuse a cached tool result across tool rounds: an identical call in a later round parks again (new turn scope) and gets the new result', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        const client = await h.mcpClient();
        // round 1: parks, becomes the Pi toolCall of the first stream
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'same' });
        const r1 = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'same' },
        })) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `round1:${r1.content[0].text}` },
        });
        // round 2: identical args, but the NEXT Pi tool round — must park again
        await sendToolCallUpdate(agent, sessionId, 'effect-2', { text: 'same' });
        const r2 = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'same' },
        })) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ` round2:${r2.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('go')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call1 = first.message.content.find((b) => b.type === 'toolCall');
      if (call1?.type !== 'toolCall') throw new Error('expected a toolCall in round 1');
      expect(call1.arguments).toEqual({ text: 'same' });

      // Pi answers round 1 -> continueToolResults on the same parked prompt
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('go'), first.message, toolResult(call1.id, 'echo', 'first')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      // the identical repeat in the next tool round must NOT get the cached
      // 'first' result: it parks again under a new turn scope (new callId)
      expect(second.message.stopReason).toBe('toolUse');
      const call2 = second.message.content.find((b) => b.type === 'toolCall');
      if (call2?.type !== 'toolCall') throw new Error('expected a toolCall in round 2');
      expect(call2.id).not.toBe(call1.id);
      expect(call2.arguments).toEqual({ text: 'same' });
      // the round-1 continuation text streamed into the second message
      expect(
        second.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
      ).toContain('round1:first');
      expect(h.prompts()).toHaveLength(1); // still the same parked ACP prompt

      const stream3 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('go'),
          first.message,
          toolResult(call1.id, 'echo', 'first'),
          second.message,
          toolResult(call2.id, 'echo', 'second'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      const text = third.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toContain('round2:second'); // not the cached 'first'
      expect(text).not.toContain('round2:first');
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: model switch (ADR-0007)', () => {
  const sessionNewsAll = (h: ProviderHarness): number =>
    h.fake.agents.reduce(
      (n, agent) => n + agent.recorded.filter((r) => r.method === 'session/new').length,
      0
    );
  const promptsOf = (h: ProviderHarness, agentIndex: number) =>
    h.fake.agents[agentIndex]?.recorded.filter((r) => r.method === 'session/prompt') ?? [];

  it('switch rebuilds once, then the new model can delta on its own session', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(sessionNewsAll(h)).toBe(1);

      // model switch -> rebuild on a second vibe-acp process (pool key = alias)
      const stream2 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('hi'), first.message, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(sessionNewsAll(h)).toBe(2);
      expect(h.fake.spawns[1].env[VIBE_ENV.ACTIVE_MODEL]).toBe('mistral-medium-3.5');

      // the state must now carry the NEW alias: the next call on MODEL2 is a
      // delta on the second session, not another rebuild
      const stream3 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('hi'), first.message, user('again'), second.message, user('more')]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(sessionNewsAll(h)).toBe(2); // no third session
      const promptsAgent2 = promptsOf(h, 1);
      expect(promptsAgent2).toHaveLength(2);
      expect(promptsAgent2[1].params.prompt[0].text).toBe('more'); // delta, not full transcript
    } finally {
      await h.provider.dispose();
    }
  });

  it('switch with a per-model system prompt rebuilds once, then the new model deltas (Pi >= 1.9.1 names the model in the prompt)', async () => {
    // Pi >= 1.9.1 puts "You are powered by the model <name> ..." into the system
    // prompt, so the prompt text changes together with the model. The switch must
    // cost exactly one rebuild; the stored digest then belongs to the new prompt.
    const promptFor = (model: Model<Api>) =>
      `${SYSTEM_PROMPT}\nYou are powered by the model ${model.name} (id: ${model.id}).`;
    const ctxFor = (model: Model<Api>, messages: Message[]) =>
      normalizeContext({ systemPrompt: promptFor(model), messages, tools: TOOLS });
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, ctxFor(MODEL, [user('hi')]), { sessionId: 'pi-1' })
      );
      expect(sessionNewsAll(h)).toBe(1);

      const second = await collectStream(
        h.provider.streamSimple(
          MODEL2,
          ctxFor(MODEL2, [user('hi'), first.message, user('again')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(sessionNewsAll(h)).toBe(2);

      const third = await collectStream(
        h.provider.streamSimple(
          MODEL2,
          ctxFor(MODEL2, [user('hi'), first.message, user('again'), second.message, user('more')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(third.message.stopReason).toBe('stop');
      expect(sessionNewsAll(h)).toBe(2); // the new prompt digest was stored: no third session
      const promptsAgent2 = promptsOf(h, 1);
      expect(promptsAgent2).toHaveLength(2);
      expect(promptsAgent2[1].params.prompt[0].text).toBe('more');
    } finally {
      await h.provider.dispose();
    }
  });

  it('switch rebuilds once, then the new model can continueToolResults on its parked prompt', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        const promptText = params.prompt[0]?.type === 'text' ? params.prompt[0].text : '';
        if (!promptText.includes('tool please')) return textTurnScript(params, agent, fake);
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'hi' },
        })) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `tool said: ${result.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');

      // switch to MODEL2, which parks a tool batch on the second process
      const stream2 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('hi'), first.message, user('tool please')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('toolUse');
      const call = second.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');
      expect(sessionNewsAll(h)).toBe(2);

      // answering the batch on MODEL2 must continue the SAME parked prompt
      // (no rebuild: the state carries the new alias after the switch)
      const stream3 = h.provider.streamSimple(
        MODEL2,
        contextOf([
          user('hi'),
          first.message,
          user('tool please'),
          second.message,
          toolResult(call.id, 'echo', 'tool output'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(third.message.content).toEqual([{ type: 'text', text: 'tool said: tool output' }]);
      expect(sessionNewsAll(h)).toBe(2); // no rebuild after the switch
      expect(promptsOf(h, 1)).toHaveLength(1); // no new prompt: the parked one resumed
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider: resource creation races (one bridge/pool, dispose during ensure)', () => {
  it('creates exactly one bridge and one vibe-acp child for concurrent first calls', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('a')]), {
        sessionId: 'pi-1',
      });
      const stream2 = h.provider.streamSimple(MODEL, contextOf([user('b')]), {
        sessionId: 'pi-2',
      });
      const [first, second] = await Promise.all([collectStream(stream1), collectStream(stream2)]);
      expect(first.message.stopReason).toBe('stop');
      expect(second.message.stopReason).toBe('stop');
      // both turns shared ONE memoized resource creation: no leaked second bridge
      expect(h.bridgeCount()).toBe(1);
      expect(h.fake.spawns).toHaveLength(1); // one pool child serves both sessions
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose() during resource creation closes what was created and rejects the call', async () => {
    const fake = makeFakeSpawn({ promptScript: textTurnScript });
    let bridgeClosed = false;
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: (bridge: McpBridge) => void;
    const gate = new Promise<McpBridge>((resolve) => {
      release = resolve;
    });
    const provider = new MistralProvider({
      config: CONFIG,
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir: LOG_DIR,
      createBridge: async (_options: CreateMcpBridgeOptions) => {
        started();
        const b = await gate;
        const origClose = b.close.bind(b);
        b.close = async () => {
          bridgeClosed = true;
          await origClose();
        };
        bridges.push(b);
        return b;
      },
    });
    try {
      const stream = provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      await startedP; // the bridge creation is in flight
      await provider.dispose(); // dispose while ensureResources() is awaiting
      release(await createMcpBridge({ batchWindowMs: 30 })); // creation completes after dispose
      const result = await collectStream(stream); // must settle, not hang
      expect(result.types).toContain('error');
      expect(result.message.stopReason).toBe('error');
      // the bridge created after dispose was closed again (no orphaned socket)
      expect(bridgeClosed).toBe(true);
      // no vibe-acp child was spawned for the disposed provider
      expect(fake.spawns).toHaveLength(0);
    } finally {
      await provider.dispose();
    }
  });
});

describe('MistralProvider: resource creation overlapped by openSession() (S5)', () => {
  it.each(['createBridge', 'closeDefaultScope'] as const)(
    'openSession() while %s is pending: the stale creation closes its bridge, creates no pool, installs nothing and fails with a protocol error',
    async (gatedStep) => {
      const fake = makeFakeSpawn({ promptScript: textTurnScript });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached!: () => void;
      const reachedGate = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const created: McpBridge[] = [];
      const closed: McpBridge[] = [];
      const provider = new MistralProvider({
        config: CONFIG,
        cwd: CWD,
        aliasByApiId: ALIAS_BY_API_ID,
        spawnChild: fake.spawnChild,
        onAnomaly: () => {},
        logDir: LOG_DIR,
        createBridge: async (options: CreateMcpBridgeOptions) => {
          const first = created.length === 0;
          if (first && gatedStep === 'createBridge') {
            reached();
            await gate;
          }
          const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
          bridges.push(bridge);
          created.push(bridge);
          const originalClose = bridge.close.bind(bridge);
          bridge.close = async () => {
            closed.push(bridge);
            await originalClose();
          };
          if (first && gatedStep === 'closeDefaultScope') {
            const originalCloseDefaultScope = bridge.closeDefaultScope.bind(bridge);
            bridge.closeDefaultScope = async () => {
              reached();
              await gate;
              await originalCloseDefaultScope();
            };
          }
          return bridge;
        },
      });
      const state = provider as unknown as { bridge: unknown; pool: unknown };
      try {
        const stale = provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
        await reachedGate; // the first creation is parked at the gated step
        await provider.openSession(); // a new Pi session resets the resources meanwhile
        release();
        const result = await collectStream(stale);
        expect(result.message.stopReason).toBe('error');
        // a clean protocol failure, not a null dereference inside createResources
        expect(result.message.errorMessage).toContain('resources were reset during startup');
        // nothing of the stale run is installed, no vibe-acp child was spawned for it
        expect(state.bridge).toBeNull();
        expect(state.pool).toBeNull();
        expect(fake.spawns).toHaveLength(0);
        // the stale run's own bridge was closed (no orphaned listener, AGENTS.md §15)
        expect(closed).toContain(created[0]);
        // the provider stays usable: the next turn builds fresh resources
        const next = await collectStream(
          provider.streamSimple(MODEL, contextOf([user('again')]), { sessionId: 'pi-2' })
        );
        expect(next.message.stopReason).toBe('stop');
        expect(created).toHaveLength(2);
      } finally {
        await provider.dispose();
      }
    }
  );
});

describe('MistralProvider: resource creation check-and-assign is atomic (C1)', () => {
  // The stale check and the field assignments in createResources must have no
  // await between them. openSession() is fired a few microtasks after
  // closeDefaultScope() settles, which lands in a gap if one exists; the exact
  // tick depends on the implementation, so every hop count is tried.
  it.each([0, 1, 2, 3, 4])(
    'openSession() %i microtask(s) after closeDefaultScope() never leaves a stale bridge or pool installed',
    async (hops) => {
      const fake = makeFakeSpawn({ promptScript: textTurnScript });
      let firstClosed = false;
      const created: McpBridge[] = [];
      const provider: MistralProvider = new MistralProvider({
        config: CONFIG,
        cwd: CWD,
        aliasByApiId: ALIAS_BY_API_ID,
        spawnChild: fake.spawnChild,
        onAnomaly: () => {},
        logDir: LOG_DIR,
        createBridge: async (options: CreateMcpBridgeOptions) => {
          const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
          bridges.push(bridge);
          created.push(bridge);
          if (created.length === 1) {
            const originalCloseDefaultScope = bridge.closeDefaultScope.bind(bridge);
            bridge.closeDefaultScope = async () => {
              await originalCloseDefaultScope();
              let chain: Promise<void> = Promise.resolve();
              for (let i = 0; i < hops; i += 1) chain = chain.then(() => undefined);
              void chain.then(() => {
                void provider.openSession();
              });
            };
            const originalClose = bridge.close.bind(bridge);
            bridge.close = async () => {
              firstClosed = true;
              await originalClose();
            };
          }
          return bridge;
        },
      });
      const state = provider as unknown as { bridge: unknown; pool: unknown };
      try {
        const first = provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
        await collectStream(first); // settles either way (stale failure or served turn)
        await sleep(20); // let the background openSession() teardown finish
        // the reset must win: either the first creation was stale (nothing installed)
        // or its resources were installed and then disposed by the reset
        expect(state.bridge).toBeNull();
        expect(state.pool).toBeNull();
        expect(firstClosed).toBe(true);
      } finally {
        await provider.dispose();
      }
    }
  );
});

describe('MistralProvider: default scope listener (F8)', () => {
  it('closes the idle default scope listener in provider mode, while the session scope serves', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      // the default scope is never handed to Vibe (only its name feeds the allowlist
      // glob, ADR-0018): its port must not stay open for the provider's lifetime
      await expectPortRefused(h.bridge().url);
      const news = h.fake.agents
        .flatMap((a) => a.recorded)
        .filter((r) => r.method === 'session/new');
      const sessionUrl = urlOfSessionNew(news[0]);
      expect(sessionUrl).not.toBe(h.bridge().url);
      const client = await connectScopeClient(sessionUrl, bearerOfSessionNew(news[0]));
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider: per-process debug log files (AGENTS.md §15)', () => {
  it('writes the bridge log to mcp-bridge-<pid>.jsonl and the pool log to vibe-acp-<alias>-<pid>-<n>.jsonl', async () => {
    const fake = makeFakeSpawn({ promptScript: textTurnScript });
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-debug-logs-'));
    const provider = new MistralProvider({
      config: { ...CONFIG, debug: true },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir,
      createBridge: async (options: CreateMcpBridgeOptions) => {
        const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
        bridges.push(bridge);
        return bridge;
      },
    });
    try {
      await collectStream(
        provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(readdirSync(logDir).sort()).toEqual([
        `mcp-bridge-${process.pid}.jsonl`,
        `vibe-acp-devstral-small-${process.pid}-1.jsonl`,
      ]);
    } finally {
      await provider.dispose();
    }
  });
});

describe.skipIf(process.platform === 'win32')(
  'MistralProvider: debug log file permissions (F6)',
  () => {
    it('writes mcp-bridge-<pid>.jsonl 0600 in a 0700 log directory even under a permissive umask', async () => {
      const previousUmask = process.umask(0o022);
      const fake = makeFakeSpawn({ promptScript: textTurnScript });
      const logDir = join(
        mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-log-perms-')),
        'logs',
        'mistral-bridge'
      );
      const provider = new MistralProvider({
        config: { ...CONFIG, debug: true },
        cwd: CWD,
        aliasByApiId: ALIAS_BY_API_ID,
        spawnChild: fake.spawnChild,
        onAnomaly: () => {},
        logDir,
        createBridge: async (options: CreateMcpBridgeOptions) => {
          const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
          bridges.push(bridge);
          return bridge;
        },
      });
      try {
        await collectStream(
          provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
        );
        expect(statSync(logDir).mode & 0o777).toBe(0o700);
        for (const name of readdirSync(logDir)) {
          expect([name, statSync(join(logDir, name)).mode & 0o777]).toEqual([name, 0o600]);
        }
        expect(readdirSync(logDir)).toContain(`mcp-bridge-${process.pid}.jsonl`);
      } finally {
        process.umask(previousUmask);
        await provider.dispose();
      }
    });
  }
);

describe('MistralProvider: debug logger lifetime', () => {
  function makeDebugProvider(
    logDir: string,
    gateCreateBridge?: { reached: () => void; gate: Promise<void> }
  ): MistralProvider {
    return new MistralProvider({
      config: { ...CONFIG, debug: true },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: makeFakeSpawn({ promptScript: textTurnScript }).spawnChild,
      onAnomaly: () => {},
      logDir,
      createBridge: async (options: CreateMcpBridgeOptions) => {
        if (gateCreateBridge) {
          gateCreateBridge.reached();
          await gateCreateBridge.gate;
        }
        const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
        bridges.push(bridge);
        return bridge;
      },
    });
  }

  it('a stale resource creation leaves no debug logger behind', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-stale-logger-'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const reachedGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const provider = makeDebugProvider(logDir, { reached, gate });
    const state = provider as unknown as { debugLogger: unknown };
    try {
      const stale = provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' });
      await reachedGate; // the creation is parked inside createBridge
      await provider.openSession(); // the resources are reset meanwhile
      release();
      const result = await collectStream(stale);
      expect(result.message.errorMessage).toContain('resources were reset during startup');
      expect(state.debugLogger).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });

  it('openSession() and dispose() drop the debug logger of the discarded bridge', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-dropped-logger-'));
    const provider = makeDebugProvider(logDir);
    const state = provider as unknown as { debugLogger: unknown };
    try {
      await collectStream(
        provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(state.debugLogger).toBeTypeOf('function');
      await provider.openSession();
      expect(state.debugLogger).toBeUndefined();
    } finally {
      await provider.dispose();
    }
    expect(state.debugLogger).toBeUndefined();
  });
});

describe('MistralProvider: session_scope debug event', () => {
  it('links the ACP session id to the scope label in the bridge debug log, content-free', async () => {
    const fake = makeFakeSpawn({ promptScript: textTurnScript });
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-session-scope-'));
    const provider = new MistralProvider({
      config: { ...CONFIG, debug: true },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir,
      createBridge: async (options: CreateMcpBridgeOptions) => {
        const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
        bridges.push(bridge);
        return bridge;
      },
    });
    try {
      await collectStream(
        provider.streamSimple(MODEL, contextOf([user('SECRET-PROMPT-TEXT')]), {
          sessionId: 'pi-1',
        })
      );
      const text = readFileSync(join(logDir, `mcp-bridge-${process.pid}.jsonl`), 'utf8');
      const entries = text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const link = entries.find((entry) => entry.ev === 'session_scope');
      expect(link).toMatchObject({
        ev: 'session_scope',
        acpSessionId: 'sess-1',
        scope: 1,
        mcpServer: 'pi_1',
      });
      expect(text).not.toContain('SECRET-PROMPT-TEXT');
    } finally {
      await provider.dispose();
    }
  });
});

describe('MistralProvider: heartbeat debug events (ADR-0031)', () => {
  it('records the keep-alive indicator and every beat in the bridge debug log, content-free', async () => {
    const fake = makeFakeSpawn({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        // first action of the turn: no open block, so the indicator opens
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'wait-1',
          title: 'self.wait',
          status: 'in_progress',
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
        });
        await sleep(190); // indicator at ~40 ms, then empty beats
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'wait-1',
          status: 'completed',
        });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done' },
        });
        return { stopReason: 'end_turn' };
      },
    });
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-provider-heartbeat-log-'));
    const provider = new MistralProvider({
      config: { ...CONFIG, debug: true, heartbeatIntervalMs: 40 },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir,
      createBridge: async (options: CreateMcpBridgeOptions) => {
        const bridge = await createMcpBridge({ batchWindowMs: 30, ...options });
        bridges.push(bridge);
        return bridge;
      },
    });
    try {
      await collectStream(
        provider.streamSimple(MODEL, contextOf([user('SECRET-PROMPT-TEXT')]), {
          sessionId: 'pi-1',
        })
      );
      const text = readFileSync(join(logDir, `mcp-bridge-${process.pid}.jsonl`), 'utf8');
      const entries = text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const heartbeats = entries.filter((entry) => entry.ev === 'heartbeat');
      // the indicator exactly once, first; every later beat is a plain beat
      expect(heartbeats[0]).toMatchObject({
        ev: 'heartbeat',
        kind: 'indicator',
        acpSessionId: 'sess-1',
      });
      expect(heartbeats.filter((entry) => entry.kind === 'indicator')).toHaveLength(1);
      expect(heartbeats.filter((entry) => entry.kind === 'beat').length).toBeGreaterThanOrEqual(1);
      for (const entry of heartbeats) expect(typeof entry.t).toBe('string');
      // content-free: neither the prompt nor the indicator wording is logged
      expect(text).not.toContain('SECRET-PROMPT-TEXT');
      expect(text).not.toContain('keeping the stream alive');
    } finally {
      await provider.dispose();
    }
  });
});

// The gate's eligibility snapshot can lose a race against the watched tool
// call's terminal update, so emitHeartbeat re-checks at emit time; this pins
// that re-check directly (it also guards the indicator line, ADR-0031).
describe('MistralProvider: emit-time heartbeat eligibility re-check', () => {
  it('drops a beat whose tool phase already ended - no event, no indicator (cast)', async () => {
    const provider = new MistralProvider({
      config: { ...CONFIG, heartbeatIntervalMs: 40 },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: makeFakeSpawn({}).spawnChild,
      onAnomaly: () => {},
    });
    try {
      let emitted = 0;
      (
        provider as unknown as {
          emit(live: unknown, event: unknown): void;
        }
      ).emit = () => {
        emitted += 1;
      };
      const internals = provider as unknown as { emitHeartbeat(live: unknown): void };
      // an open text block would normally receive the empty-delta beat; the
      // session state is what the re-check must trust over the snapshot
      const live = {
        current: {
          ended: false,
          openText: 0,
          openThinking: null,
          message: { role: 'assistant', content: [] },
        },
        session: { hasActiveToolCalls: () => false },
      };
      internals.emitHeartbeat(live);
      expect(emitted).toBe(0);
    } finally {
      await provider.dispose();
    }
  });
});

// While the gate is suspended in a yield (the consumer handles an event) no
// wake promise is armed, so a re-attach wake arrived at a moment it could not
// reach - the gate kept its expired beat window. The wake is now latched and
// consumed at the next loop top (release review finding, 2026-12-14).
describe('MistralProvider: heartbeat gate wake latch', () => {
  it('honors a wake requested while the gate is suspended in a yield: the beat window restarts, no stale beat fires', async () => {
    const provider = new MistralProvider({
      config: { ...CONFIG, heartbeatIntervalMs: 40 },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: makeFakeSpawn({}).spawnChild,
      onAnomaly: () => {},
    });
    try {
      type FakeLive = {
        current: {
          ended: boolean;
          openText: number | null;
          openThinking: number | null;
          openThinkingSynthetic: boolean;
          message: { role: string; content: unknown[] };
          stream: unknown[];
        };
        session: { hasActiveToolCalls(): boolean };
        lastEmitAt?: number | undefined;
        wakeHeartbeatGate?: (() => void) | undefined;
        wakeRequested?: boolean | undefined;
        prompt: AsyncIterable<unknown>;
      };
      // holder object: a closure-assigned variable is narrowed to never by tsc
      const resolver: { pending?: (r: IteratorResult<unknown>) => void } = {};
      const live: FakeLive = {
        current: {
          ended: false,
          openText: 0,
          openThinking: null,
          openThinkingSynthetic: false,
          message: { role: 'assistant', content: [{ type: 'text', text: '' }] },
          stream: [],
        },
        session: { hasActiveToolCalls: () => true },
        prompt: {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise<IteratorResult<unknown>>((resolve) => {
                resolver.pending = resolve;
              }),
          }),
        },
      };
      const internals = provider as unknown as {
        heartbeatGate(l: unknown): AsyncGenerator<unknown>;
      };
      const gate = internals.heartbeatGate(live);
      const first = gate.next();
      resolver.pending?.({ done: false, value: { kind: 'event-1' } });
      // the gate is now suspended in the yield: no wake promise is armed
      expect((await first).value).toEqual({ kind: 'event-1' });
      // the re-attach wake arrives in that window (latched request)
      live.wakeRequested = true;
      live.wakeHeartbeatGate?.();
      await sleep(50); // the pre-wake beat window (40 ms) has fully expired
      const second = gate.next(); // the gate resumes: the wake must be honored
      await sleep(20); // less than one fresh interval
      expect(live.current.stream).toEqual([]); // no beat from the expired window
      resolver.pending?.({ done: true, value: undefined });
      expect((await second).done).toBe(true);
    } finally {
      await provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: late events while parked (ADR-0002)', () => {
  it('events arriving while the turn is parked never mutate the delivered message and are replayed into the continuation stream', async () => {
    const h = makeProvider({
      promptScript: async (params, agent) => {
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        const result = (await pending) as { content: Array<{ text?: string }> };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `after tool (${result.content[0]?.text})` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');
      const deliveredContent = JSON.stringify(first.message.content);
      const deliveredUsage = { ...first.message.usage };

      // late events while the prompt is parked (no stream attached): a usage
      // update and a text chunk from the still-running ACP prompt
      const agent = h.fake.agents[0].agentCtx;
      if (!agent) throw new Error('fake agent has no client context yet');
      await sendUpdate(agent, 'sess-1', {
        sessionUpdate: 'usage_update',
        used: 999,
        size: 1000,
        cost: { amount: 0, currency: 'USD' },
        _meta: {
          promptTokens: 900,
          completionTokens: 99,
          cachedTokens: 0,
          totalTokens: 999,
          steps: 1,
        },
      });
      await sendUpdate(agent, 'sess-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'late ' },
      });
      await sleep(150); // let the parked consume loop process them

      // the delivered assistant message must be untouched by the late events
      expect(JSON.stringify(first.message.content)).toBe(deliveredContent);
      expect(first.message.usage).toEqual(deliveredUsage);

      // continue: deliver the toolResult; the parked prompt finishes
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, toolResult(call.id, 'echo', 'tool output')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      // the late events were replayed into the continuation stream, not lost
      expect(second.message.content).toEqual([
        { type: 'text', text: 'late after tool (tool output)' },
      ]);
      // and the delivered message is still untouched
      expect(JSON.stringify(first.message.content)).toBe(deliveredContent);
      expect(first.message.usage).toEqual(deliveredUsage);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider: openSession and the no-live batch anomaly', () => {
  it('openSession resets bridge/pool/session state; a batch with no running ACP prompt is an anomaly, not a crash', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('stop');
      expect(h.bridgeCount()).toBe(1);

      // a bridge tool call while no ACP prompt is running: it parks, the
      // batch fires, but there is no live turn to attach it to -> anomaly,
      // and the pre-timeout still answers the parked call
      const client = await h.mcpClient();
      const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'orphan' } });
      await waitFor(
        () => h.anomalies.some((a) => a.includes('no running ACP prompt')),
        'no-live batch anomaly'
      );
      const orphan = (await pending) as { isError?: boolean };
      expect(orphan.isError).toBe(true); // pre-timeout answered it

      // session_start: fresh bridge + pool, cleared session state (lazy:
      // the bridge is only recreated on the next call)
      await h.provider.openSession();
      expect(h.bridgeCount()).toBe(1);
      const stream2 = h.provider.streamSimple(MODEL, contextOf([user('hi again')]), {
        sessionId: 'pi-2',
      });
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.bridgeCount()).toBe(2); // a fresh bridge was created
      expect(h.sessionNews()).toBe(2); // ... on a fresh pooled process
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: steering abandons a parked prompt (ADR-0003)', () => {
  it('steering while parked: the old prompt is cancelled, parked calls released with an error, and the new user message rebuilds on a fresh session', async () => {
    // what the parked MCP call resolved to once the provider released it
    let released: { isError: boolean | undefined; text: string | undefined } | null = null;
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        // park only on the FIRST prompt (harness-wide count); the steering
        // rebuild prompt must not park again on the fresh session
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        // the call parks; the provider answers it when the turn is abandoned
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'hi' },
        })) as { content: Array<{ text?: string }>; isError?: boolean };
        released = { isError: result.isError, text: result.content[0]?.text };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `tool returned: ${result.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      // first turn parks a tool batch
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');
      expect(h.prompts()).toHaveLength(1);

      // steering: a NEW user message after the parked assistant message (and NO
      // toolResult for the parked call) -> decideFlow rebuilds (ADR-0003). The
      // old prompt must be cancelled and the parked call released with an
      // error so it does not resolve into the new stream.
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, user('forget it, do something else')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      // the abandoned turn's trailing output must NOT leak into the new stream
      expect(second.message.content).toEqual([]);
      // the parked call was released with an isError result naming the reason
      expect(released).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
      // the old ACP session was cancelled, a new one created on the SAME
      // pooled process (same model alias -> no new spawn)
      expect(h.sessionNews()).toBe(2);
      expect(h.prompts()).toHaveLength(2); // old parked prompt + fresh prompt
      expect(h.fake.spawns).toHaveLength(1);
      // the provider sent session/cancel to the old session
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('steering mid-turn: the abandoned consume loop cannot corrupt the session state (the next call deltas)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        const sessionId = params.sessionId;
        if (fake.promptCount === 1) {
          // first prompt parks a tool call; the steering rebuild releases it,
          // and the abandoned prompt only settles AFTER the new turn is up
          await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
          const client = await h.mcpClient();
          await client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
          await sleep(300);
          return { stopReason: 'end_turn' };
        }
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `answer ${fake.promptCount}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');

      // steering while parked -> rebuild on a fresh session
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, user('forget it, do something else')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(second.message.content).toEqual([{ type: 'text', text: 'answer 2' }]);
      expect(h.sessionNews()).toBe(2);

      // let the abandoned prompt settle (its consume loop finishes late)
      await sleep(400);

      // the next call must DELTA on the new session (state not corrupted by
      // the abandoned loop's finishTurn): same session, prompt = new message only
      const stream3 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('run tool'),
          first.message,
          user('forget it, do something else'),
          second.message,
          user('more'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(third.message.content).toEqual([{ type: 'text', text: 'answer 3' }]);
      expect(h.sessionNews()).toBe(2); // no extra rebuild
      expect(h.prompts()).toHaveLength(3); // third prompt on the SAME ACP session
      expect(h.prompts()[2].params.prompt[0].text).toBe('more'); // delta = new message only
    } finally {
      await h.provider.dispose();
    }
  });

  it('model switch while parked: old prompt is cancelled, parked calls released, new model rebuilds on its own process', async () => {
    let released: { isError: boolean | undefined; text: string | undefined } | null = null;
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        // park only on the FIRST prompt (harness-wide count, because the model
        // switch spawns a second agent whose own count would restart at 1)
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        const promptText = params.prompt[0]?.type === 'text' ? params.prompt[0].text : '';
        if (!promptText.includes('run tool')) return { stopReason: 'end_turn' };
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'hi' },
        })) as { content: Array<{ text?: string }>; isError?: boolean };
        released = { isError: result.isError, text: result.content[0]?.text };
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `tool returned: ${result.content[0].text}` },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a toolCall');

      // switch models while the tool is still parked -> rebuild on MODEL2
      // (parked assistant message + plain user message, no toolResult)
      const stream2 = h.provider.streamSimple(
        MODEL2,
        contextOf([user('run tool'), first.message, user('use the other model')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      // the old parked call was released (errored); the new model's prompt ran
      // without tool calls, so nothing lands in the new stream
      expect(second.message.content).toEqual([]);
      expect(released).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
      // a new session on a NEW process for the new model alias (ADR-0007)
      expect(h.sessionNews()).toBe(2);
      expect(h.fake.spawns).toHaveLength(2);
      expect(h.fake.spawns[1].env[VIBE_ENV.ACTIVE_MODEL]).toBe('mistral-medium-3.5');
      // the old session got session/cancel
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: review T5 #16 test gaps (ADR-0002/0003)', () => {
  it('partial toolResults (only some parked calls answered) rebuild instead of continuing', async () => {
    const parked: ParkedResult[] = [];
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'a' });
        await sendToolCallUpdate(agent, sessionId, 'effect-2', { path: '/x' });
        const client = await h.mcpClient();
        const p1 = client.callTool({ name: 'pi__echo', arguments: { text: 'a' } });
        const p2 = client.callTool({ name: 'pi__read', arguments: { path: '/x' } });
        const [r1, r2] = (await Promise.all([p1, p2])) as Array<{
          content: Array<{ text?: string }>;
          isError?: boolean;
        }>;
        parked.push(
          { isError: r1.isError, text: r1.content[0]?.text },
          { isError: r2.isError, text: r2.content[0]?.text }
        );
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tools')], [TOOLS[0], READ_TOOL]),
        { sessionId: 'pi-1' }
      );
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const calls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(calls).toHaveLength(2); // both parked calls in one batch

      // only ONE of the two parked calls gets a toolResult -> decideFlow
      // rebuilds (a partial answer is not a valid continuation)
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf(
          [
            user('run tools'),
            first.message,
            toolResult(calls[0].type === 'toolCall' ? calls[0].id : '', 'echo', 'out'),
          ],
          [TOOLS[0], READ_TOOL]
        ),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // fresh session, not a continuation
      // both parked calls were released with an error by the rebuild
      expect(parked).toEqual([
        { isError: true, text: 'turn abandoned: steering or model switch (ADR-0003)' },
        { isError: true, text: 'turn abandoned: steering or model switch (ADR-0003)' },
      ]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('second tool round on the resumed stream parks again (toolUse twice, then stop)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        // the SAME prompt runs two sequential tool rounds; each callTool parks
        // until the corresponding streamSimple delivers its toolResult
        for (const round of [1, 2]) {
          await sendToolCallUpdate(agent, sessionId, `effect-${round}`, { text: `r${round}` });
          const client = await h.mcpClient();
          const result = (await client.callTool({
            name: 'pi__echo',
            arguments: { text: `r${round}` },
          })) as { content: Array<{ text?: string }> };
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `after r${round}: ${result.content[0]?.text}` },
          });
        }
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('two rounds')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call1 = first.message.content.find((b) => b.type === 'toolCall');
      if (call1?.type !== 'toolCall') throw new Error('expected toolCall');

      // deliver round 1's result -> the same prompt continues and parks again
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('two rounds'), first.message, toolResult(call1.id, 'echo', 'output-1')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('toolUse'); // second round parked
      expect(
        second.message.content.some(
          (b) => b.type === 'text' && b.text.includes('after r1: output-1')
        )
      ).toBe(true);
      const call2 = second.message.content.find((b) => b.type === 'toolCall');
      if (call2?.type !== 'toolCall') throw new Error('expected second toolCall');
      expect(h.sessionNews()).toBe(1); // still the same ACP session/prompt

      // deliver round 2's result -> the prompt finishes
      const stream3 = h.provider.streamSimple(
        MODEL,
        contextOf([
          user('two rounds'),
          first.message,
          toolResult(call1.id, 'echo', 'output-1'),
          second.message,
          toolResult(call2.id, 'echo', 'output-2'),
        ]),
        { sessionId: 'pi-1' }
      );
      const third = await collectStream(stream3);
      expect(third.message.stopReason).toBe('stop');
      expect(
        third.message.content.some(
          (b) => b.type === 'text' && b.text.includes('after r2: output-2')
        )
      ).toBe(true);
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(1); // one prompt, three Pi turns
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort while parked: session cancelled + dirty, the parked call is released on the next rebuild', async () => {
    const parked: { current: ParkedResult | null } = { current: null };
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
        // capture the parked call's result whenever it resolves (release on
        // rebuild / pre-timeout), without blocking the prompt
        void pending.then((result) => {
          const r = result as { content: Array<{ text?: string }>; isError?: boolean };
          parked.current = { isError: r.isError, text: r.content[0]?.text };
        });
        // the prompt settles as cancelled when session/cancel arrives (abort)
        return new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        });
      },
    });
    try {
      const controller = new AbortController();
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('run tool')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');

      controller.abort(); // abort while the prompt is parked
      await waitFor(
        () => h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel').length >= 1,
        'session/cancel'
      );
      await sleep(150); // the cancelled prompt settles

      // the next call rebuilds (dirty) and releases the parked call
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('run tool'), first.message, user('again')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
      await waitFor(() => parked.current !== null, 'parked call released');
      expect(parked.current).toEqual({
        isError: true,
        text: 'turn abandoned: steering or model switch (ADR-0003)',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('pre-timeout while Pi still runs the tool: the parked call gets an isError budget answer, the next call rebuilds instead of hanging', async () => {
    const parked: { current: ParkedResult | null } = { current: null };
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'slow' });
        const client = await h.mcpClient();
        const result = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'slow' },
        })) as { content: Array<{ text?: string }>; isError?: boolean };
        parked.current = { isError: result.isError, text: result.content[0]?.text };
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('slow tool')]), {
        sessionId: 'pi-1',
      });
      const first = await collectStream(stream1);
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected toolCall');

      // Pi never answers: the bridge's pre-timeout (CONFIG.toolPreTimeoutMs)
      // answers the parked call itself with an isError budget result
      await waitFor(() => parked.current !== null, 'pre-timeout answer', 5_000);
      expect(parked.current?.isError).toBe(true);
      expect(parked.current?.text).toContain('did not finish within');
      await sleep(100); // the prompt settles after the answered call

      // a late toolResult for the timed-out call must not hang: the prompt is
      // settled, so the turn rebuilds
      const stream2 = h.provider.streamSimple(
        MODEL,
        contextOf([user('slow tool'), first.message, toolResult(call.id, 'echo', 'late')]),
        { sessionId: 'pi-1' }
      );
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // rebuild, not a continuation
    } finally {
      await h.provider.dispose();
    }
  });

  it('crash mid-turn: error event + dirty session, the next call rebuilds on a respawned process', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'partial before crash' },
        });
        return new Promise(() => {}); // never settles; the child crashes instead
      },
    });
    try {
      const stream1 = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
      });
      await waitFor(() => h.prompts().length === 1, 'prompt start');
      await sleep(100); // let the partial text through
      h.fake.children[0].crash(1);
      const first = await collectStream(stream1);
      expect(first.types).toContain('error');
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBeTruthy();
      expect(first.message.content).toEqual([{ type: 'text', text: 'partial before crash' }]);

      // the session is dirty: the next call rebuilds on a respawned child
      const stream2 = h.provider.streamSimple(MODEL, contextOf([user('hi'), user('retry')]), {
        sessionId: 'pi-1',
      });
      const second = await collectStream(stream2);
      expect(second.message.stopReason).toBe('stop');
      expect(h.fake.spawns).toHaveLength(2); // respawned
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dispose mid-turn: the in-flight stream is ended, no caller left hanging (AGENTS.md §15)', async () => {
    const h = makeProvider({
      promptScript: () => new Promise(() => {}), // never settles
    });
    const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
      sessionId: 'pi-1',
    });
    await waitFor(() => h.prompts().length === 1, 'prompt start');
    const collecting = collectStream(stream);
    await h.provider.dispose();
    const result = await Promise.race([collecting, sleep(2_000).then(() => null as null)]);
    expect(result).not.toBeNull(); // the stream must have ended on dispose
    expect(result?.message.stopReason).toBe('aborted');
    expect(result?.types).toContain('error');
  });
});

// --------------------------------------------- dead turns (ADR-0010)

describe('MistralProvider.streamSimple: tool-list collapse mid-session (issue #40)', () => {
  const OBSERVER_TOOL: Tool = {
    name: 'record_observations',
    description: 'Record observations',
    parameters: { type: 'object', properties: {} },
  };

  it('opens a fresh ACP session when Pi swaps its tool list, so the advertised and served tools agree', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')], [TOOLS[0], READ_TOOL]), {
          sessionId: 'pi-1',
        })
      );
      expect(h.sessionNews()).toBe(1);

      // an observational-memory phase makes Pi expose only its own tool
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('hi'), first.message, user('again')], [OBSERVER_TOOL]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      // a delta turn on the old session would keep advertising echo/read that the
      // registry no longer serves ("Unknown tool"); the swap forces a rebuild
      expect(h.sessionNews()).toBe(2);
      const client = await h.mcpClient();
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
        'pi__record_observations',
      ]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('a collapse while a tool batch is parked releases the parked calls and rebuilds, even with every toolResult present', async () => {
    const parked: ParkedResult[] = [];
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return { stopReason: 'end_turn' };
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'a' });
        const client = await h.mcpClient();
        const r = (await client.callTool({
          name: 'pi__echo',
          arguments: { text: 'a' },
        })) as { content: Array<{ text?: string }>; isError?: boolean };
        parked.push({ isError: r.isError, text: r.content[0]?.text });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run')], [TOOLS[0], READ_TOOL]), {
          sessionId: 'pi-1',
        })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      expect(call?.type).toBe('toolCall');

      // the batch is answered completely, but Pi now exposes only its own tool
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf(
            [
              user('run'),
              first.message,
              toolResult(call?.type === 'toolCall' ? call.id : '', 'echo', 'out'),
            ],
            [OBSERVER_TOOL]
          ),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
      expect(parked).toHaveLength(1);
      expect(parked[0].isError).toBe(true);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: dead-turn corrective retry (ADR-0010, ADR-0039)', () => {
  /** Line-initial imitated tool call — the dead-turn shape (ADR-0010). */
  const DEAD_TEXT = '[tool pi__echo {"text":"hi"}]';

  /** DEAD_TEXT as it appears inside JSON: its quotes are escaped there. */
  const DEAD_TEXT_IN_JSON = JSON.stringify(DEAD_TEXT).slice(1, -1);

  /** The synthetic bracketed dead-turn text (ADR-0043): a [run_typescript] header line. */
  const BRACKETED_DEAD_TEXT =
    '[run_typescript]\nawait tools.mcp_pi_27.pi__bash({ command: "echo ok" });\n[/run_typescript]';

  /** The notice that replaces the text of a dead response, verbatim (ADR-0041). */
  const DEAD_TEXT_NOTICE =
    'mistral-bridge: removed text that wrote tool calls or results as plain text. Nothing in it was executed.';

  /** The fixed corrective prompt, verbatim (ADR-0010 feedback contract). */
  const CORRECTIVE_PROMPT =
    'Your last reply contained tool calls written as plain text instead of real tool calls. Re-issue them now as real tool calls through the tool-calling interface.';

  /** The ADR-0039 failure text when no tool call followed the corrective prompt. */
  const NO_TOOL_CALL_FAILURE_TEXT =
    'mistral-bridge: no tool call followed the corrective prompt; this turn ends as an error.';

  /** The ADR-0010 failure text when the corrective response is detected dead again. */
  const DEAD_AGAIN_FAILURE_TEXT =
    'mistral-bridge: the model wrote tool calls as plain text again after one corrective prompt; this turn ends as an error.';

  /** The dead-turn diagnostic details of a message (ADR-0039), undefined while absent. */
  function deadTurnDetails(message: AssistantMessage): unknown {
    return message.diagnostics?.find((d) => d.type === DEAD_TURN_DIAGNOSTIC)?.details;
  }

  /** A `read_file` builtin call — the only Vibe activity that recovers a dead turn (ADR-0039). */
  async function sendReadFileCall(
    agent: acp.AgentContext,
    sessionId: string,
    toolCallId: string,
    toolName = 'read_file'
  ): Promise<void> {
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'read_file',
      status: 'completed',
      rawInput: { path: '/tmp/x' },
      _meta: { [TOOL_CALL_META_TOOL_NAME]: toolName, effect_kind: 'tool' },
    });
  }

  /** Vibe activity that is no work on the task (ADR-0039): a compaction. */
  async function sendCompactionCall(agent: acp.AgentContext, sessionId: string): Promise<void> {
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'checkpoint-1',
      title: 'Compacting conversation',
      status: 'in_progress',
      _meta: { checkpoint_kind: 'compaction' },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'checkpoint-1',
      status: 'completed',
    });
  }

  /** Vibe activity that is no work on the task (ADR-0039): tool discovery. */
  async function sendDiscoveryCall(agent: acp.AgentContext, sessionId: string): Promise<void> {
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'discovery-1',
      title: UNIFIED_HARNESS_DISCOVERY_TOOL,
      status: 'in_progress',
      _meta: { [TOOL_CALL_META_TOOL_NAME]: UNIFIED_HARNESS_DISCOVERY_TOOL, effect_kind: 'tool' },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'discovery-1',
      status: 'completed',
    });
  }

  /** A prompt response that imitates a tool call as plain text and ends. */
  const deadTurnScript: PromptScript = async (params, agent) => {
    const sessionId = params.sessionId;
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: DEAD_TEXT },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'usage_update',
      used: 100,
      size: 200_000,
      cost: { amount: 0.001, currency: 'USD' },
      _meta: {
        promptTokens: 80,
        completionTokens: 20,
        cachedTokens: 5,
        totalTokens: 105,
        steps: 2,
      },
    });
    return {
      stopReason: 'end_turn',
      [PROMPT_RESPONSE_USAGE]: {
        totalTokens: 105,
        inputTokens: 80,
        outputTokens: 20,
        cachedReadTokens: 5,
      },
    };
  };

  /** A prompt response with the bracketed [run_typescript] dead-turn text (ADR-0043). */
  const bracketedDeadTurnScript: PromptScript = async (params, agent) => {
    const sessionId = params.sessionId;
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: BRACKETED_DEAD_TEXT },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'usage_update',
      used: 100,
      size: 200_000,
      cost: { amount: 0.001, currency: 'USD' },
      _meta: {
        promptTokens: 80,
        completionTokens: 20,
        cachedTokens: 5,
        totalTokens: 105,
        steps: 2,
      },
    });
    return {
      stopReason: 'end_turn',
      [PROMPT_RESPONSE_USAGE]: {
        totalTokens: 105,
        inputTokens: 80,
        outputTokens: 20,
        cachedReadTokens: 5,
      },
    };
  };

  /** A healthy plain-text prompt response. */
  const healthyTurnScript: PromptScript = async (params, agent) => {
    const sessionId = params.sessionId;
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'recovered answer' },
    });
    return {
      stopReason: 'end_turn',
      [PROMPT_RESPONSE_USAGE]: {
        totalTokens: 105,
        inputTokens: 80,
        outputTokens: 20,
        cachedReadTokens: 5,
      },
    };
  };

  it('counts the corrective prompt in sentChars of the same message (ADR-0034)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) =>
        fake.promptCount === 1
          ? deadTurnScript(params, agent, fake)
          : healthyTurnScript(params, agent, fake),
    });
    try {
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(h.prompts()).toHaveLength(2);
      expect(details(message)?.sentChars).toBe(
        h.prompts()[0].params.prompt[0].text.length + CORRECTIVE_PROMPT.length
      );
    } finally {
      await h.provider.dispose();
    }
  });

  it('adds the billed counters of the corrective response to those of the dead one (ADR-0034)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'usage_update',
          used: 130,
          size: 200_000,
          _meta: { promptTokens: 200, completionTokens: 50, cachedTokens: 15, totalTokens: 250 },
        });
        return healthyTurnScript(params, agent, fake);
      },
    });
    try {
      const { message } = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(h.prompts()).toHaveLength(2);
      expect(details(message)?.billed).toEqual({ input: 185, output: 50, cacheRead: 15 });
    } finally {
      await h.provider.dispose();
    }
  });

  it('keeps the usage parts when only the dead response brought new counters (ADR-0038)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // the counters of deadTurnScript again
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'usage_update',
          used: 100,
          size: 200_000,
          _meta: { promptTokens: 80, completionTokens: 20, cachedTokens: 5, totalTokens: 105 },
        });
        return healthyTurnScript(params, agent, fake);
      },
    });
    onTestFinished(() => h.provider.dispose());
    const { message } = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(h.prompts()).toHaveLength(2);
    expect(details(message)?.billed).toEqual({ input: 75, output: 20, cacheRead: 5 });
    expect(message.usage).toMatchObject({ input: 75, output: 20, cacheRead: 5 });
  });

  it('names after-dead-turn as the reason of the rebuild that follows a dead turn (ADR-0034)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) =>
        fake.promptCount === 1
          ? deadTurnScript(params, agent, fake)
          : healthyTurnScript(params, agent, fake),
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), first.message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(details(second.message)).toMatchObject({
        flow: 'rebuild',
        rebuildReason: 'after-dead-turn',
      });
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response: one fixed corrective prompt on the same ACP session; a corrective response with a real tool call ends the turn as toolUse', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // corrective response: a real bridge tool call this time (parks the batch)
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'recovered' },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        // parks until Pi delivers the toolResult; the rejection only fires on
        // teardown (bridge close), after the assertions below
        await client
          .callTool({ name: 'pi__echo', arguments: { text: 'hi' } })
          .catch(() => undefined);
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 105,
            inputTokens: 80,
            outputTokens: 20,
            cachedReadTokens: 5,
          },
        };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );

      // the corrective response continues the SAME turn message
      expect(first.types).toEqual([
        'start',
        'text_start',
        'text_delta',
        'text_end',
        'text_start',
        'text_delta',
        'text_end',
        'toolcall_start',
        'toolcall_end',
        'done',
      ]);
      expect(first.message.stopReason).toBe('toolUse');
      // delivered message: the notice in place of the dead text (ADR-0041),
      // the corrective text, then the corrected REAL tool call
      expect(JSON.stringify(first.message)).not.toContain(DEAD_TEXT_IN_JSON);
      expect(first.message.content.slice(0, 2)).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'recovered' },
      ]);
      expect(first.message.content).toHaveLength(3);
      const toolCalls = first.message.content.filter((b) => b.type === 'toolCall');
      expect(toolCalls).toHaveLength(1);
      const call = toolCalls[0];
      if (call.type !== 'toolCall') throw new Error('unreachable');
      expect(call.name).toBe('echo');
      expect(call.arguments).toEqual({ text: 'hi' });

      // exactly one corrective prompt, verbatim, on the SAME ACP session
      expect(h.sessionNews()).toBe(1);
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt).toHaveLength(1);
      expect(h.prompts()[1].params.prompt[0].type).toBe('text');
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response twice: exactly one corrective prompt, then an explicit error turn (ADR-0010)', async () => {
    const h = makeProvider({ promptScript: deadTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );

      expect(first.types).toEqual([
        'start',
        'text_start',
        'text_delta',
        'text_end',
        'text_start',
        'text_delta',
        'text_end',
        'text_start',
        'text_delta',
        'text_end',
        'error',
      ]);
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBeTruthy();
      // the failure feedback is a visible text block (ADR-0010)
      const feedback = first.message.content[first.message.content.length - 1];
      expect(feedback?.type).toBe('text');
      if (feedback?.type === 'text') expect(feedback.text.startsWith('mistral-bridge:')).toBe(true);
      // the text of both dead responses is replaced by the notice (ADR-0041),
      // one per response; the failure text stays
      expect(JSON.stringify(first.message)).not.toContain(DEAD_TEXT_IN_JSON);
      expect(first.message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: DEAD_AGAIN_FAILURE_TEXT },
      ]);
      // exactly ONE corrective prompt was sent
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
      expect(h.sessionNews()).toBe(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('bracketed [run_typescript] dead response twice: one corrective prompt, then an explicit error turn (ADR-0043)', async () => {
    const h = makeProvider({ promptScript: bracketedDeadTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
      expect(first.message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: DEAD_AGAIN_FAILURE_TEXT },
      ]);
      expect(deadTurnDetails(first.message)).toBeTruthy();
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response twice: the error turn keeps the usage of the second dead result (ADR-0010)', async () => {
    const h = makeProvider({
      // both responses are dead and carry their usage only in the settled
      // prompt response (no live usage_update): the second result's usage
      // must be the one on the delivered error turn
      promptScript: async (params, agent, fake) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: DEAD_TEXT },
        });
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            // cumulative per ACP session: the second response adds one call
            totalTokens: fake.promptCount === 1 ? 105 : 215,
            inputTokens: fake.promptCount === 1 ? 80 : 170,
            outputTokens: fake.promptCount === 1 ? 20 : 45,
            cachedReadTokens: fake.promptCount === 1 ? 5 : 12,
          },
        };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );

      expect(first.message.stopReason).toBe('error');
      // usage of the most recent ACP result (the second dead response) —
      // never unset on a dead/dead-again turn
      expect(first.message.usage).toEqual({
        input: 83,
        output: 25,
        cacheRead: 7,
        cacheWrite: 0,
        totalTokens: 110,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      // exactly one corrective prompt, on the same ACP session
      expect(h.prompts()).toHaveLength(2);
      expect(h.sessionNews()).toBe(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response, then a plain-text corrective response: the turn ends as an error (ADR-0039); the dirty session rebuilds without replaying the recorded blocks', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        return healthyTurnScript(params, agent, fake);
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      // ADR-0039: no tool call followed the corrective prompt — error, not stop
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
      // the dead response's notice stays; the corrective response the detector
      // did not match keeps its own text (ADR-0041)
      expect(first.message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'recovered answer' },
        { type: 'text', text: NO_TOOL_CALL_FAILURE_TEXT },
      ]);
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);

      // the corrective exchange marked the session dirty: the next call
      // REBUILDS (new ACP session, full transcript) instead of a delta
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), first.message, user('next')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // rebuilt on a NEW ACP session
      expect(h.prompts()).toHaveLength(3);
      const rebuildPrompt = h.prompts()[2].params.prompt[0].text;
      expect(rebuildPrompt).toContain(HISTORY_PREAMBLE);
      expect(rebuildPrompt).toContain('[user]\nnext');
      // ADR-0039: the recorded blocks (dead text, failed corrective text,
      // failure text) are left out of the rebuild transcript; the emptied
      // assistant message is dropped entirely
      expect(rebuildPrompt).not.toContain(DEAD_TEXT);
      expect(rebuildPrompt).not.toContain(DEAD_TEXT_NOTICE);
      expect(rebuildPrompt).not.toContain('recovered answer');
      expect(rebuildPrompt).not.toContain(NO_TOOL_CALL_FAILURE_TEXT);
    } finally {
      await h.provider.dispose();
    }
  });

  it('dead response, then a corrective response without tool call or detector match: the terminal error event reason, no further prompt, and dispose leaves the delivered message untouched (ADR-0010 + ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // The helper's 'recovered answer' text is deliberately non-recovering
        // under ADR-0039: with Pi tools available, no tool call follows, so
        // this corrective response must still end in the terminal error.
        return healthyTurnScript(params, agent, fake);
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      // the stream terminated with exactly one terminal event, an error whose
      // reason is exactly 'error' — not merely stopReason/errorMessage
      expect(first.events.at(-1)).toMatchObject({ type: 'error', reason: 'error' });
      expect(first.events.filter((e) => e.type === 'done' || e.type === 'error')).toHaveLength(1);
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
      expect(first.message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'recovered answer' },
        { type: 'text', text: NO_TOOL_CALL_FAILURE_TEXT },
      ]);
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0, 1, 2] });
      // no further corrective prompt or turn continuation follows the error
      await sleep(100);
      expect(h.prompts()).toHaveLength(2);

      // a delivered message is never mutated afterwards: dispose must not end
      // (and rewrite) the already ended turn again
      await h.provider.dispose();
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
      expect(first.message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'recovered answer' },
        { type: 'text', text: NO_TOOL_CALL_FAILURE_TEXT },
      ]);
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0, 1, 2] });
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort during the corrective response: aborted turn keeps the partial corrective content, session dirty, no third prompt (ADR-0010 + ADR-0003)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // the corrective response streams one chunk, then hangs until
        // session/cancel settles it as cancelled
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'corrective partial' },
        });
        return new Promise((resolve) => {
          h.fake.behavior.onCancel = () => resolve({ stopReason: 'cancelled' });
        });
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 2, 'corrective prompt sent');
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === 'corrective partial'),
        'corrective partial delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      expect(message.errorMessage).toBeTruthy();
      // the dead response's notice and the partial corrective content stay
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'corrective partial' },
      ]);
      // ADR-0039: the dead block stays recorded, the aborted partial is not
      expect(deadTurnDetails(message)).toEqual({ v: 1, blocks: [0] });
      // no further corrective prompt: exactly the dead response and its one
      // corrective retry were sent, on the same ACP session
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
      expect(h.sessionNews()).toBe(1);
      const cancels = h.fake.agents[0].recorded.filter((r) => r.method === 'session/cancel');
      expect(cancels).toHaveLength(1);

      // the abort marked the session dirty: the next call rebuilds
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2); // rebuilt on a NEW ACP session
      expect(h.prompts()).toHaveLength(3);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort during the corrective response that still settles dead: the turn ends aborted, not with the mistral-bridge failure (ADR-0010)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // the corrective response is dead again, but only settles after the
        // abort: the agent ignores session/cancel and answers end_turn
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: DEAD_TEXT },
        });
        await new Promise<void>((resolve) => {
          h.fake.behavior.onCancel = () => resolve();
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 2, 'corrective prompt sent');
      await waitFor(
        () => events.filter((e) => e.type === 'text_delta' && e.delta === DEAD_TEXT).length === 2,
        'second dead text delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
      expect(message.errorMessage ?? '').not.toContain('mistral-bridge:');
      // no failure text block: only the notice of each dead response (ADR-0041)
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: DEAD_TEXT_NOTICE },
      ]);
      expect(deadTurnDetails(message)).toEqual({ v: 1, blocks: [0, 1] });
      // no third prompt; the abort left the session dirty: the next call rebuilds
      expect(h.prompts()).toHaveLength(2);
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort that lands while the dead response settles: no corrective prompt, the turn ends aborted, the session is dirty (ADR-0010 + ADR-0003)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return healthyTurnScript(params, agent, fake);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: DEAD_TEXT },
        });
        // the agent ignores session/cancel and settles as a normal end_turn:
        // the dead response still arrives after the abort
        await new Promise<void>((resolve) => {
          h.fake.behavior.onCancel = () => resolve();
        });
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 105,
            inputTokens: 80,
            outputTokens: 20,
            cachedReadTokens: 5,
          },
        };
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === DEAD_TEXT),
        'dead text delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      // the abort came after the detection: the dead text is replaced and its
      // block recorded all the same (ADR-0041)
      expect(message.content).toEqual([{ type: 'text', text: DEAD_TEXT_NOTICE }]);
      expect(deadTurnDetails(message)).toEqual({ v: 1, blocks: [0] });
      // the corrective prompt must not be sent for an aborted turn
      await sleep(100);
      expect(h.prompts()).toHaveLength(1);
      expect(h.sessionNews()).toBe(1);

      // the abort marked the session dirty: the next call rebuilds
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), message, user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
      // the rebuild replays neither the dead text nor the notice
      const rebuildPrompt = h.prompts()[1].params.prompt[0].text;
      expect(rebuildPrompt).toContain('[user]\nagain');
      expect(rebuildPrompt).not.toContain(DEAD_TEXT);
      expect(rebuildPrompt).not.toContain(DEAD_TEXT_NOTICE);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort during the corrective response that settles as a normal end_turn: the turn ends aborted, no done event (Pi abort contract, PR #14 review)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        // the corrective response is healthy text, but it only settles after
        // the abort: the agent ignores session/cancel and answers end_turn
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'late healthy answer' },
        });
        await new Promise<void>((resolve) => {
          h.fake.behavior.onCancel = () => resolve();
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 2, 'corrective prompt sent');
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === 'late healthy answer'),
        'corrective answer delivered'
      );
      controller.abort();
      const message = await done;

      expect(message.stopReason).toBe('aborted');
      expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
      expect(events.some((e) => e.type === 'done')).toBe(false);
      expect(h.prompts()).toHaveLength(2); // no third prompt
      // the abort left the session dirty: the next call rebuilds
      h.fake.behavior.promptScript = async () => ({ stopReason: 'end_turn' });
      const second = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi'), user('again')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('abort after a corrective response that neither recovered nor matched the detector: the exact abort message, no dead-turn failure, no further prompt, and dispose leaves the delivered message untouched (ADR-0010 + ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        if (fake.promptCount >= 3) return { stopReason: 'end_turn' };
        // the corrective response is plain text that matches no dead-turn
        // detector and issues no tool call, and it only settles after the
        // abort: the agent ignores session/cancel and answers end_turn
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'plain corrective answer' },
        });
        await new Promise<void>((resolve) => {
          h.fake.behavior.onCancel = () => resolve();
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const controller = new AbortController();
      const stream = h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
        sessionId: 'pi-1',
        signal: controller.signal,
      });
      const events: AssistantMessageEvent[] = [];
      const done = (async () => {
        for await (const event of stream) events.push(event);
        return stream.result();
      })();
      await waitFor(() => h.prompts().length === 2, 'corrective prompt sent');
      await waitFor(
        () => events.some((e) => e.type === 'text_delta' && e.delta === 'plain corrective answer'),
        'corrective answer delivered'
      );
      controller.abort();
      const message = await done;

      // the abort contract wins over the failed corrective response: the exact
      // abort message, not a dead-turn failure text (ADR-0039)
      expect(message.stopReason).toBe('aborted');
      expect(message.errorMessage).toBe('aborted before the prompt completed');
      expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
      expect(events.some((e) => e.type === 'done')).toBe(false);
      // the dead response's notice and the corrective text stay; the corrective
      // block is not recorded as dead on the abort path
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'plain corrective answer' },
      ]);
      expect(deadTurnDetails(message)).toEqual({ v: 1, blocks: [0] });
      // no further prompt follows the abort: exactly the dead response and its
      // one corrective retry were sent, and no third corrective prompt inflates
      // the sentChars of the delivered message
      expect(details(message)?.sentChars).toBe(
        h.prompts()[0].params.prompt[0].text.length + CORRECTIVE_PROMPT.length
      );
      await sleep(100);
      expect(h.prompts()).toHaveLength(2);

      // a delivered message is never mutated afterwards: dispose must not end
      // (and rewrite) the already ended turn again
      await h.provider.dispose();
      expect(message.stopReason).toBe('aborted');
      expect(message.errorMessage).toBe('aborted before the prompt completed');
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'plain corrective answer' },
      ]);
      expect(deadTurnDetails(message)).toEqual({ v: 1, blocks: [0] });
      expect(details(message)?.sentChars).toBe(
        h.prompts()[0].params.prompt[0].text.length + CORRECTIVE_PROMPT.length
      );
    } finally {
      await h.provider.dispose();
    }
  });

  it('pin: a corrective response that issues real tool calls ends the turn at the batch, so the delivered toolUse keeps the dead response usage and stays frozen (ADR-0010 consequence)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        await client
          .callTool({ name: 'pi__echo', arguments: { text: 'hi' } })
          .catch(() => undefined);
        // settles only on teardown, with usage that must never reach the
        // already delivered message
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 999,
            inputTokens: 900,
            outputTokens: 90,
            cachedReadTokens: 9,
          },
        };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      // the corrective settle has not happened yet: the usage is the dead
      // response's (stale for the corrective part)
      const snapshot = structuredClone(first.message.usage);
      expect(snapshot.totalTokens).toBe(100);
      expect(snapshot.input).toBe(75);
      expect(snapshot.output).toBe(20);

      // teardown settles the corrective prompt with different usage; the
      // delivered (parked) message is frozen and must not change
      await h.provider.dispose();
      await sleep(100);
      expect(first.message.usage).toEqual(snapshot);
    } finally {
      await h.provider.dispose();
    }
  });

  it('pin: dead response, corrective tool call, then toolResults: the dirty session rebuilds and the prompt carries the corrective call and its results as records (ADR-0010 + ADR-0003)', async () => {
    const parked: { current: ParkedResult | null } = { current: null };
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        if (fake.promptCount !== 2) return healthyTurnScript(params, agent, fake);
        await sendToolCallUpdate(agent, params.sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        const result = (await client
          .callTool({ name: 'pi__echo', arguments: { text: 'hi' } })
          .catch(() => undefined)) as
          { content: Array<{ text?: string }>; isError?: boolean } | undefined;
        parked.current = result ? { isError: result.isError, text: result.content[0]?.text } : null;
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (call?.type !== 'toolCall') throw new Error('expected a real tool call');

      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('hi'), first.message, toolResult(call.id, 'echo', 'echoed hi')]),
          { sessionId: 'pi-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      // dirty after the corrective exchange: rebuild on a NEW ACP session
      expect(h.sessionNews()).toBe(2);
      expect(h.prompts()).toHaveLength(3);
      const rebuildPrompt = h.prompts()[2].params.prompt[0].text as string;
      expect(rebuildPrompt).toContain(HISTORY_PREAMBLE);
      // ADR-0039: the dead response's recorded text is not replayed
      expect(rebuildPrompt).not.toContain(DEAD_TEXT);
      expect(rebuildPrompt).toContain(
        `[bridge record]\nThe bridge ran pi__echo for the assistant (call ${call.id}).\nArguments: {"text":"hi"}\nOutput:\n> echoed hi`
      );
      // the parked corrective call was released with an error, not left pending
      await waitFor(() => parked.current !== null, 'parked call released');
      expect(parked.current?.isError).toBe(true);
    } finally {
      await h.provider.dispose();
    }
  });

  it('plain-text corrective response: error with the ADR-0039 failure text after exactly one corrective prompt', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) =>
        fake.promptCount === 1
          ? deadTurnScript(params, agent, fake)
          : healthyTurnScript(params, agent, fake),
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
      expect(first.types.at(-1)).toBe('error');
      // the failure text is a visible text block (ADR-0039)
      expect(first.message.content.at(-1)).toEqual({
        type: 'text',
        text: NO_TOOL_CALL_FAILURE_TEXT,
      });
      // exactly one corrective prompt, on the same ACP session
      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(CORRECTIVE_PROMPT);
      expect(h.sessionNews()).toBe(1);
      // ADR-0039 diagnostic: the dead response's block, the corrective text
      // and the failure text block are recorded — indices only
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0, 1, 2] });
    } finally {
      await h.provider.dispose();
    }
  });

  it.each(['read_file', 'file_system.read_file'])(
    'corrective response with a %s builtin call and text ends as a normal stop turn (ADR-0039)',
    async (toolName) => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
          await sendReadFileCall(agent, params.sessionId, 'builtin-1', toolName);
          return healthyTurnScript(params, agent, fake);
        },
      });
      try {
        const first = await collectStream(
          h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
        );
        expect(first.message.stopReason).toBe('stop');
        expect(first.types.at(-1)).toBe('done');
        expect(h.prompts()).toHaveLength(2);
        // only the dead response's block is recorded; the healthy corrective
        // text is not (ADR-0039)
        expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0] });
      } finally {
        await h.provider.dispose();
      }
    }
  );

  it.each([
    ['a compaction', sendCompactionCall],
    ['tool discovery', sendDiscoveryCall],
  ])(
    'corrective response with only %s and text ends as an error (ADR-0039)',
    async (_label, sendActivity) => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
          await sendActivity(agent, params.sessionId);
          return healthyTurnScript(params, agent, fake);
        },
      });
      try {
        const first = await collectStream(
          h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
        );
        expect(first.message.stopReason).toBe('error');
        expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
        expect(h.prompts()).toHaveLength(2);
      } finally {
        await h.provider.dispose();
      }
    }
  );

  it('a read_file call of the dead response itself does not count for the corrective response (ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) {
          // the dead response reads a file — that arrives BEFORE the
          // corrective prompt and must not count
          await sendReadFileCall(agent, params.sessionId, 'builtin-0');
          return deadTurnScript(params, agent, fake);
        }
        return healthyTurnScript(params, agent, fake);
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
      expect(h.prompts()).toHaveLength(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('detected-dead corrective response keeps the ADR-0010 failure text and records both dead responses (ADR-0039)', async () => {
    const h = makeProvider({ promptScript: deadTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(DEAD_AGAIN_FAILURE_TEXT);
      // exactly one corrective prompt
      expect(h.prompts()).toHaveLength(2);
      // both dead responses' text blocks and the failure text block
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0, 1, 2] });
    } finally {
      await h.provider.dispose();
    }
  });

  it('corrective response with a real tool call: the dead blocks are recorded, the corrective thinking/text/toolCall blocks are not (ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        const sessionId = params.sessionId;
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'corrective thinking' },
        });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'recovered' },
        });
        await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
        const client = await h.mcpClient();
        // parks until Pi delivers the toolResult; the rejection only fires on
        // teardown (bridge close), after the assertions below
        await client
          .callTool({ name: 'pi__echo', arguments: { text: 'hi' } })
          .catch(() => undefined);
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      // the turn ends at the tool batch, not in finishTurn
      expect(first.message.stopReason).toBe('toolUse');
      expect(first.message.content.map((b) => b.type)).toEqual([
        'text',
        'thinking',
        'text',
        'toolCall',
      ]);
      // only the dead response's block (index 0) is recorded (ADR-0039)
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0] });
      // a rebuild transcript leaves the dead text out and keeps the rest
      const rendered = renderTranscript([first.message]);
      expect(rendered).not.toContain(DEAD_TEXT);
      expect(rendered).not.toContain(DEAD_TEXT_NOTICE);
      expect(rendered).toContain('corrective thinking');
      expect(rendered).toContain('recovered');
      expect(rendered).toContain('The assistant requested pi__echo');
    } finally {
      await h.provider.dispose();
    }
  });

  it('no tool call and a corrective stop reason other than end_turn: the error keeps it as rawStopReason (ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        await healthyTurnScript(params, agent, fake);
        return { stopReason: 'max_tokens' };
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
      expect(first.message.rawStopReason).toBe('max_tokens');
    } finally {
      await h.provider.dispose();
    }
  });

  it('detected-dead corrective response that also read a file still ends as the ADR-0010 error (ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 2) {
          await sendReadFileCall(agent, params.sessionId, 'builtin-1');
        }
        return deadTurnScript(params, agent, fake);
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(DEAD_AGAIN_FAILURE_TEXT);
      expect(h.prompts()).toHaveLength(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('records the thinking block of a dead response (ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return healthyTurnScript(params, agent, fake);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'dead thinking' },
        });
        return deadTurnScript(params, agent, fake);
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.content.map((b) => b.type)).toEqual([
        'thinking',
        'text',
        'text',
        'text',
      ]);
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0, 1, 2, 3] });
    } finally {
      await h.provider.dispose();
    }
  });

  it('a dead response with several text blocks: the first holds the notice, the others are empty, thinking stays (ADR-0041)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount !== 1) return healthyTurnScript(params, agent, fake);
        const sessionId = params.sessionId;
        // only the LAST text block matches the detector: the whole response's
        // text is replaced, not just the matching block
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'I will call the tool.' },
        });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'dead thinking' },
        });
        return deadTurnScript(params, agent, fake);
      },
    });
    onTestFinished(() => h.provider.dispose());
    const first = await collectStream(
      h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
    );
    expect(first.message.content).toEqual([
      { type: 'text', text: DEAD_TEXT_NOTICE },
      { type: 'thinking', thinking: 'dead thinking' },
      { type: 'text', text: '' },
      { type: 'text', text: 'recovered answer' },
      { type: 'text', text: NO_TOOL_CALL_FAILURE_TEXT },
    ]);
  });

  it('empty corrective response ends as an error (ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) =>
        fake.promptCount === 1
          ? deadTurnScript(params, agent, fake)
          : { stopReason: 'end_turn' as const },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toBe(NO_TOOL_CALL_FAILURE_TEXT);
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0, 1] });
    } finally {
      await h.provider.dispose();
    }
  });

  it('keeps the dead blocks recorded when the corrective prompt then fails (ADR-0039)', async () => {
    const h = makeProvider({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) return deadTurnScript(params, agent, fake);
        throw new acp.RequestError(-32000, 'boom');
      },
    });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('error');
      expect(first.message.errorMessage).toContain('boom');
      expect(deadTurnDetails(first.message)).toEqual({ v: 1, blocks: [0] });
    } finally {
      await h.provider.dispose();
    }
  });

  describe('in a request without tools (ADR-0042)', () => {
    /** The corrective prompt of a turn without Pi tools, verbatim (ADR-0042). */
    const NO_TOOLS_CORRECTIVE_PROMPT =
      'Your last reply contained tool calls or tool results written as plain text. No tools are available for this request. Answer again in plain text, without any lines that look like tool calls or tool results.';

    /** The ADR-0042 failure text of a corrective response without text. */
    const NO_TEXT_FAILURE_TEXT =
      'mistral-bridge: the corrective response had no text; this turn ends as an error.';

    /** A summary that repeats record lines — what the detector matches. */
    const RECORD_LINES_TEXT = 'Summary:\n[bridge record] The assistant requested pi__echo.\n> ok';

    /** A prompt response that answers with record lines and ends. */
    const recordLinesScript: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: RECORD_LINES_TEXT },
      });
      return { stopReason: 'end_turn' };
    };

    /** One call of a request whose Context has no Pi tools. */
    function collectWithoutTools(h: ProviderHarness, signal?: AbortSignal) {
      return collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('summarize')], []), {
          sessionId: 'pi-1',
          ...(signal && { signal }),
        })
      );
    }

    it('delivers a plain-text corrective response as a normal turn, after the prompt that asks for plain text', async () => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) =>
          fake.promptCount === 1
            ? recordLinesScript(params, agent, fake)
            : healthyTurnScript(params, agent, fake),
      });
      onTestFinished(() => h.provider.dispose());
      const { types, message } = await collectWithoutTools(h);

      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt).toEqual([
        { type: 'text', text: NO_TOOLS_CORRECTIVE_PROMPT },
      ]);
      expect(types.at(-1)).toBe('done');
      expect(message.stopReason).toBe('stop');
      expect(message.errorMessage).toBeUndefined();
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'recovered answer' },
      ]);
      expect(deadTurnDetails(message)).toEqual({ v: 1, blocks: [0] });
      expect(details(message)?.sentChars).toBe(
        h.prompts()[0].params.prompt[0].text.length + NO_TOOLS_CORRECTIVE_PROMPT.length
      );
      expect(h.sessionNews()).toBe(1);
    });

    it('recovers with plain text when an earlier turn of the session offered Pi tools', async () => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) =>
          fake.promptCount === 2
            ? recordLinesScript(params, agent, fake)
            : healthyTurnScript(params, agent, fake),
      });
      onTestFinished(() => h.provider.dispose());
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      const { message } = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('hi'), first.message, user('summarize')], []),
          { sessionId: 'pi-1' }
        )
      );

      expect(h.prompts()).toHaveLength(3);
      expect(h.prompts()[2].params.prompt).toEqual([
        { type: 'text', text: NO_TOOLS_CORRECTIVE_PROMPT },
      ]);
      expect(message.stopReason).toBe('stop');
      expect(message.errorMessage).toBeUndefined();
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: 'recovered answer' },
      ]);
    });

    it('ends with the ADR-0010 failure text when the corrective response still writes record lines', async () => {
      const h = makeProvider({ promptScript: recordLinesScript });
      onTestFinished(() => h.provider.dispose());
      const { message } = await collectWithoutTools(h);

      expect(h.prompts()).toHaveLength(2);
      expect(h.prompts()[1].params.prompt[0].text).toBe(NO_TOOLS_CORRECTIVE_PROMPT);
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(DEAD_AGAIN_FAILURE_TEXT);
      expect(message.content).toEqual([
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: DEAD_TEXT_NOTICE },
        { type: 'text', text: DEAD_AGAIN_FAILURE_TEXT },
      ]);
    });

    it('ends as an error when the corrective response has only blank text and thinking', async () => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 1) return recordLinesScript(params, agent, fake);
          await sendUpdate(agent, params.sessionId, {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'corrective thinking' },
          });
          await sendUpdate(agent, params.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' \n ' },
          });
          return { stopReason: 'end_turn' };
        },
      });
      onTestFinished(() => h.provider.dispose());
      const { message } = await collectWithoutTools(h);

      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(NO_TEXT_FAILURE_TEXT);
      expect(message.content.at(-1)).toEqual({ type: 'text', text: NO_TEXT_FAILURE_TEXT });
      // the dead block, the failed corrective blocks and the failure text
      expect(deadTurnDetails(message)).toEqual({ v: 1, blocks: [0, 1, 2, 3] });
      expect(h.prompts()).toHaveLength(2);
    });

    it('a read_file call does not replace the text of the corrective response', async () => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 1) return recordLinesScript(params, agent, fake);
          await sendReadFileCall(agent, params.sessionId, 'builtin-1');
          return { stopReason: 'end_turn' };
        },
      });
      onTestFinished(() => h.provider.dispose());
      const { message } = await collectWithoutTools(h);

      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toBe(NO_TEXT_FAILURE_TEXT);
    });

    it('lets an abort during the recovery win over the missing text', async () => {
      const h = makeProvider({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 1) return recordLinesScript(params, agent, fake);
          // ignores session/cancel: settles end_turn, without text, after the abort
          await new Promise<void>((resolve) => {
            h.fake.behavior.onCancel = () => resolve();
          });
          return { stopReason: 'end_turn' };
        },
      });
      onTestFinished(() => h.provider.dispose());
      const controller = new AbortController();
      const done = collectWithoutTools(h, controller.signal);
      await waitFor(() => h.fake.behavior.onCancel !== undefined, 'corrective response running');
      controller.abort();
      const { message } = await done;

      expect(message.stopReason).toBe('aborted');
      expect(message.errorMessage ?? '').not.toContain('mistral-bridge:');
      expect(message.content).toEqual([{ type: 'text', text: DEAD_TEXT_NOTICE }]);
      expect(h.prompts()).toHaveLength(2);
    });
  });

  it('healthy response: no corrective prompt, unchanged stop turn', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('stop');
      expect(h.prompts()).toHaveLength(1);
      expect(h.prompts()[0].params.prompt[0].text).not.toContain(
        'plain text instead of real tool calls'
      );
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: per-session MCP scope (ADR-0018)', () => {
  it("a turn with tools: [] on session B leaves session A's tool list intact: each ACP session owns its scope", async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      // session A: a normal turn WITH tools
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('a')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('stop');
      // session B: same model alias -> the SAME pooled process (ADR-0007), but
      // its turn carries an EMPTY Pi tool list (the bug: one shared tool list)
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          normalizeContext({ systemPrompt: SYSTEM_PROMPT, messages: [user('b')], tools: [] }),
          { sessionId: 'pi-2' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.fake.spawns).toHaveLength(1); // both ACP sessions live in one process
      // each session/new advertised its own scope token
      const news = h.fake.agents[0].recorded.filter((r) => r.method === 'session/new');
      expect(news).toHaveLength(2);
      const tokenA = bearerOfSessionNew(news[0]);
      const tokenB = bearerOfSessionNew(news[1]);
      expect(tokenA).not.toBe(tokenB);
      // Vibe of session A still sees A's tools after B's empty-tools turn
      const clientA = await connectScopeClient(urlOfSessionNew(news[0]), tokenA);
      expect(urlOfSessionNew(news[0])).not.toBe(urlOfSessionNew(news[1])); // own listener each
      const listed = await clientA.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(['pi__echo']);
    } finally {
      await h.provider.dispose();
    }
  });

  it('each session/new carries its own MCP server name pi_<scope label>; a rebuild gets a new one (ADR-0019)', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('a')]), { sessionId: 'pi-1' })
      );
      await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('b')]), { sessionId: 'pi-2' })
      );
      // a model switch rebuilds session A on a second pooled process
      await collectStream(
        h.provider.streamSimple(MODEL2, contextOf([user('a'), first.message, user('c')]), {
          sessionId: 'pi-1',
        })
      );
      await waitFor(() => h.fake.spawns.length === 2, 'rebuild pool spawn');
      const names = recordedSessionNews(h).map(nameOfSessionNew);
      expect(names).toHaveLength(3);
      for (const name of names) expect(name).toMatch(/^pi_[0-9]+$/);
      expect(new Set(names).size).toBe(3);
      // ADR-0023 (refs #102): each rebuild prompt must render the tool guide with
      // the per-session server name of its OWN session/new — paired in wire order
      // within the same fake agent recording — not with the family-only spawn
      // name, which is the tool group no session actually serves
      for (const agent of h.fake.agents) {
        const recorded = agent.recorded;
        for (let i = 0; i < recorded.length; i++) {
          if (recorded[i].method !== 'session/new') continue;
          const name = nameOfSessionNew(recorded[i]);
          const promptRecord = recorded.slice(i + 1).find((r) => r.method === 'session/prompt');
          expect(promptRecord, `no rebuild prompt recorded after session/new ${name}`).toBeTruthy();
          const promptText = String(promptRecord?.params?.prompt?.[0]?.text ?? '');
          expect(promptText).toContain(renderToolGuide(TOOLS, name));
          expect(promptText).not.toContain(renderToolGuide(TOOLS, 'pi'));
        }
      }
    } finally {
      await h.provider.dispose();
    }
  });

  it('a rebuild closes the old ACP session scope: its session/new port refuses connections while the new session serves tools', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      // session A: a first turn creates the live ACP session and its scope
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('a')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('stop');
      const newsA = h.fake.agents[0].recorded.filter((r) => r.method === 'session/new');
      expect(newsA).toHaveLength(1);
      const urlA = newsA[0].params.mcpServers[0].url as string;
      const tokenA = bearerOfSessionNew(newsA[0]);

      // a model switch rebuilds the session on a second pooled process
      const second = await collectStream(
        h.provider.streamSimple(MODEL2, contextOf([user('a'), first.message, user('b')]), {
          sessionId: 'pi-1',
        })
      );
      expect(second.message.stopReason).toBe('stop');
      await waitFor(() => h.fake.spawns.length === 2, 'rebuild pool spawn');
      expect(h.sessionNews()).toBe(2);
      const newsB = h.fake.agents[1].recorded.filter((r) => r.method === 'session/new');
      expect(newsB).toHaveLength(1);
      const tokenB = bearerOfSessionNew(newsB[0]);
      expect(tokenB).not.toBe(tokenA);

      // the scope of the old session died with it: its listener is closed
      await expectPortRefused(urlA);

      // the new session's scope still serves its tools
      const clientB = await connectScopeClient(urlOfSessionNew(newsB[0]), tokenB);
      const listed = await clientB.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(['pi__echo']);
    } finally {
      await h.provider.dispose();
    }
  });

  it('a prompt that cannot start (child crashed between session/new and prompt) closes the session scope: its port refuses connections', async () => {
    const h = makeProvider({
      promptScript: textTurnScript,
      // crash the child right after it answered its FIRST session/new: the
      // client resolves newSession, but the child is already dead, so the
      // very first session.prompt() throws synchronously
      onInitialize: async () => {
        const child = h.fake.children[0];
        const original = child.stdout.write.bind(child.stdout) as (...args: unknown[]) => boolean;
        child.stdout.write = ((...args: unknown[]) => {
          const ok = original(...args);
          // the ACP SDK writes encoded Uint8Array chunks: decode, do not
          // rely on String() (a typed array stringifies to digits)
          const text =
            typeof args[0] === 'string'
              ? (args[0] as string)
              : Buffer.from(args[0] as Uint8Array).toString('utf8');
          if (text.includes('"sessionId":"sess-1"')) child.crash(1);
          return ok;
        }) as unknown as typeof child.stdout.write;
      },
    });
    try {
      const turn = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('a')]), { sessionId: 'pi-1' })
      );
      // the prompt never started: the turn ends in an error, not a hang
      expect(turn.message.stopReason).toBe('error');
      expect(turn.message.errorMessage).toBeTruthy();
      const news = h.fake.agents[0].recorded.filter((r) => r.method === 'session/new');
      expect(news).toHaveLength(1);
      const urlA = news[0].params.mcpServers[0].url as string;
      // the scope must die with its ACP session: its listener is closed
      await expectPortRefused(urlA);
    } finally {
      await h.provider.dispose();
    }
  });

  it.each(['resolves', 'rejects'] as const)(
    'a prompt that cannot be built (tool guide throws after session/new; session.close() %s) closes the ACP session and its scope and detaches the state',
    async (closeOutcome) => {
      const h = makeProvider({ promptScript: textTurnScript });
      // each cleanup is registered before or as soon as its mock exists, so a
      // failing setup step or assertion cannot leak it into other tests
      onTestFinished(() => h.provider.dispose());
      const internals = h.provider as unknown as {
        scopes: Map<string, BridgeScope>;
        endWithError: (...args: unknown[]) => Promise<void>;
      };
      const renderError = new Error('synthetic tool guide failure');
      const beforeThrow = { sessionNews: 0, scopes: 0 };
      onTestFinished(() => {
        vi.mocked(renderToolGuide).mockReset();
      });
      vi.mocked(renderToolGuide).mockImplementationOnce(() => {
        beforeThrow.sessionNews = h.sessionNews();
        beforeThrow.scopes = internals.scopes.size;
        throw renderError;
      });
      let closeSettled = false;
      const originalClose = AcpSession.prototype.close;
      const close = vi.spyOn(AcpSession.prototype, 'close');
      onTestFinished(() => close.mockRestore());
      close.mockImplementation(async function (this: AcpSession) {
        await originalClose.call(this);
        closeSettled = true;
        if (closeOutcome === 'rejects') throw new Error('synthetic session close failure');
      });
      const prompt = vi.spyOn(AcpSession.prototype, 'prompt');
      onTestFinished(() => prompt.mockRestore());
      // observes the state and the close progress at the moment the error arrives
      const atError: { error?: unknown; closeSettled?: boolean; acpSessionId?: string | null } = {};
      const originalEndWithError = internals.endWithError.bind(h.provider);
      const endWithError = vi.spyOn(internals, 'endWithError');
      onTestFinished(() => endWithError.mockRestore());
      endWithError.mockImplementation((...args) => {
        atError.error = args[4];
        atError.closeSettled = closeSettled;
        atError.acpSessionId = (args[1] as { acpSessionId: string | null }).acpSessionId;
        return originalEndWithError(...args);
      });

      const turn = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('a')]), { sessionId: 'pi-1' })
      );
      // the failure hit after the ACP session and its scope existed
      expect(beforeThrow).toEqual({ sessionNews: 1, scopes: 1 });
      expect(turn.message.stopReason).toBe('error');
      // the rendering error reaches the caller, not a failure of the cleanup
      expect.soft(turn.message.errorMessage).toContain(renderError.message);
      expect.soft(atError.error).toBe(renderError);
      expect(prompt).not.toHaveBeenCalled();
      expect(h.prompts()).toHaveLength(0);
      // session.close() was called and had settled before the error propagated
      expect.soft(close).toHaveBeenCalledTimes(1);
      expect.soft(atError.closeSettled).toBe(true);
      expect.soft(h.fake.agents[0].recorded.map((r) => r.method)).toContain('session/close');
      expect.soft(internals.scopes.size).toBe(0);
      expect.soft(atError.acpSessionId).toBeNull();
      await expectPortRefused(urlOfSessionNew(recordedSessionNews(h)[0]));
    }
  );

  it.each(['onUsageContextSize', 'registryContextWindow'] as const)(
    'a rebuild whose %s throws closes the ACP session and its scope and detaches the state',
    async (callback) => {
      const h = makeProvider(
        { promptScript: textTurnScript, usageSizeBeforeSessionNew: 200_000 },
        {},
        {
          [callback]: () => {
            throw new Error('synthetic sizing failure');
          },
        }
      );
      onTestFinished(() => h.provider.dispose());
      const internals = h.provider as unknown as {
        scopes: Map<string, BridgeScope>;
        sessions: { get(key: string, modelAlias: string): { acpSessionId: string | null } };
      };
      const turn = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('a')]), { sessionId: 'pi-1' })
      );
      expect(turn.message.stopReason).toBe('error');
      expect(h.prompts()).toHaveLength(0);
      expect.soft(h.fake.agents[0].recorded.map((r) => r.method)).toContain('session/close');
      expect.soft(internals.scopes.size).toBe(0);
      expect.soft(internals.sessions.get('pi-1', 'devstral-small').acpSessionId).toBeNull();
      await expectPortRefused(urlOfSessionNew(recordedSessionNews(h)[0]));
    }
  );

  it("two overlapping turns on one session key serialize their rebuilds: the superseded first session's scope is closed, not leaked", async () => {
    // Hold the FIRST session/new response back: against the unfixed code
    // the second rebuild then runs while the first is still inside
    // session/new, so its cleanup sees no live entry and the superseded
    // first session is never cancelled - its scope is orphaned. Against
    // the fix the second rebuild is chained behind the first and nothing
    // observable happens until the gate opens.
    let releaseFirstNew!: () => void;
    const firstNewGate = new Promise<void>((resolve) => {
      releaseFirstNew = resolve;
    });
    let newsSeen = 0;
    const h = makeProvider({
      promptScript: textTurnScript,
      onSessionNew: async () => {
        newsSeen += 1;
        if (newsSeen === 1) await firstNewGate;
      },
    });
    try {
      // Turn A is started for its rebuild's side effect only: its scope
      // must be superseded by turn B's rebuild, its stream is not consumed.
      h.provider.streamSimple(MODEL, contextOf([user('a')]), {
        sessionId: 'pi-1',
      });
      const streamB = h.provider.streamSimple(MODEL, contextOf([user('b')]), {
        sessionId: 'pi-1',
      });
      // Positive wait: the first rebuild is held inside its session/new.
      await vi.waitFor(() => expect(newsSeen).toBe(1));
      // Negative wait, bounded to 200 ms and documented as such: absence has
      // no event to wait for. Unfixed, the second rebuild's session/new
      // arrives while the first is held and this wait resolves, failing the
      // assertion; fixed, it cannot arrive before the gate opens.
      await expect(
        vi.waitFor(() => expect(newsSeen).toBe(2), { timeout: 200, interval: 10 })
      ).rejects.toThrow();
      const recordedOf = () => h.fake.agents.flatMap((a) => a.recorded);
      releaseFirstNew();
      const second = await Promise.race([collectStream(streamB), sleep(2_000).then(() => null)]);
      expect(second).not.toBeNull();
      expect(second!.message.stopReason).toBe('stop');
      expect(h.fake.spawns).toHaveLength(1); // one pooled process hosts both rebuilds
      expect(h.sessionNews()).toBe(2);
      const recorded = recordedOf();
      const news = recorded.filter((r) => r.method === 'session/new');
      // The second rebuild began only after the first fully completed: its
      // cleanup saw the first turn's live entry, cancelled that session and
      // only then opened its own.
      const cancelIdx = recorded.findIndex((r) => r.method === 'session/cancel');
      expect(cancelIdx).toBeGreaterThan(-1);
      const secondNewIdx = recorded.map((r) => r.method).lastIndexOf('session/new');
      expect(cancelIdx).toBeLessThan(secondNewIdx);
      const ping = async (newsEntry: (typeof news)[number]): Promise<number> => {
        const res = await fetch(newsEntry.params.mcpServers[0].url as string, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${bearerOfSessionNew(newsEntry)}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        await res.text();
        return res.status;
      };
      // No orphans: the superseded first session's scope is closed (its
      // port refuses connections) while the current session's scope works.
      await expectPortRefused(news[0].params.mcpServers[0].url as string);
      expect(await ping(news[1])).toBe(200);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider: provider-no-tools anomaly (ADR-0018)', () => {
  it('a no-tools turn after a tools turn records a provider-no-tools warning (file only, no UI notify); a first no-tools turn does not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-no-tools-'));
    const notified: string[] = [];
    const fake = makeFakeSpawn({ promptScript: textTurnScript });
    const provider = new MistralProvider({
      config: { ...CONFIG },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: createFileErrorSink({
        dir,
        notify: (message) => {
          notified.push(message);
          return true;
        },
      }),
      logDir: dir,
    });
    try {
      // a FIRST turn with no tools (fresh session): no anomaly
      const zeroth = await collectStream(
        provider.streamSimple(
          MODEL,
          normalizeContext({ systemPrompt: SYSTEM_PROMPT, messages: [user('cold')], tools: [] }),
          { sessionId: 'aux-1' }
        )
      );
      expect(zeroth.message.stopReason).toBe('stop');
      expect(notified).toEqual([]);

      // a session that first serves tools...
      const first = await collectStream(
        provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'main-1' })
      );
      expect(first.message.stopReason).toBe('stop');
      expect(notified).toEqual([]);

      // ...and then loses them: one content-free warning, file only (ADR-0013)
      const second = await collectStream(
        provider.streamSimple(
          MODEL,
          normalizeContext({
            systemPrompt: SYSTEM_PROMPT,
            messages: [user('hi'), first.message, user('again')],
            tools: [],
          }),
          { sessionId: 'main-1' }
        )
      );
      expect(second.message.stopReason).toBe('stop');

      const lines = readFileSync(join(dir, errorLogFileName()), 'utf8').trim().split('\n');
      const records = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const noTools = records.filter((r) => r.category === 'provider-no-tools');
      expect(noTools).toHaveLength(1);
      expect(noTools[0].severity).toBe('warning');
      expect(noTools[0].notified).toBe(false);
      expect(noTools[0].message).toBe(
        'provider turn arrived with an empty Pi tool list after a turn with tools — the model cannot call Pi tools this turn'
      );
      // a warning is recorded to the error log but does not notify the UI (ADR-0013)
      expect(notified).toEqual([]);
    } finally {
      await provider.dispose();
    }
  });
});

describe('MistralProvider: provider-tool-set-changed anomaly (issue #40, ADR-0027)', () => {
  const OBSERVER: Tool = {
    name: 'record_observations',
    description: 'Record observations',
    parameters: { type: 'object', properties: {} },
  };

  it("records one content-free warning (file only) when a session's non-empty tool set changes, none when it stays the same", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-tool-set-'));
    const notified: string[] = [];
    const fake = makeFakeSpawn({ promptScript: textTurnScript });
    const provider = new MistralProvider({
      config: { ...CONFIG },
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: createFileErrorSink({
        dir,
        notify: (message) => {
          notified.push(message);
          return true;
        },
      }),
      logDir: dir,
    });
    const recordsOf = (): Record<string, unknown>[] => {
      try {
        return readFileSync(join(dir, errorLogFileName()), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((r) => r.category === 'provider-tool-set-changed');
      } catch {
        return [];
      }
    };
    try {
      const first = await collectStream(
        provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'main-1' })
      );
      // the same tools again: nothing to report
      const same = await collectStream(
        provider.streamSimple(MODEL, contextOf([user('hi'), first.message, user('again')]), {
          sessionId: 'main-1',
        })
      );
      expect(recordsOf()).toEqual([]);

      const changed = await collectStream(
        provider.streamSimple(
          MODEL,
          contextOf(
            [user('hi'), first.message, user('again'), same.message, user('x')],
            [OBSERVER]
          ),
          { sessionId: 'main-1' }
        )
      );
      expect(changed.message.stopReason).toBe('stop');
      const records = recordsOf();
      expect(records).toHaveLength(1);
      expect(records[0].severity).toBe('warning');
      expect(records[0].notified).toBe(false);
      expect(records[0].message).toBe(
        'the Pi tool set changed mid-session — the ACP session was rebuilt so Vibe sees the current tools'
      );
      expect(notified).toEqual([]);
    } finally {
      await provider.dispose();
    }
  });
});

// keep the import used for the stream type in helpers
void createAssistantMessageEventStream;

describe('MistralProvider.streamSimple: thinking level (ADR-0024)', () => {
  const THINKING_MODEL: Model<Api> = {
    ...MODEL,
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    },
  };

  it('spawns vibe-acp with the requested level and rebuilds on a new process when the level changes', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      const first = await collectStream(
        h.provider.streamSimple(THINKING_MODEL, contextOf([user('hi')]), {
          sessionId: 'pi-t',
          reasoning: 'high',
        })
      );
      expect(first.message.stopReason).toBe('stop');
      expect(JSON.parse(h.fake.spawns[0].env[VIBE_ENV.MODELS])).toEqual([
        {
          alias: 'devstral-small',
          name: 'devstral-small-latest',
          provider: 'mistral',
          thinking: 'high',
        },
      ]);

      // same level: delta on the same session, no new process
      const second = await collectStream(
        h.provider.streamSimple(
          THINKING_MODEL,
          contextOf([user('hi'), first.message, user('again')]),
          { sessionId: 'pi-t', reasoning: 'high' }
        )
      );
      expect(second.message.stopReason).toBe('stop');
      expect(h.fake.spawns).toHaveLength(1);
      expect(h.sessionNews()).toBe(1);

      // a new level: a second process carrying it, and a rebuild
      const third = await collectStream(
        h.provider.streamSimple(
          THINKING_MODEL,
          contextOf([user('hi'), first.message, user('again'), second.message, user('more')]),
          { sessionId: 'pi-t', reasoning: 'max' }
        )
      );
      expect(third.message.stopReason).toBe('stop');
      expect(h.fake.spawns).toHaveLength(2);
      expect(JSON.parse(h.fake.spawns[1].env[VIBE_ENV.MODELS])[0].thinking).toBe('max');
      expect(h.sessionNews()).toBe(2);
    } finally {
      await h.provider.dispose();
    }
  });

  it('sets no override for a model without a thinking map, nor for a level the map marks unsupported', async () => {
    const h = makeProvider({ promptScript: textTurnScript });
    try {
      await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), {
          sessionId: 'pi-n',
          reasoning: 'high',
        })
      );
      expect(h.fake.spawns[0].env[VIBE_ENV.MODELS]).toBeUndefined();
      await collectStream(
        h.provider.streamSimple(THINKING_MODEL, contextOf([user('x')]), {
          sessionId: 'pi-m',
          reasoning: 'medium',
        })
      );
      expect(h.fake.spawns.every((s) => s.env[VIBE_ENV.MODELS] === undefined)).toBe(true);
    } finally {
      await h.provider.dispose();
    }
  });
});

// ------------------------------------------- stream heartbeat (2026-12-12 plan)

describe('MistralProvider.streamSimple: stream heartbeat during silent Vibe tool phases', () => {
  it('emits empty-delta heartbeats while a builtin tool call is in progress, stops at completion, and leaves the delivered message unchanged', async () => {
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'before' },
          });
          // builtin tool call (self.wait-like): in_progress, no MCP call behind
          // it, so no batch parks the stream — the Pi stream stays open, silent
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'wait-1',
            title: 'self.wait',
            status: 'in_progress',
            _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
          });
          await sleep(150); // silent in-progress phase: heartbeats must fire
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'wait-1',
            status: 'completed',
          });
          // 'mid' lands right after the completion: every heartbeat must
          // precede it, so the 120 ms silence that follows proves the gate
          // stopped when the call did
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'mid' },
          });
          await sleep(120); // silence with NO call in progress: no heartbeat
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'after' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: 40 }
    );
    try {
      const collected = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      // the delivered message is unchanged: heartbeat deltas appended nothing
      expect(collected.message.content).toEqual([{ type: 'text', text: 'beforemidafter' }]);
      const deltas = collected.events.filter(
        (e): e is Extract<AssistantMessageEvent, { type: 'text_delta' }> => e.type === 'text_delta'
      );
      const nonEmpty = deltas.filter((d) => d.delta !== '');
      expect(nonEmpty.map((d) => d.delta)).toEqual(['before', 'mid', 'after']);
      const empty = deltas.filter((d) => d.delta === '');
      // at least two heartbeats fired during the 150 ms in-progress window
      expect(empty.length).toBeGreaterThanOrEqual(2);
      // every heartbeat precedes 'mid', the first delta after the completion:
      // the 120 ms silence that follows produced none, so the gate stopped
      // with the call (a beat after it would land between 'mid' and 'after')
      const first = deltas.indexOf(nonEmpty[0]);
      const completion = deltas.indexOf(nonEmpty[1]);
      for (const beat of empty) {
        const at = deltas.indexOf(beat);
        expect(at).toBeGreaterThan(first);
        expect(at).toBeLessThan(completion);
      }
    } finally {
      await h.provider.dispose();
    }
  });

  it('keeps beating when Vibe sends usage_update ticks faster than the interval (ticks emit no Pi event and must not reset the beat timer)', async () => {
    // Live evidence 2026-12-13: Vibe ticks usage_update every ~60.002 s during
    // a self.wait while the beat interval is 60 s, so the tick and the beat
    // race within ms and the tick (which yields no Pi stream event) won often
    // enough that the router's stall window ran out mid-wait.
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'before' },
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'wait-1',
            title: 'self.wait',
            status: 'in_progress',
            _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
          });
          // ticks every 30 ms (< the 40 ms interval) over 240 ms of silence
          for (let i = 0; i < 8; i++) {
            await sleep(30);
            await sendUpdate(agent, sessionId, {
              sessionUpdate: 'usage_update',
              used: 100 + i,
              size: 200_000,
            });
          }
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'wait-1',
            status: 'completed',
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: 40 }
    );
    try {
      const collected = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(collected.message.content).toEqual([{ type: 'text', text: 'before' }]);
      const beats = collected.events.filter(
        (e) => e.type === 'text_delta' && (e as { delta: string }).delta === ''
      );
      // 240 ms of silence at a 40 ms interval: several beats, not zero
      expect(beats.length).toBeGreaterThanOrEqual(3);
    } finally {
      await h.provider.dispose();
    }
  });

  it('emits no heartbeat while the stream is silent with no tool call in progress (model stalls stay detectable)', async () => {
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'one' },
          });
          await sleep(150); // class-2 silence: the stall detector must see it
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'two' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: 40 }
    );
    try {
      const collected = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      const deltas = collected.events.filter(
        (e): e is Extract<AssistantMessageEvent, { type: 'text_delta' }> => e.type === 'text_delta'
      );
      expect(deltas.map((d) => d.delta)).toEqual(['one', 'two']);
    } finally {
      await h.provider.dispose();
    }
  });

  it('opens a thinking block with a visible keep-alive line when the first action is a tool call (no open block to heartbeat into)', async () => {
    // Live evidence 2026-12-13: a turn whose FIRST event is Vibe's self.wait
    // has no open content block, so every beat was skipped and the router's
    // 90 s first-token window aborted 4 of 22 waits (80-89 s). A thinking
    // delta flips that window to the stall window and shows the user the wait.
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          // the tool call is the FIRST event of the turn: no text, no thinking
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'wait-1',
            title: 'self.wait',
            status: 'in_progress',
            _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
          });
          await sleep(150); // silence: beats are due, but no block is open
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'wait-1',
            status: 'completed',
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: 40 }
    );
    try {
      const collected = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      // a thinking block with the one-line indicator was opened ...
      expect(collected.message.content[0]).toEqual({
        type: 'thinking',
        thinking: 'Vibe tool call still running; keeping the stream alive.',
      });
      // ... the text of the model follows it unchanged
      expect(collected.message.content[1]).toEqual({ type: 'text', text: 'done' });
      const thinkingDeltas = collected.events.filter(
        (e): e is Extract<AssistantMessageEvent, { type: 'thinking_delta' }> =>
          e.type === 'thinking_delta'
      );
      // the indicator line is emitted exactly once; every later beat is empty
      expect(thinkingDeltas.filter((d) => d.delta !== '').length).toBe(1);
      expect(thinkingDeltas[0]?.delta).toBe(
        'Vibe tool call still running; keeping the stream alive.'
      );
      expect(thinkingDeltas.filter((d) => d.delta === '').length).toBeGreaterThanOrEqual(1);
    } finally {
      await h.provider.dispose();
    }
  });

  it("ends the synthetic keep-alive block before the model's own thinking, so the indicator stays a standalone line", async () => {
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'wait-2',
            title: 'self.wait',
            status: 'in_progress',
            _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
          });
          await sleep(150); // beats open the synthetic keep-alive block
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'wait-2',
            status: 'completed',
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'hmm' },
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: 40 }
    );
    try {
      const collected = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      expect(collected.message.content).toEqual([
        { type: 'thinking', thinking: 'Vibe tool call still running; keeping the stream alive.' },
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'done' },
      ]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('heartbeatIntervalMs: 0 disables the heartbeat', async () => {
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'x' },
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'wait-1',
            title: 'self.wait',
            status: 'in_progress',
            _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
          });
          await sleep(130);
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'wait-1',
            status: 'completed',
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'y' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: 0 }
    );
    try {
      const collected = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      const deltas = collected.events.filter(
        (e): e is Extract<AssistantMessageEvent, { type: 'text_delta' }> => e.type === 'text_delta'
      );
      expect(deltas.map((d) => d.delta)).toEqual(['x', 'y']);
    } finally {
      await h.provider.dispose();
    }
  });

  it('resumes heartbeats on a re-attached stream while a builtin stays silent (no ACP event after the attach)', async () => {
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'before tool' },
          });
          await sendToolCallUpdate(agent, sessionId, 'effect-1', { text: 'hi' });
          const client = await h.mcpClient();
          const pending = client.callTool({ name: 'pi__echo', arguments: { text: 'hi' } });
          // wait for the batch window to close (the park), then send while the
          // Pi side is still parked: both updates below are queued for replay
          await sleep(60);
          // while the Pi stream is parked, Vibe keeps talking and starts a
          // builtin: both events are parked for replay on the next attach
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' parked text' },
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'wait-1',
            title: 'self.wait',
            status: 'in_progress',
            _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
          });
          // resolves once Pi attaches the next stream; NOTHING is sent between
          // the attach and the end of the silent window, so only the attach can
          // arm the heartbeat timer
          await pending;
          await sleep(150);
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'after wait' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: 40 }
    );
    try {
      const first = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('run the tool')]), { sessionId: 'pi-1' })
      );
      expect(first.message.stopReason).toBe('toolUse');
      const call = first.message.content.find((b) => b.type === 'toolCall');
      if (!call || call.type !== 'toolCall') throw new Error('no tool call in the first turn');
      // Pi stays parked here: the updates Vibe sends now are queued and only
      // replayed once the next stream attaches below
      await sleep(120);
      const second = await collectStream(
        h.provider.streamSimple(
          MODEL,
          contextOf([user('run the tool'), first.message, toolResult(call.id, 'echo', 'ok')]),
          { sessionId: 'pi-1' }
        )
      );
      const deltas = second.events.filter(
        (e): e is Extract<AssistantMessageEvent, { type: 'text_delta' }> => e.type === 'text_delta'
      );
      // the resumed stream has an open text block and an active builtin: the
      // attach must arm the timer, or the downstream stall window kills it
      expect(deltas.filter((d) => d.delta === '').length).toBeGreaterThanOrEqual(2);
      expect(deltas.filter((d) => d.delta !== '').map((d) => d.delta)).toEqual([
        ' parked text',
        'after wait',
      ]);
    } finally {
      await h.provider.dispose();
    }
  });

  it('treats a missing heartbeatIntervalMs as the documented default instead of flooding', async () => {
    // a hand-built config (older caller, JS) can omit the key entirely:
    // undefined <= 0 is false, and setTimeout(undefined) fires at ~0 ms
    const h = makeProvider(
      {
        promptScript: async (params, agent) => {
          const sessionId = params.sessionId;
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'a' },
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'wait-1',
            title: 'self.wait',
            status: 'in_progress',
            _meta: { [TOOL_CALL_META_TOOL_NAME]: 'self.wait' },
          });
          await sleep(150);
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'wait-1',
            status: 'completed',
          });
          await sendUpdate(agent, sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'b' },
          });
          return { stopReason: 'end_turn' };
        },
      },
      { heartbeatIntervalMs: undefined as unknown as number }
    );
    try {
      const collected = await collectStream(
        h.provider.streamSimple(MODEL, contextOf([user('hi')]), { sessionId: 'pi-1' })
      );
      const deltas = collected.events.filter(
        (e): e is Extract<AssistantMessageEvent, { type: 'text_delta' }> => e.type === 'text_delta'
      );
      // the 60 s default cannot fire inside a 150 ms window
      expect(deltas.map((d) => d.delta)).toEqual(['a', 'b']);
    } finally {
      await h.provider.dispose();
    }
  });
});

describe('MistralProvider.streamSimple: the awaitLiveModels gate (ADR-0032)', () => {
  it('a rejecting gate fails the turn before it starts, without spawning vibe-acp', async () => {
    const fake = makeFakeSpawn();
    const provider = new MistralProvider({
      config: CONFIG,
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir: LOG_DIR,
      awaitLiveModels: () => Promise.reject(new Error('vibe-acp discovery exploded')),
    });
    try {
      const collected = await collectStream(provider.streamSimple(MODEL, contextOf([user('hi')])));
      expect(collected.message.stopReason).toBe('error');
      expect(collected.message.errorMessage).toContain(
        'model discovery failed before the first turn'
      );
      expect(collected.message.errorMessage).toContain('vibe-acp discovery exploded');
      expect(fake.spawns).toHaveLength(0); // no session state was ever created
      // no prompt was started, so no request diagnostic (ADR-0034)
      expect(collected.message.diagnostics).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });

  it('an abort while the gate is pending ends the stream as aborted before the turn started', async () => {
    const fake = makeFakeSpawn();
    const controller = new AbortController();
    const provider = new MistralProvider({
      config: CONFIG,
      cwd: CWD,
      aliasByApiId: ALIAS_BY_API_ID,
      spawnChild: fake.spawnChild,
      onAnomaly: () => {},
      logDir: LOG_DIR,
      // a discovery that never settles
      awaitLiveModels: () => new Promise<void>(() => {}),
    });
    try {
      const stream = provider.streamSimple(MODEL, contextOf([user('hi')]), {
        signal: controller.signal,
      });
      const collectedP = collectStream(stream);
      controller.abort();
      const collected = await collectedP;
      expect(collected.message.stopReason).toBe('aborted');
      expect(collected.message.errorMessage).toContain('aborted before the turn started');
      // no prompt was started, so no request diagnostic (ADR-0034)
      expect(collected.message.diagnostics).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });
});
