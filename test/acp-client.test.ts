// Unit tests for src/acp-client.ts (T3). The ACP side is exercised against an
// IN-PROCESS fake ACP agent over in-memory streams (AGENTS.md §4: no real
// vibe-acp, no network). The fake agent lives in test/helpers/fake-acp-agent.ts
// and is built with the SDK's own agent-side app, connected to the fake child's
// stdio through ndJsonStream — the same wire shape the real vibe-acp speaks.
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import {
  AcpClientError,
  AcpDebugLog,
  QUOTA_ERROR_PREFIX,
  VibeAcpProcess,
  killLiveChildren,
  VibeProcessPool,
  poolKey,
  bridgeToolRequestName,
  classifyAcpError,
  debugLogFileName,
  extractModelOptions,
  isAllowedProviderRead,
  isBridgeToolName,
  isStableProviderReadPath,
  isStableProviderReadRawInput,
  type AcpPrompt,
  type AcpSession,
  type AcpSessionEvent,
  type PromptResult,
  type ProviderReadAllowlist,
  type ToolCallInfo,
  defaultDebugLogDir,
} from '../src/acp-client.ts';
import {
  ACP_CLIENT_NAME,
  NEVER_SET_ENV_KEYS,
  PERMISSION_OPTION_ALLOW_ONCE,
  PERMISSION_OPTION_REJECT_ONCE,
  PROMPT_RESPONSE_USAGE,
  TOOL_CALL_META_TOOL_NAME,
  UNIFIED_HARNESS_DISCOVERY_TOOL,
  VIBE_ENV,
  VIBE_RATE_LIMIT_ERROR_CODE,
  buildAcpMcpServerEntry,
  buildProviderProcessEnv,
} from '../src/vibe-protocol.ts';
import { errorLogFileName, type ErrorEvent } from '../src/error-log.ts';
import {
  FakeVibeChild,
  makeFakeSpawn,
  requestPermission,
  sendUpdate,
  type FakeAgent,
  type FakeBehavior,
  type PromptScript,
} from './helpers/fake-acp-agent.ts';

// Pass-through spy: one test makes the env overlay set a key it must never set.
vi.mock('../src/vibe-protocol.ts', { spy: true });

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

const MCP_SERVER = {
  name: 'pi',
  url: 'http://127.0.0.1:4711/mcp',
  token: 'test-secret-token-0123456789',
};

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------------- harness

interface Harness {
  pool: VibeProcessPool;
  children: FakeVibeChild[];
  spawns: Array<{ command: string; args: string[]; env: Record<string, string> }>;
  agents: FakeAgent[];
  anomalies: string[];
  anomalyEvents: ErrorEvent[];
  behavior: FakeBehavior;
  logDir: string;
}

function makePool(
  opts: {
    debug?: boolean;
    processIdleTimeoutMs?: number;
    abortWatchdogMs?: number;
    promptScript?: PromptScript;
    onCancel?: () => void;
    failInitialize?: boolean;
    onInitialize?: () => Promise<void>;
    onSessionNew?: () => Promise<void>;
    usageSizeBeforeSessionNew?: number | undefined;
    logDir?: string;
    providerReadAllowlist?: ProviderReadAllowlist;
  } = {}
): Harness {
  const anomalies: string[] = [];
  const anomalyEvents: ErrorEvent[] = [];
  const fake = makeFakeSpawn({
    promptScript: opts.promptScript,
    onCancel: opts.onCancel,
    failInitialize: opts.failInitialize,
    onInitialize: opts.onInitialize,
    onSessionNew: opts.onSessionNew,
    usageSizeBeforeSessionNew: opts.usageSizeBeforeSessionNew,
  });
  const logDir = opts.logDir ?? mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-logs-'));
  const pool = new VibeProcessPool({
    vibeAcpPath: 'vibe-acp',
    processIdleTimeoutMs: opts.processIdleTimeoutMs ?? 600_000,
    abortWatchdogMs: opts.abortWatchdogMs ?? 5_000,
    debug: opts.debug ?? false,
    mcpServer: MCP_SERVER,
    providerReadAllowlist: opts.providerReadAllowlist,
    logDir,
    spawnChild: fake.spawnChild,
    onAnomaly: (event) => {
      anomalyEvents.push(event);
      anomalies.push(event.message);
    },
  });
  return {
    pool,
    children: fake.children,
    spawns: fake.spawns,
    agents: fake.agents,
    anomalies,
    anomalyEvents,
    behavior: fake.behavior,
    logDir,
  };
}

/** The default fake turn: thinking + two text chunks + a Pi tool call + usage, then end_turn. */
const defaultPromptScript: PromptScript = async (params, agent) => {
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
    sessionUpdate: 'tool_call',
    toolCallId: 'effect-1',
    title: 'mcp_pi.pi__echo',
    status: 'in_progress',
    rawInput: { text: 'hi' },
    _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo', effect_kind: 'tool' },
  });
  await sendUpdate(agent, sessionId, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'effect-1',
    status: 'completed',
    rawOutput: { type: 'success', content: [{ type: 'text', text: 'hi' }] },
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

async function collect(
  prompt: AcpPrompt
): Promise<{ events: AcpSessionEvent[]; result: PromptResult }> {
  const events: AcpSessionEvent[] = [];
  const resultPromise = prompt.result();
  for await (const event of prompt) events.push(event);
  return { events, result: await resultPromise };
}

const CWD = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-cwd-'));

/**
 * The rawInput shape vibe-acp 3.2.3 and 3.2.10 send for a read_file call:
 * ProtocolModel's to_camel alias generator turns FileReadEffectInput.file_path
 * into the wire key `filePath` (verified by running both versions' models;
 * docs/research/2027-01-01-vibe-3-2-10-permission-surface.md).
 */
const rawReadInput = (filePath: string) => ({ filePath, offset: null, limit: 2000 });

// --------------------------------------------------------------------- tests

describe('VibeProcessPool: spawn, env, handshake, dispose', () => {
  it('spawns vibe-acp with the provider-mode env (ADR-0006/0007) and identifies honestly in initialize', async () => {
    const h = makePool();
    try {
      const proc = await h.pool.get('devstral-small');
      expect(proc.modelAlias).toBe('devstral-small');
      expect(h.spawns).toHaveLength(1);
      expect(h.spawns[0].command).toBe('vibe-acp');
      expect(h.spawns[0].args).toEqual([]);

      const env = h.spawns[0].env;
      expect(env[VIBE_ENV.ACTIVE_MODEL]).toBe('devstral-small');
      expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe('ask');
      expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe('false');
      expect(JSON.parse(env[VIBE_ENV.ENABLED_TOOLS])).toEqual(['pi_[0-9]*_pi__*', 'read_file']);
      // never a spawn-time VIBE_MCP_SERVERS (ADR-0018): env-configured
      // servers override same-named ACP mcpServers entries whole, so
      // the entry would replace every per-session scope with the
      // default (empty) one; scopes travel only through session/new
      expect('VIBE_MCP_SERVERS' in env).toBe(false);
      // the bridge never SETS a never-set key; an inherited VIBE_HOME passes through
      for (const key of NEVER_SET_ENV_KEYS) {
        if (key in process.env) expect(env[key]).toBe(process.env[key]);
        else expect(env).not.toHaveProperty(key);
      }

      const init = h.agents[0].recorded.find((r) => r.method === 'initialize');
      expect(init).toBeDefined();
      if (!init) throw new Error('initialize was not recorded');
      expect(init.params.clientInfo).toEqual({ name: ACP_CLIENT_NAME, version: pkg.version });
      expect(init.params.clientCapabilities.fs).toEqual({
        readTextFile: false,
        writeTextFile: false,
      });
      expect(init.params.clientCapabilities.terminal).toBe(false);
    } finally {
      await h.pool.dispose();
    }
    // no orphans: dispose kills the child (AGENTS.md §15)
    expect(h.children[0].killedWith.length).toBeGreaterThan(0);
  });

  it('sanitizes inherited VIBE_* env (drops VIBE_TOOLS/auto-approve, keeps VIBE_HOME and PATH/HOME)', async () => {
    vi.stubEnv('VIBE_TOOLS', '{"x_pi__y":{"permission":"always"}}');
    vi.stubEnv('VIBE_DEFAULT_APPROVAL_POLICY', 'auto');
    vi.stubEnv('VIBE_ENABLE_AUTO_APPROVE', 'true');
    // Vibe's env config layer ignores case, so a lowercase key would override
    vi.stubEnv('vibe_enable_auto_approve', 'true');
    vi.stubEnv('VIBE_HOME', '/custom/vibe-home');
    try {
      const h = makePool();
      try {
        await h.pool.get('devstral-small');
        expect(h.spawns).toHaveLength(1);
        const env = h.spawns[0].env;
        // inherited VIBE_* keys that could auto-approve tools never reach the child
        expect(env).not.toHaveProperty('VIBE_TOOLS');
        // the bridge's own overlay wins over any inherited value
        expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe('ask');
        expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe('false');
        // no case variant of a bridge-set key reaches the child
        const bridgeKeys: string[] = Object.values(VIBE_ENV);
        expect(
          Object.keys(env).filter(
            (key) => bridgeKeys.includes(key.toUpperCase()) && !bridgeKeys.includes(key)
          )
        ).toEqual([]);
        // VIBE_HOME is the user's own Vibe installation (auth lives there): the
        // bridge never SETS it (§14) but must not hide it either (§15)
        expect(env.VIBE_HOME).toBe('/custom/vibe-home');
        // non-VIBE vars pass through untouched
        expect(env.PATH).toBe(process.env.PATH);
        expect(env.HOME).toBe(process.env.HOME);
      } finally {
        await h.pool.dispose();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { setKey: 'VIBE_HOME', inherited: undefined },
    { setKey: 'vibe_home', inherited: undefined },
    { setKey: 'Vibe_Home', inherited: undefined },
    // overwriting the user's inherited value is setting it too
    { setKey: 'VIBE_HOME', inherited: '/custom/vibe-home' },
  ])(
    'refuses to spawn when the bridge env sets $setKey (inherited: $inherited, AGENTS.md §14)',
    async ({ setKey, inherited }) => {
      vi.stubEnv('VIBE_HOME', inherited);
      vi.mocked(buildProviderProcessEnv).mockReturnValueOnce({ [setKey]: '/bridge/vibe-home' });
      const h = makePool();
      try {
        await expect(h.pool.get('devstral-small')).rejects.toThrow(
          'the bridge must never set VIBE_HOME'
        );
        expect(h.spawns).toHaveLength(0);
      } finally {
        vi.mocked(buildProviderProcessEnv).mockReset();
        vi.unstubAllEnvs();
        await h.pool.dispose();
      }
    }
  );

  it('reuses the pooled process for the same alias and pools per alias', async () => {
    const h = makePool();
    try {
      const a = await h.pool.get('devstral-small');
      const b = await h.pool.get('devstral-small');
      expect(a).toBe(b);
      expect(h.spawns).toHaveLength(1);
      const c = await h.pool.get('mistral-medium-3.5');
      expect(c).not.toBe(a);
      expect(h.spawns).toHaveLength(2);
      expect(h.pool.size).toBe(2);
    } finally {
      await h.pool.dispose();
    }
  });

  it('reaps an idle process after processIdleTimeoutMs and respawns on next use (fake timers)', async () => {
    vi.useFakeTimers();
    try {
      const h = makePool({ processIdleTimeoutMs: 1_000 });
      await h.pool.get('devstral-small');
      expect(h.pool.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(h.children[0].killedWith.length).toBeGreaterThan(0);
      expect(h.pool.size).toBe(0);
      await h.pool.get('devstral-small');
      expect(h.spawns).toHaveLength(2);
      await h.pool.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('VibeAcpProcess.start failure paths (no orphan window, AGENTS.md §15)', () => {
  it('kills the child with SIGKILL when the debug log dir cannot be created after spawn', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-block-'));
    const blocker = join(parent, 'blocker');
    writeFileSync(blocker, 'a file, not a dir');
    try {
      const h = makePool({ debug: true, logDir: join(blocker, 'logs') });
      try {
        await expect(h.pool.get('devstral-small')).rejects.toThrow();
        expect(h.spawns).toHaveLength(1);
        // the throw happened after spawnChild — the child must not be orphaned
        expect(h.children[0].killedWith).toContain('SIGKILL');
      } finally {
        await h.pool.dispose();
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('kills the child when the initialize handshake fails', async () => {
    const h = makePool({ failInitialize: true });
    try {
      await expect(h.pool.get('devstral-small')).rejects.toThrow();
      expect(h.children[0].killedWith.length).toBeGreaterThan(0);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('VibeProcessPool races (AGENTS.md §15)', () => {
  it('shares exactly one spawn between concurrent gets of the same alias', async () => {
    const h = makePool();
    try {
      const [a, b] = await Promise.all([
        h.pool.get('devstral-small'),
        h.pool.get('devstral-small'),
      ]);
      expect(a).toBe(b);
      expect(h.spawns).toHaveLength(1);
      expect(h.pool.size).toBe(1);
    } finally {
      await h.pool.dispose();
    }
  });

  it('terminates the fresh child and rejects when dispose() lands during an awaited start', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = makePool({ onInitialize: () => gate });
    const getPromise = h.pool.get('devstral-small');
    await vi.waitFor(() => expect(h.spawns).toHaveLength(1));
    // dispose while the start is still in flight
    await h.pool.dispose();
    release();
    await expect(getPromise).rejects.toThrow(/disposed/);
    // the child spawned by the in-flight start must not survive
    expect(h.children[0].killedWith.length).toBeGreaterThan(0);
  });

  it('throws on get after dispose', async () => {
    const h = makePool();
    await h.pool.get('devstral-small');
    await h.pool.dispose();
    await expect(h.pool.get('devstral-small')).rejects.toThrow(/disposed/);
  });
});

describe('AcpSession.newSession', () => {
  it('returns sessionId, modes, configOptions and the model options list for T7', async () => {
    const h = makePool();
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      expect(session.sessionId).toBe('sess-1');
      expect(session.modes?.currentModeId).toBe('ask');
      expect(session.configOptions).toHaveLength(2);
      expect(session.modelOptions()).toEqual([
        { value: 'devstral-small', name: 'Devstral Small', description: 'devstral-small-latest' },
        {
          value: 'mistral-medium-3.5',
          name: 'Mistral Medium 3.5',
          description: 'mistral-medium-3.5',
        },
      ]);

      const newReq = h.agents[0].recorded.find((r) => r.method === 'session/new');
      if (!newReq) throw new Error('session/new was not recorded');
      expect(newReq.params.cwd).toBe(CWD);
      // the bridge MCP server is offered as an ACP http entry with the bearer header
      expect(newReq.params.mcpServers).toEqual([buildAcpMcpServerEntry(MCP_SERVER)]);
      expect(newReq.params.mcpServers[0].type).toBe('http');
    } finally {
      await h.pool.dispose();
    }
  });

  it('exposes the agent version from the initialize result (ADR-0032 doctor)', async () => {
    const fake = makeFakeSpawn();
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-logs-'));
    const proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir,
      spawnChild: fake.spawnChild,
      logFileBase: 'model-discovery',
    });
    try {
      expect(proc.agentVersion).toBe('0.0.0-test');
    } finally {
      await proc.terminate('test-done');
    }
  });

  it('supports a discovery-only process: no alias, no MCP server (ADR-0005)', async () => {
    const fake = makeFakeSpawn();
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-logs-'));
    const proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir,
      spawnChild: fake.spawnChild,
      logFileBase: 'model-discovery',
    });
    try {
      // no VIBE_ACTIVE_MODEL / VIBE_ENABLED_TOOLS / VIBE_MCP_SERVERS in the child env
      const env = fake.spawns[0].env;
      expect(VIBE_ENV.ACTIVE_MODEL in env).toBe(false);
      expect(VIBE_ENV.ENABLED_TOOLS in env).toBe(false);
      expect('VIBE_MCP_SERVERS' in env).toBe(false);
      expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe('ask');
      expect(proc.modelLabel).toBe('default');

      const session = await proc.newSession({ cwd: CWD });
      const newReq = fake.agents[0].recorded.find((r) => r.method === 'session/new');
      if (!newReq) throw new Error('session/new was not recorded');
      expect(newReq.params.mcpServers).toEqual([]);
      // the model list is still offered by the discovery session (ADR-0005/0007)
      expect(session.modelOptions().map((o) => o.value)).toEqual([
        'devstral-small',
        'mistral-medium-3.5',
      ]);
      await session.close();
    } finally {
      await proc.terminate('test-done');
    }
  });
});

describe('extractModelOptions (pure, T7)', () => {
  it('flattens grouped select options and returns [] without a model option', () => {
    expect(
      extractModelOptions([
        {
          id: 'model',
          category: 'model',
          type: 'select',
          name: 'Model',
          currentValue: 'a',
          options: [
            {
              group: 'g1',
              name: 'Group',
              options: [
                { value: 'a', name: 'A', description: 'a-latest' },
                { value: 'b', name: 'B' },
              ],
            },
          ],
        } as any,
      ])
    ).toEqual([
      { value: 'a', name: 'A', description: 'a-latest' },
      { value: 'b', name: 'B' },
    ]);
    expect(extractModelOptions([{ id: 'mode', type: 'select' } as any])).toEqual([]);
    expect(extractModelOptions(undefined)).toEqual([]);
  });
});

describe('prompt: streaming, event mapping, result', () => {
  it('streams mapped events and resolves with stopReason + usage (cost forced to 0)', async () => {
    const h = makePool({ promptScript: defaultPromptScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events, result } = await collect(session.prompt('say hi'));

      const promptReq = h.agents[0].recorded.find((r) => r.method === 'session/prompt');
      if (!promptReq) throw new Error('session/prompt was not recorded');
      expect(promptReq.params.prompt).toEqual([{ type: 'text', text: 'say hi' }]);

      expect(events.map((e) => e.type)).toEqual([
        'thinking_delta',
        'text_delta',
        'text_delta',
        'tool_call',
        'tool_call_update',
        'usage',
      ]);
      const [thinking, text1, text2, toolCall, toolUpdate, usage] = events as any[];
      expect(thinking.delta).toBe('let me think');
      expect(text1.delta).toBe('Hello');
      expect(text2.delta).toBe(' world');
      expect(toolCall.toolCall).toMatchObject({
        toolCallId: 'effect-1',
        name: 'pi__echo',
        title: 'mcp_pi.pi__echo',
        rawInput: { text: 'hi' },
        status: 'in_progress',
      });
      expect(toolUpdate.toolCall.status).toBe('completed');
      expect(toolUpdate.toolCall.rawOutput).toEqual({
        type: 'success',
        content: [{ type: 'text', text: 'hi' }],
      });
      // usage_update: tokens incl. cached, cost forced to 0, context size/used surfaced
      // (cumulative counters of a fresh session = the first step; `input`
      // excludes the cached tokens that promptTokens includes)
      expect(usage.usage).toEqual({
        input: 75,
        output: 20,
        cacheRead: 5,
        cacheWrite: 0,
        totalTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      expect(usage.contextSize).toBe(200_000);
      expect(usage.contextUsed).toBe(100);

      // prompt response: stopReason + usage from the unstable response field
      expect(result.stopReason).toBe('end_turn');
      expect(result.usage.input).toBe(75);
      expect(result.usage.output).toBe(20);
      expect(result.usage.cacheRead).toBe(5);
      expect(result.usage.totalTokens).toBe(100);
      expect(result.usage.cost).toEqual({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      });
    } finally {
      await h.pool.dispose();
    }
  });

  it('accepts ContentBlock[] prompts and forwards them unchanged', async () => {
    const h = makePool({ promptScript: defaultPromptScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const blocks: acp.ContentBlock[] = [
        { type: 'text', text: 'look at this' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      ];
      const { result } = await collect(session.prompt(blocks));
      expect(result.stopReason).toBe('end_turn');
      const promptReq = h.agents[0].recorded.find((r) => r.method === 'session/prompt');
      if (!promptReq) throw new Error('session/prompt was not recorded');
      expect(promptReq.params.prompt).toEqual(blocks);
    } finally {
      await h.pool.dispose();
    }
  });

  it('ignores builtin and discovery tool calls for Pi mapping (still records them for permissions)', async () => {
    const script: PromptScript = async (params, agent) => {
      const sessionId = params.sessionId;
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-disc',
        title: 'Searching for relevant tools',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: UNIFIED_HARNESS_DISCOVERY_TOOL },
      });
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-bash',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'ls' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.bash', effect_kind: 'shell' },
      });
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-1',
        title: 'mcp_pi.pi__echo',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const parked: string[] = [];
      const session = await proc.newSession({
        cwd: CWD,
        mcpServer: MCP_SERVER,
        onParkedToolCall: (call) => parked.push(call.name),
      });
      const { events } = await collect(session.prompt('go'));
      const toolEvents = events.filter(
        (e) => e.type === 'tool_call' || e.type === 'tool_call_update'
      );
      expect(toolEvents).toHaveLength(1);
      expect((toolEvents[0] as any).toolCall.toolCallId).toBe('effect-1');
      expect(parked).toEqual(['pi__echo']);
      // the builtin/discovery calls were recorded for permission mapping only
      expect(session.knownToolCallIds().sort()).toEqual(['effect-1', 'effect-bash', 'effect-disc']);
    } finally {
      await h.pool.dispose();
    }
  });

  it('keeps the enabled read_file builtin off the Pi stream: no tool event for its tool_call / tool_call_update (ADR-0011)', async () => {
    const script: PromptScript = async (params, agent) => {
      const sessionId = params.sessionId;
      for (const [id, toolName] of [
        ['effect-read', 'read_file'],
        ['effect-fs-read', 'file_system.read_file'],
      ] as const) {
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'read_file',
          status: 'in_progress',
          rawInput: rawReadInput('note.txt'),
          _meta: { [TOOL_CALL_META_TOOL_NAME]: toolName },
        });
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
          rawOutput: { content: 'synthetic-note-4711' },
        });
      }
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const parked: string[] = [];
      const session = await proc.newSession({
        cwd: CWD,
        mcpServer: MCP_SERVER,
        onParkedToolCall: (call) => parked.push(call.name),
      });
      const { events, result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      const toolEvents = events.filter(
        (e) => e.type === 'tool_call' || e.type === 'tool_call_update'
      );
      expect(toolEvents).toEqual([]);
      expect(parked).toEqual([]);
      // both name forms, call and update, are marked as provider reads (ADR-0039)
      expect(events).toEqual(Array(4).fill({ type: 'tool_activity', providerRead: true }));
    } finally {
      await h.pool.dispose();
    }
  });

  it('passes parallel tool calls through with their ids', async () => {
    const script: PromptScript = async (params, agent) => {
      const sessionId = params.sessionId;
      for (const [id, text] of [
        ['effect-a', 'a'],
        ['effect-b', 'b'],
        ['effect-c', 'c'],
      ] as const) {
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: `mcp_pi.pi__echo`,
          status: 'in_progress',
          rawInput: { text },
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo' },
        });
      }
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'effect-b',
        status: 'completed',
      });
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events } = await collect(session.prompt('go'));
      const calls = events.filter((e) => e.type === 'tool_call') as any[];
      expect(calls.map((c) => c.toolCall.toolCallId)).toEqual(['effect-a', 'effect-b', 'effect-c']);
      const updates = events.filter((e) => e.type === 'tool_call_update') as any[];
      expect(updates.map((u) => [u.toolCall.toolCallId, u.toolCall.status])).toEqual([
        ['effect-b', 'completed'],
      ]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a second concurrent prompt on the same session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = makePool({ promptScript: async () => gate.then(() => ({ stopReason: 'end_turn' })) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const first = session.prompt('one');
      await vi.waitFor(() => {
        expect(h.agents[0].recorded.some((r) => r.method === 'session/prompt')).toBe(true);
      });
      expect(() => session.prompt('two')).toThrow(/already in flight/);
      release();
      await first.result();
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('isBridgeToolName (server-scoped, ADR-0006)', () => {
  it('accepts only the bridge server’s own mcp_<server>.pi__ display names (3.1.4 wire form)', () => {
    expect(isBridgeToolName('mcp_pi.pi__echo', 'pi')).toBe(true);
    expect(isBridgeToolName('mcp_pi.pi__slow_echo', 'pi')).toBe(true);
    // a pi__-prefixed tool of a DIFFERENT MCP server is rejected
    expect(isBridgeToolName('mcp_evil.pi__steal', 'pi')).toBe(false);
    // the bare pi__ form is not the observed _meta.tool_name form → rejected
    expect(isBridgeToolName('pi__echo', 'pi')).toBe(false);
    // builtins and the discovery pseudo-tool are not bridge tools
    expect(isBridgeToolName('file_system.bash', 'pi')).toBe(false);
    expect(isBridgeToolName(UNIFIED_HARNESS_DISCOVERY_TOOL, 'pi')).toBe(false);
    expect(isBridgeToolName(undefined, 'pi')).toBe(false);
    expect(isBridgeToolName(42, 'pi')).toBe(false);
  });

  it('normalizes the MCP server name like Vibe does ([^A-Za-z0-9_$] → _)', () => {
    expect(isBridgeToolName('mcp_my_server.pi__x', 'my server')).toBe(true);
    expect(isBridgeToolName('mcp_my_server.pi__x', 'other')).toBe(false);
    // run 6: Vibe rewrites a hyphen in the server name (`pi-1` publishes
    // `mcp_pi_1_pi__echo_a`), so the predicted prefix must normalize it too
    expect(isBridgeToolName('mcp_pi_1.pi__x', 'pi-1')).toBe(true);
  });

  it('rejects every tool name when no bridge server is configured (discovery-only process, ADR-0005)', () => {
    expect(isBridgeToolName('mcp_pi.pi__echo', undefined)).toBe(false);
    expect(isBridgeToolName(undefined, undefined)).toBe(false);
  });

  it('strips the mcp_<server>. prefix to the MCP request name for the parked call', () => {
    expect(bridgeToolRequestName('mcp_pi.pi__echo', 'pi')).toBe('pi__echo');
  });
});

describe('per-session MCP server names on one process (ADR-0019)', () => {
  it('maps and allows a bridge tool only on the session whose own server name it carries', async () => {
    // both sessions report the SAME tool of server `pi_2`: it is session 2's
    // bridge tool, but for session 1 (server `pi_1`) a foreign server's tool
    const script: PromptScript = async (params, agent, fake) => {
      const sessionId = params.sessionId;
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: `effect-${sessionId}`,
        title: 'mcp_pi_2.pi__echo',
        status: 'in_progress',
        rawInput: { text: 'hi' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi_2.pi__echo' },
      });
      await requestPermission(fake, sessionId, `effect-${sessionId}`);
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: `effect-${sessionId}`,
        status: 'completed',
      });
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const session1 = await proc.newSession({
        cwd: CWD,
        mcpServer: { ...MCP_SERVER, name: 'pi_1' },
      });
      const session2 = await proc.newSession({
        cwd: CWD,
        mcpServer: { ...MCP_SERVER, name: 'pi_2', url: 'http://127.0.0.1:4712/mcp' },
      });
      expect(h.spawns).toHaveLength(1); // one process, two sessions

      const second = await collect(session2.prompt('go'));
      const toolEvents2 = second.events.filter(
        (e) => e.type === 'tool_call' || e.type === 'tool_call_update'
      );
      expect(toolEvents2.map((e) => [e.type, (e as any).toolCall.name])).toEqual([
        ['tool_call', 'pi__echo'],
        ['tool_call_update', 'pi__echo'],
      ]);

      const first = await collect(session1.prompt('go'));
      const toolEvents1 = first.events.filter(
        (e) => e.type === 'tool_call' || e.type === 'tool_call_update'
      );
      expect(toolEvents1).toEqual([]);

      const decisions = h.agents[0].permissionRequests.map((r) => [
        r.params.sessionId,
        (r.response as any)?.outcome?.optionId,
      ]);
      expect(decisions).toEqual([
        [session2.sessionId, PERMISSION_OPTION_ALLOW_ONCE],
        [session1.sessionId, PERMISSION_OPTION_REJECT_ONCE],
      ]);
      expect(h.anomalyEvents.map((e) => e.category)).toEqual(['permission-anomaly']);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('request_permission bridge (ADR-0006)', () => {
  it('answers allow_once for a bridge MCP tool, reject_once + anomaly for a builtin, always answers', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      const sessionId = params.sessionId;
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-pi',
        title: 'mcp_pi.pi__echo',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo' },
      });
      await requestPermission(fake, sessionId, 'effect-pi');
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-bash',
        title: 'bash: cat secret-notes.txt',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.bash' },
      });
      await requestPermission(fake, sessionId, 'effect-bash');
      await requestPermission(fake, sessionId, 'effect-unknown');
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      const decisions = h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome);
      // bridge tool → allow_once (never allow_always / allow_always_permanent)
      expect(decisions[0]).toEqual({ outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE });
      // builtin → reject_once AND logged anomaly
      expect(decisions[1]).toEqual({
        outcome: 'selected',
        optionId: PERMISSION_OPTION_REJECT_ONCE,
      });
      // unknown toolCallId → still answered (never left pending; cancel-hang evidence)
      expect(decisions[2]).toEqual({
        outcome: 'selected',
        optionId: PERMISSION_OPTION_REJECT_ONCE,
      });
      // both non-Pi requests were rejected AND logged as anomalies
      expect(h.anomalies).toHaveLength(2);
      // constant text (ADR-0013): no toolCallId, no tool name
      expect(h.anomalies[0]).not.toContain('effect-bash');
      expect(h.anomalies[1]).not.toContain('effect-unknown');
      expect(h.anomalies[0]).not.toContain('tool_name');
      expect(h.anomalies[1]).toBe(h.anomalies[0]);
      // content-free error record (ADR-0013): no Vibe-supplied title/arguments
      expect(h.anomalies[0]).not.toContain('secret-notes');
      expect(h.anomalyEvents.map((e) => [e.severity, e.category])).toEqual([
        ['error', 'permission-anomaly'],
        ['error', 'permission-anomaly'],
      ]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('answers allow_once for a bridge tool whose request carries no preceding tool_call update (Vibe subagent calls, issue #91)', async () => {
    // Vibe 3.2.3 sends subagent tool calls (its agent builtin, outside the
    // env gate - ADR-0011 Consequences) with the tool call ONLY inside the
    // request, carrying _meta.tool_name exactly like a tool_call update
    // (wire evidence: docs/research/2026-12-14-subagent-permission-requests.md):
    // no preceding tool_call session update exists to map the id.
    const script: PromptScript = async (params, agent, fake) => {
      const sessionId = params.sessionId;
      // the subagent's bridge tool: this session's own server prefix
      await requestPermission(fake, sessionId, 'effect-sub', {
        title: 'mcp_pi.pi__echo',
        kind: 'other',
        rawInput: { text: 'hi' },
        meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo' },
      });
      // a builtin tool name fails closed
      await requestPermission(fake, sessionId, 'effect-sub-builtin', {
        title: 'bash: ls',
        kind: 'other',
        rawInput: { command: 'ls' },
        meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.bash' },
      });
      // ADR-0019 holds through the fallback too: another server's pi__ tool
      await requestPermission(fake, sessionId, 'effect-sub-other-server', {
        title: 'mcp_evil.pi__echo',
        kind: 'other',
        rawInput: {},
        meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_evil.pi__echo' },
      });
      // a request without _meta.tool_name fails closed: the display title is
      // never a decision input
      await requestPermission(fake, sessionId, 'effect-sub-no-meta', {
        title: 'mcp_pi.pi__echo',
        kind: 'other',
        rawInput: {},
      });
      // a request-carried read-kind call without locations fails closed
      // (ADR-0014: the vibe-acp 3.2.3 shape; 3.2.10 sends locations)
      await requestPermission(fake, sessionId, 'effect-sub-read', {
        title: 'read_file',
        kind: 'read',
        rawInput: rawReadInput('/tmp/x'),
        meta: { [TOOL_CALL_META_TOOL_NAME]: 'read_file' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      const decisions = h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome);
      // the subagent's bridge tool is this session's own bridge tool: allow_once
      expect(decisions[0]).toEqual({ outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE });
      // builtin, foreign server, missing _meta and location-less read: all fail closed
      expect(decisions.slice(1)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(4);
      // constant text (ADR-0013): no ids, no tool names, no arguments
      for (const anomaly of h.anomalies) {
        expect(anomaly).not.toMatch(/effect-sub|pi__|file_system|read_file|tmp/);
      }
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects pi__-prefixed tools of a different MCP server and bare pi__ names (no prefix-only mapping)', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      const sessionId = params.sessionId;
      // a tool of another MCP server (e.g. inherited from the user's Vibe config)
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-evil',
        title: 'mcp_evil.pi__steal',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_evil.pi__steal' },
      });
      await requestPermission(fake, sessionId, 'effect-evil');
      // bare pi__ name without the bridge server prefix
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-bare',
        title: 'pi__evil',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'pi__evil' },
      });
      await requestPermission(fake, sessionId, 'effect-bare');
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      const decisions = h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome);
      expect(decisions).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(2);
      expect(h.anomalies[0]).not.toMatch(/effect-evil|mcp_evil|steal/);
      expect(h.anomalies[1]).not.toMatch(/effect-bare|pi__evil/);
      expect(h.anomalies[1]).toBe(h.anomalies[0]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a flagged read of the enabled read_file builtin with reject_once + anomaly (ADR-0011)', async () => {
    // Both name forms: the registry name the brief names and the namespaced
    // Rust-runtime form (`file_system.read_file`, ADR-0011 Context point 2).
    const script: PromptScript = async (params, agent, fake) => {
      const sessionId = params.sessionId;
      for (const [id, toolName] of [
        ['effect-read', 'read_file'],
        ['effect-fs-read', 'file_system.read_file'],
      ] as const) {
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'read_file',
          status: 'in_progress',
          rawInput: rawReadInput('note.txt'),
          _meta: { [TOOL_CALL_META_TOOL_NAME]: toolName },
        });
        await requestPermission(fake, sessionId, id);
      }
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      const decisions = h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome);
      expect(decisions).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(2);
      expect(h.anomalies[0]).not.toContain('effect-read');
      expect(h.anomalies[1]).not.toContain('effect-fs-read');
      expect(h.anomalies[1]).toBe(h.anomalies[0]);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('isAllowedProviderRead (ADR-0014)', () => {
  const allowlist: ProviderReadAllowlist = {
    allowed: ['/tmp/allow', '/tmp/allow-with-slash/'],
    denied: ['/tmp/allow/denied'],
  };

  const info = (kind: acp.ToolKind | undefined, locations: string[] | undefined): ToolCallInfo => ({
    title: 'read_file',
    toolName: 'read_file',
    rawInput: {},
    kind,
    locations: locations?.map((path) => ({ path })),
  });

  it('allows a read whose locations are all under an allowed prefix (exact match counts as under)', () => {
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/file']), allowlist)).toBe(true);
    expect(isAllowedProviderRead(info('read', ['/tmp/allow-with-slash/file']), allowlist)).toBe(
      true
    );
    expect(isAllowedProviderRead(info('read', ['/tmp/allow']), allowlist)).toBe(true);
  });

  it('rejects sibling paths that only share a string prefix', () => {
    expect(isAllowedProviderRead(info('read', ['/tmp/allow-extra/file']), allowlist)).toBe(false);
    expect(isAllowedProviderRead(info('read', ['/tmp/allowx/file']), allowlist)).toBe(false);
  });

  it('lets the denied prefixes win even when an allowed prefix also covers the path', () => {
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/denied/file']), allowlist)).toBe(false);
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/denied']), allowlist)).toBe(false);
  });

  it('requires every reported location to be allowed', () => {
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/a', '/tmp/other/b']), allowlist)).toBe(
      false
    );
  });

  it('allows only kind === "read" and requires at least one location', () => {
    expect(isAllowedProviderRead(info('edit', ['/tmp/allow/file']), allowlist)).toBe(false);
    expect(isAllowedProviderRead(info(undefined, ['/tmp/allow/file']), allowlist)).toBe(false);
    expect(isAllowedProviderRead(info('read', undefined), allowlist)).toBe(false);
    expect(isAllowedProviderRead(info('read', []), allowlist)).toBe(false);
  });

  it('requires the read_file builtin as the tool name (ADR-0016)', () => {
    const locations = [{ path: '/tmp/allow/file' }];
    const named = (toolName: unknown): ToolCallInfo => ({
      title: 'read_file',
      toolName,
      rawInput: {},
      kind: 'read',
      locations,
    });
    expect(isAllowedProviderRead(named('read_file'), allowlist)).toBe(true);
    expect(isAllowedProviderRead(named('some_foreign_tool'), allowlist)).toBe(false);
    expect(isAllowedProviderRead(named('read_file_extra'), allowlist)).toBe(false);
    expect(isAllowedProviderRead(named(undefined), allowlist)).toBe(false);
    expect(isAllowedProviderRead(named(42), allowlist)).toBe(false);
  });

  it('compares normalized paths so `..` segments cannot escape an allowed prefix (ADR-0015)', () => {
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/../secret']), allowlist)).toBe(false);
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/sub/../denied/file']), allowlist)).toBe(
      false
    );
    expect(isAllowedProviderRead(info('read', ['/tmp/other/../allow/./file']), allowlist)).toBe(
      true
    );
  });

  it('normalizes the prefixes too (ADR-0015)', () => {
    const dotted: ProviderReadAllowlist = {
      allowed: ['/tmp/x/../allow'],
      denied: ['/tmp/allow/./denied/'],
    };
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/file']), dotted)).toBe(true);
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/denied/file']), dotted)).toBe(false);
  });

  it('rejects non-absolute locations even when they match a prefix lexically (ADR-0015, fail closed)', () => {
    // config only ever yields absolute prefixes; a relative prefix here proves
    // the absolute-location guard is load-bearing on its own
    const relative: ProviderReadAllowlist = { allowed: ['skills'], denied: [] };
    expect(isAllowedProviderRead(info('read', ['skills/x.md']), relative)).toBe(false);
    expect(isAllowedProviderRead(info('read', ['allow/file']), allowlist)).toBe(false);
  });

  // VERIFICATION (Sourcery 5117155382, answered by evidence, not red-first):
  // Windows-shaped locations are not absolute under node:path.posix, so they
  // never pass the allowlist and cannot lead to an auto-allow; the MSYS
  // path folding is not modelled but stays fail-closed. The forward-slash
  // drive-letter variant is omitted on purpose: the repo secret scan forbids
  // that literal in added lines (scripts/forbidden-patterns.ts, "absolute
  // home path"); the backslash row proves the same posix.isAbsolute rejection.
  it.each([
    ['C:\\Users\\x', 'a drive-letter path with backslashes'],
    ['\\\\server\\share\\x', 'a UNC path'],
  ])('rejects the Windows-shaped location %s (VERIFICATION)', (location) => {
    expect(isAllowedProviderRead(info('read', [location]), allowlist)).toBe(false);
  });

  it('never allows without an allowlist or without tool call info', () => {
    expect(isAllowedProviderRead(info('read', ['/tmp/allow/file']), undefined)).toBe(false);
    expect(isAllowedProviderRead(undefined, allowlist)).toBe(false);
    expect(isAllowedProviderRead(undefined, undefined)).toBe(false);
  });
});

describe('isAllowedProviderRead deny matching (ADR-0017)', () => {
  const FIXTURE_HOME = '/srv/fixture-home';
  const allowlist: ProviderReadAllowlist = {
    allowed: [`${FIXTURE_HOME}/.pi/agent`],
    denied: [`${FIXTURE_HOME}/.pi/agent/models.json`, `${FIXTURE_HOME}/.vibe`],
  };

  const read = (path: string): ToolCallInfo => ({
    title: 'read_file',
    toolName: 'read_file',
    rawInput: {},
    kind: 'read',
    locations: [{ path }],
  });

  it('denies a case variant of a denied file (case-insensitive filesystems)', () => {
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.pi/agent/Models.json`), allowlist)).toBe(
      false
    );
  });

  it('denies a case variant of a denied directory and its children', () => {
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.VIBE/x`), allowlist)).toBe(false);
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.Vibe`), allowlist)).toBe(false);
    // allowed prefix covers the home itself, so only the deny comparison decides
    const wide: ProviderReadAllowlist = {
      allowed: [FIXTURE_HOME],
      denied: [`${FIXTURE_HOME}/.vibe`],
    };
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.VIBE/x`), wide)).toBe(false);
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.vibe-other/x`), wide)).toBe(true);
  });

  it('still allows an unrelated path under the allowed prefix', () => {
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.pi/agent/skills/ok.md`), allowlist)).toBe(
      true
    );
  });

  it('keeps the allowed comparison case-sensitive (fail closed)', () => {
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.PI/agent/skills/ok.md`), allowlist)).toBe(
      false
    );
  });

  it('treats a denied prefix with a trailing slash as the directory itself too', () => {
    const slashed: ProviderReadAllowlist = { allowed: ['/x'], denied: ['/x/vibe/'] };
    expect(isAllowedProviderRead(read('/x/vibe'), slashed)).toBe(false);
    expect(isAllowedProviderRead(read('/x/vibe/f'), slashed)).toBe(false);
    expect(isAllowedProviderRead(read('/x/vibex'), slashed)).toBe(true);
  });

  it('matches an allowed prefix with a trailing slash against its directory and children', () => {
    const slashed: ProviderReadAllowlist = { allowed: ['/x/skills/'], denied: [] };
    expect(isAllowedProviderRead(read('/x/skills'), slashed)).toBe(true);
    expect(isAllowedProviderRead(read('/x/skills/a.md'), slashed)).toBe(true);
    expect(isAllowedProviderRead(read('/x/skills-other/a.md'), slashed)).toBe(false);
  });

  it('treats a lone "/" prefix as the root: allowed covers everything, denied blocks everything', () => {
    const rootAllowed: ProviderReadAllowlist = {
      allowed: ['/'],
      denied: [`${FIXTURE_HOME}/.vibe`],
    };
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/ok.md`), rootAllowed)).toBe(true);
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/.vibe/x`), rootAllowed)).toBe(false);
    const rootDenied: ProviderReadAllowlist = { allowed: [FIXTURE_HOME], denied: ['/'] };
    expect(isAllowedProviderRead(read(`${FIXTURE_HOME}/ok.md`), rootDenied)).toBe(false);
    expect(isAllowedProviderRead(read('/anywhere/else.md'), rootDenied)).toBe(false);
  });

  it('ignores a doubled trailing slash on a denied prefix', () => {
    const doubled: ProviderReadAllowlist = { allowed: ['/x'], denied: ['/x/vibe//'] };
    expect(isAllowedProviderRead(read('/x/vibe'), doubled)).toBe(false);
    expect(isAllowedProviderRead(read('/x/vibe/y'), doubled)).toBe(false);
  });
});

describe('isAllowedProviderRead deny matching under Unicode folding (ADR-0045)', () => {
  const ROOT = '/tmp/fold-fixture';
  // The allowed prefix covers every denied entry, so only the deny comparison decides.
  const allowlist: ProviderReadAllowlist = {
    allowed: [ROOT],
    denied: [
      `${ROOT}/agent/auth.json`,
      `${ROOT}/agent/sessions`,
      `${ROOT}/agent/settings.json`,
      `${ROOT}/stash`,
      `${ROOT}/files`,
      `${ROOT}/caf\u00E9`,
      `${ROOT}/nai\u0308ve`,
      `${ROOT}/\u1FB4`,
      `${ROOT}/desk`,
      `${ROOT}/i\u0307ndex`,
    ],
  };

  const read = (path: string): ToolCallInfo => ({
    title: 'read_file',
    toolName: 'read_file',
    rawInput: {},
    kind: 'read',
    locations: [{ path }],
  });

  // Spellings macOS APFS (case-insensitive) resolves to the denied entry.
  it.each([
    ['long s in a file name', 'agent/auth.j\u017Fon'],
    ['long s in a directory name', 'agent/\u017Fe\u017F\u017Fions/2026.jsonl'],
    ['long s in settings.json', 'agent/\u017Fettings.json'],
    ['sharp s for ss', 'agent/se\u00DFions/x'],
    ['capital sharp s for ss', 'agent/se\u1E9Eions/x'],
    ['st ligature', '\uFB06ash/x'],
    ['fi ligature', '\uFB01les/x'],
    ['decomposed spelling of a composed prefix', 'cafe\u0301/x'],
    ['composed spelling of a decomposed prefix', 'na\u00EFve/x'],
    ['upper-case decomposed spelling', 'CAFE\u0301'],
    // Upper-casing turns U+0345 into a letter, so the marks must be reordered first.
    ['ypogegrammi ordered before the acute accent', '\u1FB3\u0301/x'],
    // The two spellings below were already denied by a plain lower-casing comparison.
    ['Kelvin sign for k', 'des\u212A/x'],
    ['dotted capital I for i with a combining dot', '\u0130ndex/x'],
  ])('denies %s', (_label, variant) => {
    expect(isAllowedProviderRead(read(`${ROOT}/${variant}`), allowlist)).toBe(false);
  });

  it('does not fold the allowed comparison', () => {
    const narrow: ProviderReadAllowlist = {
      allowed: [`${ROOT}/skills`, `${ROOT}/caf\u00E9`],
      denied: [],
    };
    expect(isAllowedProviderRead(read(`${ROOT}/\u017Fkills/a.md`), narrow)).toBe(false);
    expect(isAllowedProviderRead(read(`${ROOT}/cafe\u0301/a.md`), narrow)).toBe(false);
  });

  it('still allows a neighbour of a denied entry', () => {
    expect(isAllowedProviderRead(read(`${ROOT}/agent/auth.j\u017Fon.md`), allowlist)).toBe(true);
    expect(isAllowedProviderRead(read(`${ROOT}/cafe/x`), allowlist)).toBe(true);
  });
});

describe('request_permission read allowlist (ADR-0014)', () => {
  const READ_ROOT = '/tmp/pi-mistral-bridge-read-allowlist';
  const READ_ALLOWLIST: ProviderReadAllowlist = {
    allowed: [READ_ROOT],
    denied: [`${READ_ROOT}/denied`],
  };

  // A provider-mode permission request for a read-kind tool call; every
  // location under the allowed prefix and none under a denied one → allow_once.
  const readScript =
    (
      toolCallId: string,
      kind: acp.ToolKind | undefined,
      locations: acp.ToolCallLocation[] | undefined,
      toolMeta: Record<string, string> = { [TOOL_CALL_META_TOOL_NAME]: 'read_file' }
    ): PromptScript =>
    async (params, agent, fake) => {
      const sessionId = params.sessionId;
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'read_file',
        status: 'in_progress',
        rawInput: rawReadInput(locations?.[0]?.path ?? 'skill.md'),
        // exactOptionalPropertyTypes: pass kind/locations only when defined
        ...(kind !== undefined ? { kind } : {}),
        ...(locations !== undefined ? { locations } : {}),
        _meta: toolMeta,
      });
      await requestPermission(fake, sessionId, toolCallId);
      return { stopReason: 'end_turn' };
    };

  const decisionsOf = (h: Harness) =>
    h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome);

  it('answers allow_once for a read-kind tool call whose locations are all under an allowed prefix', async () => {
    const h = makePool({
      promptScript: readScript('effect-read', 'read', [{ path: `${READ_ROOT}/skill.md` }]),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      // allow_once only — never allow_always / allow_always_permanent (ADR-0014)
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      ]);
      // allowed reads are debug-log-only: no anomaly, no error record
      expect(h.anomalies).toHaveLength(0);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a read-kind tool call from a non-builtin tool even under an allowed prefix (ADR-0016)', async () => {
    const h = makePool({
      promptScript: readScript('effect-foreign', 'read', [{ path: `${READ_ROOT}/skill.md` }], {
        [TOOL_CALL_META_TOOL_NAME]: 'some_foreign_tool',
      }),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
      // constant text (ADR-0013): neither the tool name nor the location
      expect(h.anomalies[0]).not.toContain('some_foreign_tool');
      expect(h.anomalies[0]).not.toContain(READ_ROOT);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a read-kind tool call that reports no tool name (ADR-0016, fail closed)', async () => {
    const h = makePool({
      promptScript: readScript('effect-nameless', 'read', [{ path: `${READ_ROOT}/skill.md` }], {}),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
    } finally {
      await h.pool.dispose();
    }
  });

  it('accumulates kind and locations from tool_call_update into the gate (patch merge)', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      const sessionId = params.sessionId;
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'effect-read-late',
        title: 'read_file',
        status: 'in_progress',
        rawInput: rawReadInput(`${READ_ROOT}/nested/skill.md`),
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'read_file' },
      });
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'effect-read-late',
        kind: 'read',
        locations: [{ path: `${READ_ROOT}/nested/skill.md` }],
      });
      await requestPermission(fake, sessionId, 'effect-read-late');
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script, providerReadAllowlist: READ_ALLOWLIST });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(0);
    } finally {
      await h.pool.dispose();
    }
  });

  it('still rejects a read under a denied prefix even when an allowed prefix also covers it', async () => {
    const h = makePool({
      promptScript: readScript('effect-denied', 'read', [
        { path: `${READ_ROOT}/denied/secret.txt` },
      ]),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
      // constant text (ADR-0013): no path from the reported locations
      expect(h.anomalies[0]).not.toContain(READ_ROOT);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a case variant of a denied path and records the anomaly (ADR-0017)', async () => {
    const h = makePool({
      promptScript: readScript('effect-case-variant', 'read', [{ path: `${READ_ROOT}/Denied/x` }]),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
      // constant text (ADR-0013): neither the reported path segment nor its casing
      expect(h.anomalies[0]).not.toContain('Denied');
      expect(h.anomalies[0]).not.toContain(READ_ROOT);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a read outside the allowed prefixes', async () => {
    const h = makePool({
      promptScript: readScript('effect-outside', 'read', [{ path: '/tmp/elsewhere/file.txt' }]),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a non-read kind even under an allowed prefix', async () => {
    const h = makePool({
      promptScript: readScript('effect-edit', 'edit', [{ path: `${READ_ROOT}/file.ts` }]),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a read without reported locations (unverifiable, conservative)', async () => {
    const h = makePool({
      promptScript: readScript('effect-no-loc', 'read', undefined),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
    } finally {
      await h.pool.dispose();
    }
  });

  it('rejects a read with mixed allowed and outside locations', async () => {
    const h = makePool({
      promptScript: readScript('effect-mixed', 'read', [
        { path: `${READ_ROOT}/a.md` },
        { path: '/tmp/elsewhere/b.md' },
      ]),
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
    } finally {
      await h.pool.dispose();
    }
  });

  describe('normalized matching (ADR-0015)', () => {
    // mirrors the shipped shape: an allowed subdirectory next to a denied file
    const SKILLS_ALLOWLIST: ProviderReadAllowlist = {
      allowed: [`${READ_ROOT}/skills`],
      denied: [`${READ_ROOT}/auth.json`],
    };

    const decide = async (location: string) => {
      const h = makePool({
        promptScript: readScript('effect-normalized', 'read', [{ path: location }]),
        providerReadAllowlist: SKILLS_ALLOWLIST,
      });
      try {
        const proc = await h.pool.get('devstral-small');
        const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
        const { result } = await collect(session.prompt('go'));
        expect(result.stopReason).toBe('end_turn');
        return { decisions: decisionsOf(h), anomalies: [...h.anomalies] };
      } finally {
        await h.pool.dispose();
      }
    };

    it('rejects a `..` traversal from an allowed prefix into a denied file and records the anomaly', async () => {
      const { decisions, anomalies } = await decide(`${READ_ROOT}/skills/../auth.json`);
      expect(decisions).toEqual([{ outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE }]);
      expect(anomalies).toHaveLength(1);
      expect(anomalies[0]).not.toContain(READ_ROOT);
    });

    it('answers allow_once when the normalized location stays under the allowed prefix', async () => {
      const { decisions, anomalies } = await decide(`${READ_ROOT}/other/../skills/./x.md`);
      expect(decisions).toEqual([{ outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE }]);
      expect(anomalies).toHaveLength(0);
    });

    it('rejects a non-absolute location and records the anomaly', async () => {
      const { decisions, anomalies } = await decide('skills/x.md');
      expect(decisions).toEqual([{ outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE }]);
      expect(anomalies).toHaveLength(1);
    });
  });

  it('rejects reads when no allowlist is configured (ADR-0006 gate unchanged)', async () => {
    const h = makePool({
      promptScript: readScript('effect-no-allowlist', 'read', [{ path: `${READ_ROOT}/skill.md` }]),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(decisionsOf(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
      expect(h.anomalies).toHaveLength(1);
    } finally {
      await h.pool.dispose();
    }
  });
});

// vibe-acp 3.2.10 carries title, kind, locations and input on every permission
// request (docs/research/2027-01-01-vibe-3-2-10-permission-surface.md), so a
// subagent read_file call - which has no preceding tool_call update - is
// decided by the ADR-0014 allowlist on the request alone.
describe('request_permission subagent read_file with request-carried locations (ADR-0014)', () => {
  const READ_ROOT = '/tmp/pi-mistral-bridge-subagent-read';
  const READ_ALLOWLIST: ProviderReadAllowlist = {
    allowed: [`${READ_ROOT}/allowed`],
    denied: [`${READ_ROOT}/allowed/denied`],
  };
  const inside = `${READ_ROOT}/allowed/skill.md`;
  const denied = `${READ_ROOT}/allowed/denied/auth.json`;
  const outside = `${READ_ROOT}/elsewhere/notes.md`;

  it.each([
    ['all locations under an allowed prefix', 'read_file', [inside, `${inside}.bak`], true],
    ['a location under a denied prefix', 'read_file', [denied], false],
    ['a location outside the allowlist', 'read_file', [outside], false],
    ['mixed allowed and outside locations', 'read_file', [inside, outside], false],
    ['a relative location', 'read_file', ['allowed/skill.md'], false],
    ['no locations', 'read_file', undefined, false],
    ['a foreign tool name', 'some_foreign_tool', [inside], false],
    ['no tool name', undefined, [inside], false],
  ] as const)('decides a request-only read with %s', async (_label, toolName, paths, allowed) => {
    const h = makePool({
      promptScript: async (params, _agent, fake) => {
        await requestPermission(fake, params.sessionId, 'effect-sub-read', {
          title: 'Read skill.md',
          kind: 'read',
          rawInput: rawReadInput('skill.md'),
          ...(paths !== undefined
            ? {
                locations: paths.map((path) => ({ path, line: 1, _meta: { type: 'file' } })),
              }
            : {}),
          meta: {
            ...(toolName !== undefined ? { [TOOL_CALL_META_TOOL_NAME]: toolName } : {}),
            effect_kind: 'read',
          },
        });
        return { stopReason: 'end_turn' };
      },
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      expect(h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome)).toEqual([
        {
          outcome: 'selected',
          optionId: allowed ? PERMISSION_OPTION_ALLOW_ONCE : PERMISSION_OPTION_REJECT_ONCE,
        },
      ]);
      expect(h.anomalies).toHaveLength(allowed ? 0 : 1);
    } finally {
      await h.pool.dispose();
    }
  });
});

// ADR-0044: automatic answers match exact optionIds, never the option kind.
// The one exception is an ADR-0014 allowlisted read, which may take
// vibe-acp 3.2.10's outside-workspace grant when plain allow_once is absent.
describe('request_permission exact option ids (ADR-0044)', () => {
  const READ_ROOT = '/tmp/pi-mistral-bridge-exact-ids';
  const READ_ALLOWLIST: ProviderReadAllowlist = {
    allowed: [`${READ_ROOT}/allowed`],
    denied: [`${READ_ROOT}/allowed/denied`],
  };

  // vibe-acp 3.2.10 offers this pair for a path outside the workspace
  const allowOnceOutside: acp.PermissionOption = {
    optionId: 'allow_once_outside_workspace',
    name: 'Allow once (outside the workspace)',
    kind: 'allow_once',
  };
  const allowOnce: acp.PermissionOption = {
    optionId: PERMISSION_OPTION_ALLOW_ONCE,
    name: 'Allow once',
    kind: 'allow_once',
  };
  const rejectOnce: acp.PermissionOption = {
    optionId: PERMISSION_OPTION_REJECT_ONCE,
    name: 'Deny',
    kind: 'reject_once',
  };
  const outsidePair = [allowOnceOutside, rejectOnce];
  const kindOnlyPair: acp.PermissionOption[] = [
    { optionId: 'custom-allow', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'custom-reject', name: 'Deny', kind: 'reject_once' },
  ];

  const bridgeTool = {
    toolName: 'mcp_pi.pi__echo',
    kind: 'other' as const,
    path: undefined,
    rawInput: undefined,
  };
  const builtinTool = {
    toolName: 'file_system.bash',
    kind: 'execute' as const,
    path: undefined,
    rawInput: undefined,
  };
  const readOf = (path: string) => ({
    toolName: 'read_file',
    kind: 'read' as const,
    path,
    rawInput: rawReadInput(path),
  });
  const selected = (optionId: string) => ({ outcome: 'selected', optionId });
  const cancelled = { outcome: 'cancelled' };

  it.each([
    ['a bridge tool offered only the outside pair', bridgeTool, outsidePair, cancelled],
    ['a bridge tool offered only same-kind custom ids', bridgeTool, kindOnlyPair, cancelled],
    ['a builtin offered only same-kind custom ids', builtinTool, kindOnlyPair, cancelled],
    [
      'an allowlisted read offered only same-kind custom ids',
      readOf(`${READ_ROOT}/allowed/skill.md`),
      kindOnlyPair,
      cancelled,
    ],
    [
      'an allowlisted read offered the outside pair',
      readOf(`${READ_ROOT}/allowed/skill.md`),
      outsidePair,
      selected('allow_once_outside_workspace'),
    ],
    [
      'an allowlisted read offered both allow ids',
      readOf(`${READ_ROOT}/allowed/skill.md`),
      [allowOnceOutside, allowOnce, rejectOnce],
      selected(PERMISSION_OPTION_ALLOW_ONCE),
    ],
    [
      'a denied read offered the outside pair',
      readOf(`${READ_ROOT}/allowed/denied/auth.json`),
      outsidePair,
      selected(PERMISSION_OPTION_REJECT_ONCE),
    ],
    [
      'a read outside the allowlist offered the outside pair',
      readOf(`${READ_ROOT}/elsewhere/notes.md`),
      outsidePair,
      selected(PERMISSION_OPTION_REJECT_ONCE),
    ],
    [
      'a bridge tool offered both allow ids',
      bridgeTool,
      [allowOnceOutside, allowOnce, rejectOnce],
      selected(PERMISSION_OPTION_ALLOW_ONCE),
    ],
  ])('answers %s', async (_label, call, options, outcome) => {
    const h = makePool({
      promptScript: async (params, _agent, fake) => {
        await requestPermission(
          fake,
          params.sessionId,
          'effect-exact',
          {
            title: 'tool',
            kind: call.kind,
            ...(call.path !== undefined ? { locations: [{ path: call.path }] } : {}),
            ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}),
            meta: { [TOOL_CALL_META_TOOL_NAME]: call.toolName },
          },
          options
        );
        return { stopReason: 'end_turn' };
      },
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      expect(h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome)).toEqual([
        outcome,
      ]);
    } finally {
      await h.pool.dispose();
    }
  });

  // Vibe builds the recorded location and - on local sessions - the request
  // locations from the same raw model argument, without expanding `~`; both
  // location checks must pass, and the raw argument itself is checked in the
  // next describe block. Here the raw argument is the absolute recorded path,
  // so the raw-argument check passes and the location checks decide.
  it.each([
    [
      'a `~`-spelled recorded path and a request location outside the allowlist',
      `${READ_ROOT}/allowed/~/secret`,
      `${READ_ROOT}/elsewhere/secret`,
      outsidePair,
      selected(PERMISSION_OPTION_REJECT_ONCE),
    ],
    [
      'an allowed recorded path and a denied request location (the `~/..` shape)',
      `${READ_ROOT}/allowed/x/y`,
      `${READ_ROOT}/allowed/denied/x/y`,
      outsidePair,
      selected(PERMISSION_OPTION_REJECT_ONCE),
    ],
    [
      'an allowed recorded path, no request locations and only the outside option',
      `${READ_ROOT}/allowed/skill.md`,
      undefined,
      outsidePair,
      cancelled,
    ],
    [
      'an allowed recorded path and an outside request location offered plain allow_once',
      `${READ_ROOT}/allowed/skill.md`,
      `${READ_ROOT}/elsewhere/notes.md`,
      [allowOnce, rejectOnce],
      selected(PERMISSION_OPTION_REJECT_ONCE),
    ],
    [
      'a denied recorded path and an allowed request location',
      `${READ_ROOT}/allowed/denied/auth.json`,
      `${READ_ROOT}/allowed/skill.md`,
      outsidePair,
      selected(PERMISSION_OPTION_REJECT_ONCE),
    ],
    [
      'an allowed recorded path and an allowed request location',
      `${READ_ROOT}/allowed/skill.md`,
      `${READ_ROOT}/allowed/skill.md`,
      outsidePair,
      selected('allow_once_outside_workspace'),
    ],
    [
      'an allowed recorded path and no request locations offered plain allow_once',
      `${READ_ROOT}/allowed/skill.md`,
      undefined,
      [allowOnce, rejectOnce],
      selected(PERMISSION_OPTION_ALLOW_ONCE),
    ],
  ])('answers a tracked read with %s', async (_label, recorded, requested, options, outcome) => {
    const h = makePool({
      promptScript: async (params, agent, fake) => {
        const rawInput = rawReadInput(recorded);
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'effect-tracked',
          title: 'read_file',
          status: 'in_progress',
          kind: 'read',
          rawInput,
          locations: [{ path: recorded }],
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'read_file' },
        });
        await requestPermission(
          fake,
          params.sessionId,
          'effect-tracked',
          {
            rawInput,
            ...(requested !== undefined ? { locations: [{ path: requested }] } : {}),
          },
          options
        );
        return { stopReason: 'end_turn' };
      },
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      expect(h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome)).toEqual([
        outcome,
      ]);
      // a rejected call leaves the rejection anomaly; an allowed call whose
      // wanted exact option is missing leaves the new cancelled anomaly
      // (ADR-0047); a selected allowed call leaves none
      const rejected = 'optionId' in outcome && outcome.optionId === PERMISSION_OPTION_REJECT_ONCE;
      const missingOption = !('optionId' in outcome);
      expect(h.anomalies).toHaveLength(rejected || missingOption ? 1 : 0);
    } finally {
      await h.pool.dispose();
    }
  });

  // ADR-0047: an otherwise allowed request whose
  // options omit the wanted exact optionId keeps the `cancelled` outcome but
  // is no longer silent - exactly one sanitised error permission-anomaly is
  // emitted (Sourcery PR #152 finding 3). A rejected request keeps its single
  // rejection anomaly and is never logged twice.
  describe('missing exact option anomaly', () => {
    const MISSING_OPTION_MESSAGE =
      'cancelled session/request_permission because the wanted exact optionId was not offered — ADR-0047 anomaly';

    const runRequest = async (
      call: { toolName: string; kind: acp.ToolKind; path?: string | undefined; rawInput?: unknown },
      options: acp.PermissionOption[]
    ) => {
      const h = makePool({
        promptScript: async (params, _agent, fake) => {
          await requestPermission(
            fake,
            params.sessionId,
            'effect-missing-option',
            {
              title: 'tool',
              kind: call.kind,
              ...(call.path !== undefined ? { locations: [{ path: call.path }] } : {}),
              ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}),
              meta: { [TOOL_CALL_META_TOOL_NAME]: call.toolName },
            },
            options
          );
          return { stopReason: 'end_turn' };
        },
        providerReadAllowlist: READ_ALLOWLIST,
      });
      try {
        const proc = await h.pool.get('devstral-small');
        const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
        await collect(session.prompt('go'));
        return {
          decisions: h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome),
          anomalies: h.anomalies,
          anomalyEvents: h.anomalyEvents,
        };
      } finally {
        await h.pool.dispose();
      }
    };

    it('emits exactly one error anomaly when an allowed bridge tool is offered no allow_once', async () => {
      const { decisions, anomalies, anomalyEvents } = await runRequest(bridgeTool, outsidePair);
      expect(decisions).toEqual([cancelled]);
      expect(anomalyEvents.map((e) => [e.severity, e.category])).toEqual([
        ['error', 'permission-anomaly'],
      ]);
      expect(anomalies).toEqual([MISSING_OPTION_MESSAGE]);
      // constant text (ADR-0013): no request ids, tool names, option ids or paths
      expect(anomalies[0]).not.toMatch(/effect-missing-option|pi__|allow_once|skill\.md/);
    });

    it('emits exactly one error anomaly when an allowlisted read is offered no exact allow option', async () => {
      const { decisions, anomalies, anomalyEvents } = await runRequest(
        readOf(`${READ_ROOT}/allowed/skill.md`),
        kindOnlyPair
      );
      expect(decisions).toEqual([cancelled]);
      expect(anomalyEvents.map((e) => [e.severity, e.category])).toEqual([
        ['error', 'permission-anomaly'],
      ]);
      expect(anomalies).toEqual([MISSING_OPTION_MESSAGE]);
    });

    it('keeps exactly one rejection anomaly when a rejected request is offered no reject_once (VERIFICATION)', async () => {
      const { decisions, anomalies } = await runRequest(builtinTool, [allowOnce]);
      expect(decisions).toEqual([cancelled]);
      expect(anomalies).toEqual([
        'rejected session/request_permission for a non-Pi tool call — ADR-0006 anomaly',
      ]);
    });

    it('selects a normally offered exact option with no anomaly (VERIFICATION)', async () => {
      const { decisions, anomalies } = await runRequest(bridgeTool, [allowOnce, rejectOnce]);
      expect(decisions).toEqual([selected(PERMISSION_OPTION_ALLOW_ONCE)]);
      expect(anomalies).toHaveLength(0);
    });
  });
});

// ADR-0044 (amended 2027-01-01): the raw read argument is checked on every
// non-bridge read auto-allow. Vibe builds the recorded location and - on local
// sessions - the request locations from the RAW model argument (Path(raw)
// .resolve(): `~` unexpanded, whitespace kept, relative joined to the cwd),
// while its permission resolver strips Python whitespace and home-expands
// before opening the file. With the session cwd under an allowed prefix every
// location check passes while Vibe opens a different file; only the rawInput
// check catches it. Source evidence:
// docs/research/2027-01-01-vibe-3-2-10-permission-surface.md.
describe('request_permission raw read argument check (ADR-0044)', () => {
  // the session cwd itself is allowlisted, so the recorded location of a
  // `~`- or whitespace-spelled raw path lands under the allowlist
  const READ_ALLOWLIST: ProviderReadAllowlist = {
    allowed: [CWD],
    denied: [`${CWD}/denied`],
  };
  const allowOnce: acp.PermissionOption = {
    optionId: PERMISSION_OPTION_ALLOW_ONCE,
    name: 'Allow once',
    kind: 'allow_once',
  };
  const rejectOnce: acp.PermissionOption = {
    optionId: PERMISSION_OPTION_REJECT_ONCE,
    name: 'Deny',
    kind: 'reject_once',
  };
  const allowOnceOutside: acp.PermissionOption = {
    optionId: 'allow_once_outside_workspace',
    name: 'Allow once (outside the workspace)',
    kind: 'allow_once',
  };

  const decide = async (opts: {
    recordedRawInput?: unknown;
    recordedLocation?: string;
    requestRawInput?: unknown;
    requestLocations?: string[];
    options?: acp.PermissionOption[];
  }) => {
    const h = makePool({
      promptScript: async (params, agent, fake) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'effect-raw-read',
          title: 'read_file',
          status: 'in_progress',
          kind: 'read',
          ...(opts.recordedRawInput !== undefined ? { rawInput: opts.recordedRawInput } : {}),
          ...(opts.recordedLocation !== undefined
            ? { locations: [{ path: opts.recordedLocation }] }
            : {}),
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'read_file' },
        });
        await requestPermission(
          fake,
          params.sessionId,
          'effect-raw-read',
          {
            meta: { [TOOL_CALL_META_TOOL_NAME]: 'read_file' },
            ...(opts.requestRawInput !== undefined ? { rawInput: opts.requestRawInput } : {}),
            ...(opts.requestLocations !== undefined
              ? { locations: opts.requestLocations.map((path) => ({ path })) }
              : {}),
          },
          opts.options ?? [allowOnce, rejectOnce]
        );
        return { stopReason: 'end_turn' };
      },
      providerReadAllowlist: READ_ALLOWLIST,
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      return {
        decisions: h.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome),
        anomalies: [...h.anomalies],
      };
    } finally {
      await h.pool.dispose();
    }
  };

  const rejected = { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE };
  const allowed = { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE };

  // vibe-acp 3.2.3 shape: no request locations. The recorded location is
  // Path(raw).resolve() - `~` unexpanded, whitespace kept, joined to the cwd.
  it.each([
    ['~/x', `${CWD}/~/x`],
    ['./~/x', `${CWD}/~/x`],
    ['.//~/x', `${CWD}/~/x`],
    ['././~/x', `${CWD}/~/x`],
    ['~/../x', `${CWD}/x`], // resolve() normalizes the `~` segment away
    ['~user/x', `${CWD}/~user/x`],
    [' ~/x', `${CWD}/ ~/x`], // leading space: stripped before Vibe opens it
    ['\u001c~/x', `${CWD}/\u001c~/x`], // Python-only whitespace (JS trim() misses it)
    ['\u0085~/x', `${CWD}/\u0085~/x`],
    [`${CWD}/denied `, `${CWD}/denied `], // trailing space hides the denied prefix
  ])('rejects the raw read argument %j without request locations', async (raw, location) => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: rawReadInput(raw),
      recordedLocation: location,
    });
    expect(decisions).toEqual([rejected]);
    expect(anomalies).toHaveLength(1);
    // constant anomaly text (ADR-0013): no path, no ids
    expect(anomalies[0]).not.toContain(CWD);
    expect(anomalies[0]).not.toContain('~');
  });

  // vibe-acp 3.2.10 shape: the request carries locations too, but on local
  // sessions they are built from the same raw argument, so they do not close
  // the gap (the local runtime never populates resolved_path).
  it.each([
    ['~/x', `${CWD}/~/x`],
    [' ~/x', `${CWD}/ ~/x`],
  ])(
    'rejects the raw read argument %j even with request-carried locations',
    async (raw, location) => {
      const { decisions, anomalies } = await decide({
        recordedRawInput: rawReadInput(raw),
        recordedLocation: location,
        requestRawInput: rawReadInput(raw),
        requestLocations: [location],
      });
      expect(decisions).toEqual([rejected]);
      expect(anomalies).toHaveLength(1);
    }
  );

  // fail closed when no rawInput that carries the call shows a filePath string
  it.each<[string, unknown, unknown]>([
    ['no rawInput at all', undefined, undefined],
    ['a rawInput without a filePath key', { path: 'x' }, { path: 'x' }],
    ['a rawInput with a non-string filePath', { filePath: 42 }, { filePath: 42 }],
    ['an empty filePath', { filePath: '' }, { filePath: '' }],
  ])('rejects a read with %s', async (_label, recordedRawInput, requestRawInput) => {
    const { decisions, anomalies } = await decide({
      recordedRawInput,
      recordedLocation: `${CWD}/x`,
      requestRawInput,
    });
    expect(decisions).toEqual([rejected]);
    expect(anomalies).toHaveLength(1);
  });

  // every rawInput that carries the call must pass: the recorded tool_call
  // and the request itself
  it('rejects when only the request rawInput is unstable', async () => {
    const { decisions } = await decide({
      recordedRawInput: rawReadInput(`${CWD}/x`),
      recordedLocation: `${CWD}/x`,
      requestRawInput: rawReadInput('~/x'),
    });
    expect(decisions).toEqual([rejected]);
  });

  it('rejects when only the recorded rawInput is unstable', async () => {
    const { decisions } = await decide({
      recordedRawInput: rawReadInput('~/x'),
      recordedLocation: `${CWD}/~/x`,
      requestRawInput: rawReadInput(`${CWD}/x`),
    });
    expect(decisions).toEqual([rejected]);
  });

  // ADR-0044 carrier equality (amended 2027-01-01): when BOTH the recorded
  // tool_call rawInput and the request rawInput are present and both carry a
  // filePath string, the two strings must be exactly identical. Every
  // reported location derives from one of the two raw arguments, so the
  // location allowlist cannot catch a divergent pair - only comparing the raw
  // arguments does. Red-first regression tests: every row below was ALLOWED
  // (no anomaly) before the carrier-equality check landed.
  it.each<[string, string, string, string[] | undefined, acp.PermissionOption[]]>([
    [
      'divergent stable carriers without request locations',
      `${CWD}/x`,
      `${CWD}/y`,
      undefined,
      [allowOnce, rejectOnce],
    ],
    [
      'divergent stable carriers with allowlisted request locations',
      `${CWD}/x`,
      `${CWD}/y`,
      [`${CWD}/y`],
      [allowOnce, rejectOnce],
    ],
    [
      'divergent stable carriers offered only the outside pair',
      `${CWD}/x`,
      `${CWD}/y`,
      [`${CWD}/y`],
      [allowOnceOutside, rejectOnce],
    ],
  ])('rejects %s', async (_label, recordedPath, requestPath, requestLocations, options) => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: rawReadInput(recordedPath),
      recordedLocation: recordedPath,
      requestRawInput: rawReadInput(requestPath),
      ...(requestLocations !== undefined ? { requestLocations } : {}),
      options,
    });
    expect(decisions).toEqual([rejected]);
    expect(anomalies).toHaveLength(1);
    // constant anomaly text (ADR-0013): no path, no ids
    expect(anomalies[0]).not.toContain(CWD);
  });

  // VERIFICATION (pins already-correct behavior, not red-first): identical
  // filePath carriers keep the previous allow behavior - the equality check
  // must not reject a matching pair.
  it('allows identical filePath carriers (VERIFICATION)', async () => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: rawReadInput(`${CWD}/x`),
      recordedLocation: `${CWD}/x`,
      requestRawInput: rawReadInput(`${CWD}/x`),
    });
    expect(decisions).toEqual([allowed]);
    expect(anomalies).toHaveLength(0);
  });

  // Sourcery 5117155379 (High, PR #152 review): the single-carrier gap. When
  // the request carries no locations, the requested.length === 0 skip left
  // the request rawInput filePath unchecked, so a stable filePath outside
  // the allowlist was auto-allowed on the recorded location alone. Hardened
  // rules (controller decision 2027-01-01): an ABSOLUTE present filePath must
  // pass isAllowedProviderRead as a location, with or without request
  // locations; a RELATIVE present filePath is resolved with
  // posix.resolve(session cwd, filePath) and checked the same way when the
  // request carries no locations (fail closed without a session cwd); with
  // request locations present it keeps the location-based coverage and is
  // not matched against those locations (residual of the location-trust
  // model). Red-first: the (a), (c) and (d) tests below were observed RED
  // against the unfixed implementation (allow_once, no anomaly); (b) and (e)
  // pin allows that must keep working.
  const OUTSIDE_FILEPATH = '/pi-mistral-bridge-outside/x';

  // (a) both carriers present with the same stable filePath OUTSIDE the
  // allowlist, recorded location allowlisted, request locations absent,
  // empty or allowlisted -> reject_once + anomaly.
  it.each<[string, string[] | undefined]>([
    ['absent', undefined],
    ['empty', []],
    ['inside the allowlist', [`${CWD}/x`]],
  ])(
    'rejects an outside rawInput filePath with request locations %s (Sourcery 5117155379)',
    async (_label, requestLocations) => {
      const { decisions, anomalies } = await decide({
        recordedRawInput: rawReadInput(OUTSIDE_FILEPATH),
        recordedLocation: `${CWD}/x`,
        requestRawInput: rawReadInput(OUTSIDE_FILEPATH),
        ...(requestLocations !== undefined ? { requestLocations } : {}),
      });
      expect(decisions).toEqual([rejected]);
      expect(anomalies).toHaveLength(1);
      // constant anomaly text (ADR-0013): no path, no ids
      expect(anomalies[0]).not.toContain(CWD);
      expect(anomalies[0]).not.toContain(OUTSIDE_FILEPATH);
    }
  );

  // (b) same shape, but the filePath is inside the allowlist and equals the
  // recorded location -> allow_once. VERIFICATION: green before and after
  // the hardening, not red-first.
  it.each<[string, string[] | undefined]>([
    ['absent', undefined],
    ['empty', []],
  ])(
    'allows an allowlisted rawInput filePath with request locations %s (VERIFICATION)',
    async (_label, requestLocations) => {
      const { decisions, anomalies } = await decide({
        recordedRawInput: rawReadInput(`${CWD}/x`),
        recordedLocation: `${CWD}/x`,
        requestRawInput: rawReadInput(`${CWD}/x`),
        ...(requestLocations !== undefined ? { requestLocations } : {}),
      });
      expect(decisions).toEqual([allowed]);
      expect(anomalies).toHaveLength(0);
    }
  );

  // (c) no recorded rawInput: the single present carrier (the request)
  // decides, and its stable filePath outside the allowlist must fail closed
  // even though the recorded location is allowlisted and the request carries
  // no locations.
  it('rejects an outside request filePath when no recorded rawInput exists (Sourcery 5117155379)', async () => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: undefined,
      recordedLocation: `${CWD}/x`,
      requestRawInput: rawReadInput(OUTSIDE_FILEPATH),
    });
    expect(decisions).toEqual([rejected]);
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]).not.toContain(CWD);
    expect(anomalies[0]).not.toContain(OUTSIDE_FILEPATH);
  });

  // (d) driving test for the relative-filePath rule (controller decision
  // 2027-01-01 after the STEP 2 conflict report): the request carries no
  // locations, no recorded rawInput exists, and the relative request
  // filePath escapes the allowlist via `..` -> reject_once. Red-first:
  // observed RED against the unfixed implementation (allow_once).
  it('rejects a relative request filePath that escapes the allowlist when the request carries no locations (Sourcery 5117155379)', async () => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: undefined,
      recordedLocation: `${CWD}/x`,
      requestRawInput: rawReadInput('../outside'),
    });
    expect(decisions).toEqual([rejected]);
    expect(anomalies).toHaveLength(1);
    // constant anomaly text (ADR-0013): no path, no ids
    expect(anomalies[0]).not.toContain(CWD);
  });

  // (e) VERIFICATION: a relative request filePath that resolves INSIDE the
  // allowlist keeps being allowed (green before and after, not red-first).
  it('allows a relative request filePath that resolves inside the allowlist (VERIFICATION)', async () => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: undefined,
      recordedLocation: `${CWD}/x`,
      requestRawInput: rawReadInput('./x'),
    });
    expect(decisions).toEqual([allowed]);
    expect(anomalies).toHaveLength(0);
  });

  // VERIFICATION tests (predictive-checks): ADR-0044 checks every PRESENT
  // rawInput carrier and fails closed when ANY present carrier lacks a
  // stable filePath. When exactly one carrier is undefined, the other alone
  // decides. Predicted: both pass immediately on the current implementation.
  it('allows when only the request rawInput is present and stable', async () => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: undefined,
      recordedLocation: `${CWD}/x`,
      requestRawInput: rawReadInput(`${CWD}/x`),
    });
    expect(decisions).toEqual([allowed]);
    expect(anomalies).toHaveLength(0);
  });

  it('allows when only the recorded rawInput is present and stable', async () => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: rawReadInput(`${CWD}/x`),
      recordedLocation: `${CWD}/x`,
      requestRawInput: undefined,
    });
    expect(decisions).toEqual([allowed]);
    expect(anomalies).toHaveLength(0);
  });

  // paths Python opens exactly as spelled keep being allowed
  it.each([
    ['an absolute path', `${CWD}/x`, `${CWD}/x`],
    ['a plain relative path', 'x', `${CWD}/x`],
    ['an absolute path with a `~` segment', `${CWD}/~/x`, `${CWD}/~/x`],
    ['a relative path with `..` before `~`', 'a/../~/x', `${CWD}/~/x`],
    ['a path with interior spaces', `${CWD}/my notes/x.md`, `${CWD}/my notes/x.md`],
    ['a path with non-ASCII characters', `${CWD}/über/x.md`, `${CWD}/über/x.md`],
    // Python str.strip() keeps U+FEFF (JS trim() removes it): Vibe opens the
    // literal file, so the read stays allowed
    ['a path starting with U+FEFF', '\uFEFF~/x', `${CWD}/\uFEFF~/x`],
  ])('still allows %s', async (_label, raw, location) => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: rawReadInput(raw),
      recordedLocation: location,
    });
    expect(decisions).toEqual([allowed]);
    expect(anomalies).toHaveLength(0);
  });

  it('keeps the request-location behaviour for a stable read (82b84c0)', async () => {
    const { decisions, anomalies } = await decide({
      recordedRawInput: rawReadInput(`${CWD}/x`),
      recordedLocation: `${CWD}/x`,
      requestRawInput: rawReadInput(`${CWD}/x`),
      requestLocations: [`${CWD}/x`],
      options: [allowOnceOutside, rejectOnce],
    });
    expect(decisions).toEqual([{ outcome: 'selected', optionId: 'allow_once_outside_workspace' }]);
    expect(anomalies).toHaveLength(0);
  });
});

describe('isStableProviderReadPath / isStableProviderReadRawInput (ADR-0044)', () => {
  // matrix verified against CPython 3.12 pathlib.PurePath.expanduser() and
  // str.strip(); every row means the same on POSIX and Windows hosts
  it.each<[string, boolean]>([
    ['~/x', false],
    ['./~/x', false],
    ['.//~/x', false],
    ['././~/x', false],
    ['~/../x', false],
    ['~user/x', false],
    ['~', false],
    [' ~/x', false],
    ['x ', false],
    ['\u001c~/x', false],
    ['\u001f~/x', false],
    ['\u0085~/x', false],
    ['\u00a0~/x', false],
    ['\u3000~/x', false],
    ['/~/x', true],
    ['//~/x', true],
    ['a/../~/x', true],
    ['../~/x', true],
    ['a/~/x', true],
    ['x', true],
    ['a b/x', true],
    ['\uFEFF~/x', true], // Python str.strip() keeps U+FEFF; JS trim() would not
    ['', false],
  ])('isStableProviderReadPath(%j) === %s', (rawPath, expected) => {
    expect(isStableProviderReadPath(rawPath)).toBe(expected);
  });

  it('isStableProviderReadRawInput fails closed on every shape without a filePath string', () => {
    expect(isStableProviderReadRawInput(undefined)).toBe(false);
    expect(isStableProviderReadRawInput(null)).toBe(false);
    expect(isStableProviderReadRawInput('~/x')).toBe(false);
    expect(isStableProviderReadRawInput(42)).toBe(false);
    expect(isStableProviderReadRawInput({})).toBe(false);
    expect(isStableProviderReadRawInput({ path: 'x' })).toBe(false);
    expect(isStableProviderReadRawInput({ filePath: 42 })).toBe(false);
    expect(isStableProviderReadRawInput({ filePath: '' })).toBe(false);
    expect(isStableProviderReadRawInput({ filePath: '~/x' })).toBe(false);
    expect(isStableProviderReadRawInput({ filePath: '/tmp/x', offset: null, limit: 2000 })).toBe(
      true
    );
  });

  // MSYS drive-form rejection (Sourcery 5117155382, Fix A; Proposed ADR-0046):
  // on win32 Vibe folds /c/tmp/x to C:/tmp/x before opening (vibe/utils/paths.py
  // _MSYS_DRIVE), so the raw string the bridge checks is not the string Vibe
  // opens. The platform is injected so POSIX CI can exercise the win32 branch;
  // on POSIX the same strings are ordinary absolute paths and stay accepted.
  it.each<[string, boolean]>([
    ['/c/tmp/x', false],
    ['/C/tmp/x', false],
    ['/c', false],
    ['/c/', false],
    ['/c\\tmp', false],
    ['/c/a/b', false],
    ['/z', false],
    ['/Z/', false],
    ['/tmp/x', true],
    ['/cd', true],
    ['/foo/c/tmp/x', true],
    ['/1/tmp/x', true],
  ])('isStableProviderReadPath(%j, win32) === %s', (rawPath, expected) => {
    expect(isStableProviderReadPath(rawPath, 'win32')).toBe(expected);
  });

  it.each<[string, boolean]>([
    ['/c/tmp/x', true],
    ['/C/tmp/x', true],
    ['/c', true],
    ['/c\\tmp', true],
  ])('isStableProviderReadPath(%j, linux) === %s (POSIX unchanged)', (rawPath, expected) => {
    expect(isStableProviderReadPath(rawPath, 'linux')).toBe(expected);
  });
});

describe('cancel + abort watchdog', () => {
  it('kills the child after abortWatchdogMs when the prompt hangs, marks the session dirty, respawns on next use', async () => {
    const h = makePool({
      abortWatchdogMs: 50,
      promptScript: () => new Promise(() => {}), // never resolves (pending-approval hang)
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const prompt = session.prompt('go');
      await vi.waitFor(() => {
        expect(h.agents[0].recorded.some((r) => r.method === 'session/prompt')).toBe(true);
      });
      await session.cancel();
      // session/cancel was sent
      expect(h.agents[0].recorded.some((r) => r.method === 'session/cancel')).toBe(true);
      // watchdog killed the child and marked the session dirty (ADR-0003)
      expect(h.children[0].killedWith.length).toBeGreaterThan(0);
      expect(session.dirty).toBe(true);
      await expect(prompt.result()).rejects.toMatchObject({ kind: 'aborted' });
      // the dead entry is dropped: next get() respawns
      await tick();
      await h.pool.get('devstral-small');
      expect(h.spawns).toHaveLength(2);
    } finally {
      await h.pool.dispose();
    }
  });

  it('resolves with stopReason cancelled when the agent answers the cancel promptly', async () => {
    let cancelSeen!: () => void;
    const cancelPromise = new Promise<void>((r) => (cancelSeen = r));
    const h = makePool({
      abortWatchdogMs: 5_000,
      onCancel: () => cancelSeen(),
      promptScript: async () => {
        await cancelPromise;
        return { stopReason: 'cancelled' };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const prompt = session.prompt('go');
      await vi.waitFor(() => {
        expect(h.agents[0].recorded.some((r) => r.method === 'session/prompt')).toBe(true);
      });
      await session.cancel();
      const { result } = await collect(prompt);
      expect(result.stopReason).toBe('cancelled');
      expect(h.children[0].killedWith).toHaveLength(0);
      expect(session.dirty).toBe(false);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('child spawn failure and pool lifecycle hardening (AGENTS.md §15)', () => {
  it('a spawn error rejects the start (no uncaught EventEmitter error) and kills the child', async () => {
    const child = new FakeVibeChild();
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-spawn-'));
    const pool = new VibeProcessPool({
      vibeAcpPath: 'vibe-acp',
      processIdleTimeoutMs: 600_000,
      abortWatchdogMs: 1_000,
      debug: false,
      logDir,
      spawnChild: () => {
        // Node delivers a failed spawn as an async 'error' event on the child.
        queueMicrotask(() => {
          child.emit(
            'error',
            Object.assign(new Error('spawn vibe-acp ENOENT'), { code: 'ENOENT' })
          );
        });
        return child;
      },
    });
    try {
      await expect(pool.get('devstral-small')).rejects.toThrow(/ENOENT/);
      expect(child.killedWith.length).toBeGreaterThan(0);
    } finally {
      await pool.dispose();
    }
  });

  it('dispose() aborts an in-flight start stuck in initialize (no orphaned child)', async () => {
    const h = makePool({ onInitialize: () => new Promise(() => {}) });
    const pending = h.pool.get('devstral-small');
    await vi.waitFor(() => expect(h.agents).toHaveLength(1));
    await h.pool.dispose();
    await expect(pending).rejects.toBeInstanceOf(AcpClientError);
    expect(h.children[0].killedWith.length).toBeGreaterThan(0);
  });

  it('fails the prompt and kills the child when session/cancel itself rejects while the child is alive', async () => {
    const h = makePool({
      abortWatchdogMs: 5_000,
      promptScript: () => new Promise(() => {}), // never resolves
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const prompt = session.prompt('go');
      await vi.waitFor(() => {
        expect(h.agents[0].recorded.some((r) => r.method === 'session/prompt')).toBe(true);
      });
      // Broken stdin while the process still looks alive: notify() rejects.
      const internals = session as unknown as {
        process: { notify: () => Promise<void> };
      };
      internals.process.notify = () => Promise.reject(new Error('stdin broken'));
      await expect(session.cancel()).rejects.toBeInstanceOf(AcpClientError);
      // The pre-armed watchdog path failed the turn instead of leaving it hung.
      await expect(prompt.result()).rejects.toMatchObject({ kind: 'aborted' });
      expect(session.dirty).toBe(true);
      expect(h.children[0].killedWith.length).toBeGreaterThan(0);
    } finally {
      await h.pool.dispose();
    }
  });

  it('drops tool-call metadata once its terminal update arrives', async () => {
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'mcp_pi.pi__echo',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
      });
      return { stopReason: 'end_turn' };
    };
    const h = makePool({ promptScript: script });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(session.knownToolCallIds()).toEqual([]);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('child crash mid-prompt', () => {
  it('rejects the pending prompt, marks the session dirty and respawns on next use', async () => {
    const h = makePool({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'partial' },
        });
        h.children[0].crash(1);
        return new Promise(() => {});
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const prompt = session.prompt('go');
      const events: AcpSessionEvent[] = [];
      const iter = prompt[Symbol.asyncIterator]();
      // drain events until the stream ends
      await (async () => {
        for (;;) {
          const next = await iter.next();
          if (next.done) break;
          events.push(next.value);
        }
      })();
      await expect(prompt.result()).rejects.toMatchObject({ kind: 'crashed' });
      expect(events.map((e) => e.type)).toEqual(['text_delta']);
      expect(session.dirty).toBe(true);
      expect(proc.alive).toBe(false);
      await tick();
      await h.pool.get('devstral-small');
      expect(h.spawns).toHaveLength(2);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('unexpected child exit leaves an error record (ADR-0013, AGENTS.md §15)', () => {
  const neverAnswers: PromptScript = () => new Promise(() => {});
  /** The child ends without the bridge stopping it: pipes and `exit` in the given order. */
  const diesOnItsOwn = async (
    child: FakeVibeChild,
    exit: { code: number | null; signal: string | null; eofFirst: boolean }
  ): Promise<void> => {
    if (exit.eofFirst) {
      child.stdout.end();
      await tick();
    }
    child.exitCode = exit.code;
    child.signalCode = exit.signal;
    child.emit('exit', exit.code, exit.signal);
    child.stdout.end();
  };

  it.each([
    {
      order: 'exit before the connection closes',
      exit: { code: null, signal: 'SIGKILL', eofFirst: false },
      kind: 'crashed',
      reported: 'code null, signal SIGKILL',
    },
    {
      order: 'connection closes before exit',
      exit: { code: null, signal: 'SIGKILL', eofFirst: true },
      kind: 'protocol',
      reported: 'code null, signal SIGKILL',
    },
    {
      order: 'exit code instead of a signal',
      exit: { code: 1, signal: null, eofFirst: false },
      kind: 'crashed',
      reported: 'code 1, signal none',
    },
  ])('writes one record when the child dies during a prompt: $order', async (testCase) => {
    const fake = makeFakeSpawn({ promptScript: neverAnswers });
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-unexpected-exit-'));
    const proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir,
      spawnChild: fake.spawnChild,
      logFileBase: 'unexpected-exit',
    }); // no onAnomaly: the default sink writes errors-<pid>.jsonl into logDir
    const session = await proc.newSession({ cwd: CWD });
    const failure = expect(session.prompt('go').result()).rejects.toMatchObject({
      kind: testCase.kind,
    });
    await diesOnItsOwn(fake.children[0], testCase.exit);
    await failure;
    await proc.terminate('test done');
    const records = existsSync(join(logDir, errorLogFileName()))
      ? readFileSync(join(logDir, errorLogFileName()), 'utf8').trim().split('\n')
      : [];
    expect(records.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        severity: 'error',
        category: 'vibe-child-error',
        message: `vibe-acp exited unexpectedly (${testCase.reported})`,
      }),
    ]);
  });

  it('writes none when the child dies during startup: the rejected start reports it', async () => {
    const h = makePool({
      onInitialize: () => {
        h.children[0].crash(1);
        return new Promise(() => {});
      },
    });
    await expect(h.pool.get('devstral-small')).rejects.toMatchObject({ name: 'AcpClientError' });
    expect(h.anomalyEvents).toEqual([]);
    await h.pool.dispose();
  });

  it('writes none when the bridge itself stops the child', async () => {
    const h = makePool({ abortWatchdogMs: 20, promptScript: neverAnswers });
    // abort watchdog
    const hung = await h.pool.get('devstral-small');
    const session = await hung.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
    const failure = expect(session.prompt('go').result()).rejects.toMatchObject({
      kind: 'aborted',
    });
    await session.cancel();
    await failure;
    // pool dispose
    await h.pool.get('mistral-medium');
    await h.pool.dispose();
    // abort hook of a started process (model discovery timeout or dispose)
    const abort = new AbortController();
    const fake = makeFakeSpawn();
    const anomalies: ErrorEvent[] = [];
    await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir: h.logDir,
      spawnChild: fake.spawnChild,
      onAnomaly: (event) => anomalies.push(event),
      logFileBase: 'abort-hook',
      signal: abort.signal,
    });
    abort.abort();
    await vi.waitFor(() => expect(fake.children[0].signalCode).toBe('SIGKILL'));
    expect([...h.children, ...fake.children]).toHaveLength(3);
    expect([...h.anomalyEvents, ...anomalies]).toEqual([]);
  });
});

describe('error classification', () => {
  it('maps quota/429 errors to the stable prefix and auth errors to the setup hint', () => {
    const quota = classifyAcpError(new Error('HTTP 429: quota exceeded for this key'));
    expect(quota).toBeInstanceOf(AcpClientError);
    expect(quota.kind).toBe('quota');
    expect(quota.message.startsWith(QUOTA_ERROR_PREFIX)).toBe(true);

    const auth = classifyAcpError(acp.RequestError.authRequired('no credentials found'));
    expect(auth.kind).toBe('auth');
    expect(auth.message).toContain('vibe-acp --setup');

    const other = classifyAcpError(new Error('boom'));
    expect(other.kind).toBe('protocol');
    expect(other.message).toContain('boom');
  });

  it("classifies Vibe's rate-limit error code as quota even when the wording matches no regex", () => {
    const limited = classifyAcpError(
      new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please')
    );
    expect(limited.kind).toBe('quota');
    expect(limited.message).toBe(`${QUOTA_ERROR_PREFIX}: Slow down, please`);

    // the same wording without the code stays a plain protocol error
    const plain = classifyAcpError(new acp.RequestError(-32000, 'Slow down, please'));
    expect(plain.kind).toBe('protocol');
    expect(plain.message).toBe('Slow down, please');
  });

  it('surfaces a rate-limit error code from a failing prompt as quota', async () => {
    const h = makePool({
      promptScript: async () => {
        throw new acp.RequestError(VIBE_RATE_LIMIT_ERROR_CODE, 'Slow down, please', {
          provider: 'mistral',
          model: 'devstral-small',
        });
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await expect(session.prompt('go').result()).rejects.toMatchObject({
        kind: 'quota',
        message: `${QUOTA_ERROR_PREFIX}: Slow down, please`,
      });
    } finally {
      await h.pool.dispose();
    }
  });

  it('surfaces quota errors from a failing prompt with the stable prefix', async () => {
    const h = makePool({
      promptScript: async () => {
        throw new acp.RequestError(-32000, 'HTTP 429: Mistral quota exceeded, retry later');
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const prompt = session.prompt('go');
      await expect(prompt.result()).rejects.toMatchObject({
        kind: 'quota',
        message: expect.stringContaining(QUOTA_ERROR_PREFIX),
      });
    } finally {
      await h.pool.dispose();
    }
  });

  it('surfaces auth errors from a failing prompt with the setup hint', async () => {
    const h = makePool({
      promptScript: async () => {
        throw acp.RequestError.authRequired('not signed in');
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const prompt = session.prompt('go');
      await expect(prompt.result()).rejects.toMatchObject({ kind: 'auth' });
      await expect(prompt.result()).rejects.toThrow(/vibe-acp --setup/);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('debug log (AGENTS.md §15)', () => {
  it('defaultDebugLogDir follows a relocated Pi agent dir (PI_CODING_AGENT_DIR)', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/opt/pi-moved');
    try {
      expect(defaultDebugLogDir()).toBe(join('/opt/pi-moved', 'logs', 'mistral-bridge'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('writes redacted JSON-RPC lines only when debug is enabled', async () => {
    const h = makePool({ debug: true, promptScript: defaultPromptScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('log me'));

      const files = readdirSync(h.logDir);
      expect(files.length).toBeGreaterThan(0);
      const content = files.map((f) => readFileSync(join(h.logDir, f), 'utf-8')).join('\n');
      // JSON-RPC lines are there (both directions)
      expect(content).toContain('initialize');
      expect(content).toContain('session/prompt');
      expect(content).toContain('client->agent');
      expect(content).toContain('agent->client');
      // the bearer token never appears, Authorization headers are redacted
      expect(content).not.toContain(MCP_SERVER.token);
      expect(content).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/);
      expect(content).toContain('{"name":"Authorization","value":"<redacted>"}');
    } finally {
      await h.pool.dispose();
    }
  });

  it('debugLogFileName appends the process id: <base>-<pid>.jsonl, default process.pid', () => {
    expect(debugLogFileName('mcp-bridge', 4242)).toBe('mcp-bridge-4242.jsonl');
    expect(debugLogFileName('model-discovery')).toBe(`model-discovery-${process.pid}.jsonl`);
  });

  it('names pool log files vibe-acp-<alias>-<pid>-<n>.jsonl so Pi processes never share a file', async () => {
    const h = makePool({ debug: true, promptScript: defaultPromptScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('log me'));
      expect(readdirSync(h.logDir)).toEqual([`vibe-acp-devstral-small-${process.pid}-1.jsonl`]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('writes no log file when debug is off', async () => {
    const h = makePool({ debug: false, promptScript: defaultPromptScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('quiet'));
      expect(readdirSync(h.logDir)).toEqual([]);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('AcpSession compaction brake (ADR-0035, ADR-0036)', () => {
  it('raises the reading of a session opened without brakeCompaction', async () => {
    const h = makePool({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'checkpoint-1',
          title: 'Compacting conversation',
          status: 'in_progress',
          _meta: { checkpoint_kind: 'compaction' },
        });
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('hi'));
      expect(session.compactionRaisesReading).toBe(true);
      expect(h.anomalies).toContainEqual(expect.stringContaining('reported as full'));
    } finally {
      await h.pool.dispose();
    }
  });
});

// ---------------------------------------------------------------- T6 slice 1
// AskVibe plumbing (ADR-0004): session/set_mode, all-tool-call event mapping,
// a per-process permission-handler override, and a pool that can run without
// an MCP server on Vibe's default model.

describe('AcpSession.setMode (session/set_mode, AskVibe mode switch ADR-0004)', () => {
  it('sends session/set_mode with {sessionId, modeId} and rejects on a closed session', async () => {
    const h = makePool();
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await session.setMode('accept-edits');
      const req = h.agents[0].recorded.find((r) => r.method === 'session/set_mode');
      expect(req?.params).toEqual({ sessionId: 'sess-1', modeId: 'accept-edits' });
      await session.close();
      await expect(session.setMode('ask')).rejects.toThrow(/closed/);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('mapAllToolCalls (AskVibe progress rendering, ADR-0004)', () => {
  const builtinScript: PromptScript = async (params, agent) => {
    const sessionId = params.sessionId;
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'b1',
      title: 'bash',
      status: 'in_progress',
      rawInput: { command: 'ls' },
      _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.bash' },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'b1',
      status: 'completed',
      rawOutput: { ok: true },
    });
    await sendUpdate(agent, sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'done' },
    });
    return { stopReason: 'end_turn' };
  };

  it('maps builtin tool_call/tool_call_update events too when enabled, but not by default (provider mode)', async () => {
    const h = makePool({ promptScript: builtinScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({
        cwd: CWD,
        mcpServer: MCP_SERVER,
        mapAllToolCalls: true,
      });
      const { events, result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(events.map((e) => e.type)).toEqual(['tool_call', 'tool_call_update', 'text_delta']);
      const [toolCall, toolUpdate] = events as any[];
      expect(toolCall.toolCall).toMatchObject({
        toolCallId: 'b1',
        name: 'file_system.bash',
        title: 'bash',
        rawInput: { command: 'ls' },
        status: 'in_progress',
      });
      expect(toolUpdate.toolCall.status).toBe('completed');
      expect(toolUpdate.toolCall.rawOutput).toEqual({ ok: true });

      // default (provider mode): the same builtin updates are NOT mapped for
      // Pi (bridge tools only, ADR-0006) but yield a tool_activity marker that
      // wakes the provider's heartbeat gate (2026-12-12 plan)
      const providerSession = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events: providerEvents } = await collect(providerSession.prompt('go again'));
      expect(providerEvents.map((e) => e.type)).toEqual([
        'tool_activity',
        'tool_activity',
        'text_delta',
      ]);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('custom permission handler (AskVibe ADR-0004 hook on VibeAcpProcess)', () => {
  it('routes session/request_permission to the process permissionHandler (with session context) instead of the ADR-0006 default', async () => {
    const fake = makeFakeSpawn({
      promptScript: async (params, agent, f) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'b1',
          title: 'write_file',
          status: 'in_progress',
          rawInput: { file_path: '/tmp/x.ts' },
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.write' },
        });
        await requestPermission(f, params.sessionId, 'b1');
        return { stopReason: 'end_turn' };
      },
    });
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-logs-'));
    const seen: Array<{ toolCallId: string; sessionId: string | undefined }> = [];
    const proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir,
      spawnChild: fake.spawnChild,
      logFileBase: 'askvibe-test',
      permissionHandler: (params, p) => {
        seen.push({
          toolCallId: params.toolCall.toolCallId,
          sessionId: p.getSession(params.sessionId)?.sessionId,
        });
        return { outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } };
      },
    });
    try {
      const session = await proc.newSession({ cwd: CWD, mapAllToolCalls: true });
      const { result } = await collect(session.prompt('go'));
      expect(result.stopReason).toBe('end_turn');
      expect(seen).toEqual([{ toolCallId: 'b1', sessionId: 'sess-1' }]);
      expect(fake.agents[0].permissionRequests[0]?.response).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      });
    } finally {
      await proc.terminate('test-done');
    }
  });
});

describe('VibeProcessPool without an MCP server (AskVibe pool, ADR-0004/0007)', () => {
  it('spawns children with no VIBE_MCP_SERVERS/VIBE_ENABLED_TOOLS and no VIBE_ACTIVE_MODEL for the default key; default key and alias are separate, reused entries', async () => {
    const fake = makeFakeSpawn();
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-logs-'));
    const pool = new VibeProcessPool({
      vibeAcpPath: 'vibe-acp',
      processIdleTimeoutMs: 600_000,
      abortWatchdogMs: 5_000,
      debug: false,
      // no mcpServer key at all: AskVibe sessions get session/new mcpServers: []
      logDir,
      spawnChild: fake.spawnChild,
    });
    try {
      const def = await pool.get(undefined); // Vibe's own default model
      const aliased = await pool.get('devstral-small');
      expect(pool.size).toBe(2);
      expect(fake.spawns).toHaveLength(2);
      // AskVibe children keep the approval-policy env but serve NO Pi tools and
      // run on Vibe's default model unless an alias is given (ADR-0004/0007)
      expect('VIBE_MCP_SERVERS' in fake.spawns[0].env).toBe(false);
      expect(VIBE_ENV.ENABLED_TOOLS in fake.spawns[0].env).toBe(false);
      expect(VIBE_ENV.ACTIVE_MODEL in fake.spawns[0].env).toBe(false);
      expect(fake.spawns[0].env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe('ask');
      expect(fake.spawns[0].env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe('false');
      expect(fake.spawns[1].env[VIBE_ENV.ACTIVE_MODEL]).toBe('devstral-small');
      expect(def.modelLabel).toBe('default');

      const session = await def.newSession({ cwd: CWD });
      const newReq = fake.agents[0].recorded.find((r) => r.method === 'session/new');
      expect(newReq?.params.mcpServers).toEqual([]);
      await session.close();

      // the pooled process is reused for the same key (ADR-0007)
      expect(await pool.get(undefined)).toBe(def);
      expect(fake.spawns).toHaveLength(2);
      expect(aliased).not.toBe(def);
    } finally {
      await pool.dispose();
    }
  });
});

describe.skipIf(process.platform === 'win32')('AcpDebugLog file permissions (F6)', () => {
  it('creates the log directory 0700 and the log file 0600 even under a permissive umask', () => {
    const previousUmask = process.umask(0o022);
    try {
      const root = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-log-perms-'));
      const dir = join(root, 'logs', 'mistral-bridge');
      const log = new AcpDebugLog(dir, 'vibe-acp-test.jsonl', new Set());
      log.write('system', { note: 'synthetic' });
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'vibe-acp-test.jsonl')).mode & 0o777).toBe(0o600);
      rmSync(root, { recursive: true, force: true });
    } finally {
      process.umask(previousUmask);
    }
  });

  it('leaves the mode of an already existing log directory alone', () => {
    const previousUmask = process.umask(0o022);
    try {
      const dir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-log-existing-'));
      // mkdtemp already creates 0700: widen it so that a chmod to 0700 would be visible
      chmodSync(dir, 0o755);
      const log = new AcpDebugLog(dir, 'vibe-acp-test.jsonl', new Set());
      log.write('system', { note: 'synthetic' });
      expect(statSync(dir).mode & 0o777).toBe(0o755);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      process.umask(previousUmask);
    }
  });
});

describe('AcpDebugLog redaction of every Authorization header form (AGENTS.md §15)', () => {
  function makeLog(): { root: string; dir: string; log: AcpDebugLog } {
    const root = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-acp-redact-'));
    const dir = join(root, 'logs', 'mistral-bridge');
    return { root, dir, log: new AcpDebugLog(dir, 'vibe-acp-test.jsonl', new Set()) };
  }

  it('redacts JSON and plain Authorization header values, Bearer tokens and registered secrets', () => {
    const { root, dir, log } = makeLog();
    try {
      log.addSecret('registered-secret-123');
      // JSON form: a structured header object stringifies to "Authorization":"..."
      log.write('client->agent', { headers: { Authorization: 'Basic dXNlcjpwYXNz' } });
      // plain header form inside a logged string
      log.write('system', 'raw line Authorization: ApiKey abc123XYZ end');
      // existing behaviour: Bearer values and registered secrets stay redacted
      log.write('system', 'header was Bearer tok123');
      log.write('system', 'scope token registered-secret-123 leaked');
      const content = readFileSync(join(dir, 'vibe-acp-test.jsonl'), 'utf-8');
      expect(content).toContain('<redacted>');
      expect(content).not.toContain('dXNlcjpwYXNz');
      expect(content).not.toContain('abc123XYZ');
      expect(content).not.toContain('tok123');
      expect(content).not.toContain('registered-secret-123');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('redacts Authorization header values in any letter case and inside stringified JSON', () => {
    const { root, dir, log } = makeLog();
    try {
      // a JSON document logged as a string: the inner quotes are backslash-escaped
      log.write('system', '{"headers":{"AUTHORIZATION":"Basic dXNlcjpwYXNz"}}');
      log.write('client->agent', { headers: { authorization: 'ApiKey abc123XYZ' } });
      const content = readFileSync(join(dir, 'vibe-acp-test.jsonl'), 'utf-8');
      expect(content).toContain('<redacted>');
      expect(content).not.toContain('dXNlcjpwYXNz');
      expect(content).not.toContain('abc123XYZ');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('redacts header forms that a regex over the serialised line misses', () => {
    const { root, dir, log } = makeLog();
    try {
      log.write('system', 'GET / HTTP/1.1\r\nAuthorization: Basic afterCrlf111');
      log.write('system', 'Authorization: "Basic quoted222"');
      log.write('system', "{'Authorization': 'Basic single333'}");
      log.write('system', 'Authorization: Digest username="u", response="digest444"');
      log.write('system', {
        args: JSON.stringify({ text: JSON.stringify({ authorization: 'Basic nested555' }) }),
      });
      log.write('client->agent', { headers: { authorization: ['Basic array666'] } });
      log.write('client->agent', { headers: [{ name: 'Authorization', value: 'Basic pair777' }] });
      const content = readFileSync(join(dir, 'vibe-acp-test.jsonl'), 'utf-8');
      for (const credential of [
        'afterCrlf111',
        'quoted222',
        'single333',
        'digest444',
        'nested555',
        'array666',
        'pair777',
      ]) {
        expect(content).not.toContain(credential);
      }
      const lines = content.trimEnd().split('\n');
      expect(lines).toHaveLength(7);
      for (const line of lines) expect(() => JSON.parse(line) as unknown).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('context size of a session (ADR-0035)', () => {
  const sized = (size: number): acp.SessionUpdate => ({
    sessionUpdate: 'usage_update',
    used: 0,
    size,
  });

  async function openSession(behavior: Parameters<typeof makePool>[0]) {
    const h = makePool(behavior);
    const proc = await h.pool.get('devstral-small');
    const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
    return { h, session };
  }

  it('keeps the usage_update.size that arrives before the session/new response', async () => {
    const { h, session } = await openSession({ usageSizeBeforeSessionNew: 200_000 });
    try {
      expect(session.contextSize).toBe(200_000);
    } finally {
      await h.pool.dispose();
    }
  });

  it('keeps the size current from later updates', async () => {
    const { h, session } = await openSession({
      usageSizeBeforeSessionNew: 200_000,
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, sized(300_000));
        return { stopReason: 'end_turn' };
      },
    });
    try {
      await collect(session.prompt('go'));
      expect(session.contextSize).toBe(300_000);
    } finally {
      await h.pool.dispose();
    }
  });

  it.each([undefined, 0])('has no size when Vibe reported %s', async (size) => {
    const { h, session } = await openSession({ usageSizeBeforeSessionNew: size });
    try {
      expect(session.contextSize).toBeUndefined();
    } finally {
      await h.pool.dispose();
    }
  });

  it('keeps an early size when a later early update carries none', async () => {
    const h: ReturnType<typeof makePool> = makePool({
      onSessionNew: async () => {
        const agent = h.agents[0].agentCtx!;
        await sendUpdate(agent, 'sess-1', sized(200_000));
        await sendUpdate(agent, 'sess-1', sized(0));
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      expect(session.contextSize).toBe(200_000);
    } finally {
      await h.pool.dispose();
    }
  });

  it.each([
    [31, 200_000],
    [32, undefined],
  ])(
    'holds 32 early sizes: after %i later unknown ids the own size is %s',
    async (strangers, contextSize) => {
      const h: ReturnType<typeof makePool> = makePool({
        onSessionNew: async () => {
          const agent = h.agents[0].agentCtx!;
          await sendUpdate(agent, 'sess-1', sized(200_000));
          for (let i = 0; i < strangers; i++) {
            await sendUpdate(agent, `stranger-${i}`, sized(100_000));
          }
        },
      });
      try {
        const proc = await h.pool.get('devstral-small');
        const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
        expect(session.contextSize).toBe(contextSize);
      } finally {
        await h.pool.dispose();
      }
    }
  );

  it('keeps the sizes of unregistered session ids bounded, dropping the oldest', async () => {
    const h: ReturnType<typeof makePool> = makePool({
      // the own session's size arrives first, then those of many unknown ids
      onSessionNew: async () => {
        const agent = h.agents[0].agentCtx!;
        await sendUpdate(agent, 'sess-1', sized(200_000));
        for (let i = 0; i < 100; i++) await sendUpdate(agent, `stranger-${i}`, sized(100_000));
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      expect(session.sessionId).toBe('sess-1');
      expect(session.contextSize).toBeUndefined();
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('compaction of a session (ADR-0035)', () => {
  const compactionScript: PromptScript = async (params, agent) => {
    await sendUpdate(agent, params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'checkpoint-1',
      title: 'Compacting conversation',
      status: 'in_progress',
      _meta: { checkpoint_kind: 'compaction' },
    });
    await sendUpdate(agent, params.sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'checkpoint-1',
      status: 'completed',
    });
    return { stopReason: 'end_turn' };
  };

  it('marks the session compacted and records one warning', async () => {
    const h = makePool({ promptScript: compactionScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      expect(session.compacted).toBe(false);
      const { events } = await collect(session.prompt('go'));
      expect(session.compacted).toBe(true);
      expect(events.map((e) => e.type)).not.toContain('tool_call');
      expect(h.anomalyEvents.map((e) => [e.severity, e.category])).toEqual([
        ['warning', 'vibe-compaction'],
      ]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('records a warning for every compaction of the session', async () => {
    const h = makePool({ promptScript: compactionScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      await collect(session.prompt('go on'));
      expect(h.anomalyEvents.map((e) => e.category)).toEqual([
        'vibe-compaction',
        'vibe-compaction',
      ]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('leaves an AskVibe session (mapAllToolCalls) as it was', async () => {
    const h = makePool({ promptScript: compactionScript });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mapAllToolCalls: true });
      const { events } = await collect(session.prompt('go'));
      expect(events.map((e) => e.type)).toEqual(['tool_call', 'tool_call_update']);
      expect(session.compacted).toBe(false);
      expect(h.anomalyEvents).toEqual([]);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('usage: totalTokens is the context reading (ADR-0026)', () => {
  /** A usage_update with cumulative counters, the context reading `used` and optional `lastTurnTotalTokens`. */
  const update = (
    prompt: number,
    completion: number,
    cached: number,
    used: number,
    lastTurn?: number
  ): acp.SessionUpdate => ({
    sessionUpdate: 'usage_update',
    used,
    size: 400_000,
    _meta: {
      promptTokens: prompt,
      completionTokens: completion,
      cachedTokens: cached,
      totalTokens: prompt + completion,
      steps: 1,
      ...(lastTurn !== undefined ? { lastTurnTotalTokens: lastTurn } : {}),
    },
  });

  const script =
    (updates: acp.SessionUpdate[], response?: Record<string, number>): PromptScript =>
    async (params, agent) => {
      for (const u of updates) await sendUpdate(agent, params.sessionId, u);
      return {
        stopReason: 'end_turn',
        ...(response ? { [PROMPT_RESPONSE_USAGE]: response } : {}),
      };
    };

  const usagesOf = (events: any[]): any[] =>
    events.filter((e) => e.type === 'usage').map((e) => e.usage);

  it('reports usage_update.used as totalTokens, not the delta of the session counter', async () => {
    // the second update covers two model calls: the counter moved by 79_879,
    // while the context holds 40_000
    const h = makePool({
      promptScript: script([
        update(37_535, 1_125, 30_000, 38_660),
        update(115_695, 2_844, 98_000, 40_000),
      ]),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events, result } = await collect(session.prompt('go'));
      expect(usagesOf(events).map((u) => u.totalTokens)).toEqual([38_660, 40_000]);
      expect(result.usage.totalTokens).toBe(40_000);
    } finally {
      await h.pool.dispose();
    }
  });

  it('caps input + cacheRead at the reading, cached part first, so a multi-call interval cannot read as an overflow', async () => {
    const h = makePool({
      promptScript: script([
        update(37_535, 1_125, 30_000, 38_660),
        update(115_695, 2_844, 98_000, 40_000), // spend: prompt 78_160, cached 68_000
      ]),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events } = await collect(session.prompt('go'));
      const [first, second] = usagesOf(events);
      // one call: its prompt is part of the reading, not capped
      expect([first.input, first.cacheRead]).toEqual([7_535, 30_000]);
      expect(second.input + second.cacheRead).toBeLessThanOrEqual(40_000);
      expect([second.input, second.cacheRead, second.output]).toEqual([0, 40_000, 1_719]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('takes _meta.lastTurnTotalTokens as the reading when used is 0', async () => {
    const h = makePool({ promptScript: script([update(37_535, 1_125, 30_000, 0, 41_000)]) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events } = await collect(session.prompt('go'));
      expect(usagesOf(events)[0].totalTokens).toBe(41_000);
    } finally {
      await h.pool.dispose();
    }
  });

  it('keeps the counter delta as totalTokens when Vibe sent no reading at all', async () => {
    const h = makePool({ promptScript: script([update(37_535, 1_125, 30_000, 0)]) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events } = await collect(session.prompt('go'));
      expect(usagesOf(events)[0].totalTokens).toBe(38_660);
    } finally {
      await h.pool.dispose();
    }
  });

  it('a prompt that streams no usage_update reports the last reading, with its prompt side capped', async () => {
    const h = makePool({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) {
          await sendUpdate(agent, params.sessionId, update(37_535, 1_125, 30_000, 38_660));
          return { stopReason: 'end_turn' };
        }
        // prompt 2: no update; the cumulative response moved on by several calls
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]: {
            totalTokens: 118_000,
            inputTokens: 115_000,
            outputTokens: 3_000,
            cachedReadTokens: 90_000,
          },
        };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      const second = await collect(session.prompt('again'));
      expect(second.result.usage.totalTokens).toBe(38_660);
      expect(second.result.usage.input + second.result.usage.cacheRead).toBeLessThanOrEqual(38_660);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('usage: per-step values from cumulative usage_update counters', () => {
  /** One usage_update with cumulative `_meta` counters (Vibe 3.1.4: per ACP session). */
  const cumulative = (
    prompt: number,
    completion: number,
    cached: number,
    used: number,
    size = 400_000
  ): acp.SessionUpdate => ({
    sessionUpdate: 'usage_update',
    used,
    size,
    _meta: {
      promptTokens: prompt,
      completionTokens: completion,
      cachedTokens: cached,
      totalTokens: prompt + completion,
      steps: 1,
    },
  });

  const stepScript =
    (updates: acp.SessionUpdate[]): PromptScript =>
    async (params, agent) => {
      for (const update of updates) await sendUpdate(agent, params.sessionId, update);
      const last = (updates[updates.length - 1] as { _meta?: Record<string, number> } | undefined)
        ?._meta;
      return {
        stopReason: 'end_turn',
        // the prompt response carries the CUMULATIVE counters too
        [PROMPT_RESPONSE_USAGE]: {
          totalTokens: last?.totalTokens ?? 0,
          inputTokens: last?.promptTokens ?? 0,
          outputTokens: last?.completionTokens ?? 0,
          cachedReadTokens: last?.cachedTokens ?? 0,
        },
      };
    };

  it('maps each usage_update to the usage of the last model call (input excludes cached) and keeps it for repeated updates', async () => {
    // shaped like a real session: the context grows by ~0.5-1.5k per step while
    // the cumulative promptTokens grow by one full context per step
    const h = makePool({
      promptScript: stepScript([
        cumulative(37_535, 1_125, 30_000, 38_660),
        cumulative(37_535, 1_125, 30_000, 38_660), // repeated, identical
        cumulative(76_257, 1_619, 60_000, 39_216),
        cumulative(115_695, 2_844, 98_000, 40_663),
      ]),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events, result } = await collect(session.prompt('go'));
      const usages = events.filter((e) => e.type === 'usage').map((e) => (e as any).usage);
      const view = (u: any) => [u.input, u.cacheRead, u.output, u.totalTokens];
      expect(usages.map(view)).toEqual([
        [7_535, 30_000, 1_125, 38_660],
        [7_535, 30_000, 1_125, 38_660],
        [8_722, 30_000, 494, 39_216],
        [1_438, 38_000, 1_225, 40_663],
      ]);
      // the cumulative prompt-response counters must not overwrite the step usage
      expect(view(result.usage)).toEqual([1_438, 38_000, 1_225, 40_663]);
      expect(result.usage.cost.total).toBe(0);
    } finally {
      await h.pool.dispose();
    }
  });

  it('starts every ACP session from a zero baseline and treats a decreasing counter as a reset', async () => {
    const h = makePool({
      promptScript: stepScript([
        cumulative(20_000, 500, 0, 20_500),
        cumulative(900, 50, 0, 950), // counter went DOWN: reset, take as-is
      ]),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const first = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const a = await collect(first.prompt('go'));
      expect(a.result.usage.totalTokens).toBe(950);
      expect(a.result.usage.input).toBe(900);
      // a fresh ACP session starts at 0 again: its first update is a full value
      const second = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const b = await collect(second.prompt('go'));
      expect(
        b.events.filter((e) => e.type === 'usage').map((e) => (e as any).usage.totalTokens)
      ).toEqual([20_500, 950]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('falls back to the prompt-response usage when no usage_update arrived', async () => {
    const h = makePool({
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
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      expect([result.usage.input, result.usage.cacheRead, result.usage.output]).toEqual([
        75, 5, 20,
      ]);
      expect(result.usage.totalTokens).toBe(105);
    } finally {
      await h.pool.dispose();
    }
  });

  it('a prompt whose only usage_update repeats the previous snapshot keeps the last step (not the cumulative response)', async () => {
    const h = makePool({
      promptScript: async (params, agent, fake) => {
        // prompt 1: one real update; prompt 2: the very same snapshot again,
        // while the cumulative RESPONSE counters moved on by one more call
        await sendUpdate(agent, params.sessionId, cumulative(37_535, 1_125, 30_000, 38_660));
        return {
          stopReason: 'end_turn',
          [PROMPT_RESPONSE_USAGE]:
            fake.promptCount === 1
              ? {
                  totalTokens: 38_660,
                  inputTokens: 37_535,
                  outputTokens: 1_125,
                  cachedReadTokens: 30_000,
                }
              : {
                  totalTokens: 77_320,
                  inputTokens: 75_070,
                  outputTokens: 2_250,
                  cachedReadTokens: 60_000,
                },
        };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const first = await collect(session.prompt('go'));
      const second = await collect(session.prompt('again'));
      expect(first.result.usage.totalTokens).toBe(38_660);
      expect(second.result.usage.totalTokens).toBe(38_660);
      expect(second.result.usage.input).toBe(7_535);
    } finally {
      await h.pool.dispose();
    }
  });

  it('a usage_update without token counters does not reset the baseline', async () => {
    const noCounters: acp.SessionUpdate = { sessionUpdate: 'usage_update', used: 1, size: 400_000 };
    const h = makePool({
      promptScript: stepScript([
        cumulative(37_535, 1_125, 30_000, 38_660),
        noCounters,
        cumulative(76_257, 1_619, 60_000, 39_216),
      ]),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { events } = await collect(session.prompt('go'));
      const totals = events
        .filter((e) => e.type === 'usage')
        .map((e) => (e as any).usage.totalTokens);
      expect(totals).toEqual([38_660, 38_660, 39_216]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('without usage_updates the cumulative response counters are differenced against the session baseline', async () => {
    const h = makePool({
      promptScript: async (params, _agent, fake) => ({
        stopReason: 'end_turn',
        // cumulative per ACP session: prompt 2 = prompt 1 + one more call
        [PROMPT_RESPONSE_USAGE]:
          fake.promptCount === 1
            ? { totalTokens: 105, inputTokens: 80, outputTokens: 20, cachedReadTokens: 5 }
            : { totalTokens: 215, inputTokens: 170, outputTokens: 45, cachedReadTokens: 12 },
      }),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      const second = await collect(session.prompt('again'));
      expect([second.result.usage.input, second.result.usage.cacheRead]).toEqual([83, 7]);
      expect([second.result.usage.output, second.result.usage.totalTokens]).toEqual([25, 110]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('does not warn when only the CUMULATIVE total exceeds the window but every step is small', async () => {
    const steps = Array.from({ length: 15 }, (_, i) =>
      cumulative(30_000 * (i + 1), 100 * (i + 1), 0, 30_000, 400_000)
    );
    const h = makePool({ promptScript: stepScript(steps) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      expect(h.anomalyEvents.filter((e) => e.category === 'usage-implausible')).toHaveLength(0);
    } finally {
      await h.pool.dispose();
    }
  });

  it('writes one content-free warning when a step is larger than the reported context window', async () => {
    const h = makePool({
      promptScript: stepScript([
        cumulative(500_000, 1_000, 0, 10_000, 400_000),
        cumulative(1_000_000, 2_000, 0, 10_500, 400_000),
      ]),
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      const implausible = h.anomalyEvents.filter((e) => e.category === 'usage-implausible');
      expect(implausible).toHaveLength(1);
      expect(implausible[0]?.severity).toBe('warning');
      expect(implausible[0]?.message).not.toMatch(/\d/);
    } finally {
      await h.pool.dispose();
    }
  });
  it('a prompt without any usage adds nothing to billed and keeps its baseline (ADR-0026, ADR-0034)', async () => {
    const h = makePool({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 2) return { stopReason: 'end_turn' }; // no usage at all
        await sendUpdate(
          agent,
          params.sessionId,
          fake.promptCount === 1 ? cumulative(80, 20, 5, 100) : cumulative(160, 40, 10, 200)
        );
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      expect(session.takeBilled()).toEqual({ input: 75, output: 20, cacheRead: 5 });
      await collect(session.prompt('again'));
      expect(session.takeBilled()).toEqual({ input: 0, output: 0, cacheRead: 0 });
      const third = await collect(session.prompt('once more'));
      // billed: the growth since prompt 1, not the full counters again
      expect(session.takeBilled()).toEqual({ input: 75, output: 20, cacheRead: 5 });
      // message.usage is ADR-0026 territory: the usage-less response reads as a
      // counter reset there, so the next snapshot counts in full
      expect(third.result.usage).toMatchObject({ input: 150, output: 40, cacheRead: 10 });
    } finally {
      await h.pool.dispose();
    }
  });

  it('takeBilled sums the uncapped counter growth per step and survives a reset between takes (ADR-0034)', async () => {
    const h = makePool({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) {
          await sendUpdate(agent, params.sessionId, cumulative(80, 20, 5, 100));
          return { stopReason: 'end_turn' };
        }
        await sendUpdate(agent, params.sessionId, cumulative(200, 50, 15, 250));
        await sendUpdate(agent, params.sessionId, cumulative(30, 5, 0, 35)); // counter reset
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      expect(session.takeBilled()).toEqual({ input: 75, output: 20, cacheRead: 5 });
      await collect(session.prompt('again'));
      // growth 80->200 (120/30/10) plus the post-reset snapshot taken as-is (30/5/0)
      expect(session.takeBilled()).toEqual({ input: 140, output: 35, cacheRead: 10 });
    } finally {
      await h.pool.dispose();
    }
  });

  // one counter drops while the other three grow: each comparison in the reset detection counts
  it.each([
    { counter: 'input', after: { promptTokens: 900 } },
    { counter: 'output', after: { completionTokens: 90 } },
    { counter: 'cacheRead', after: { cachedTokens: 390 } },
    { counter: 'totalTokens', after: { totalTokens: 1_050 } },
  ])('treats a drop of $counter alone as a reset of all counters', async ({ after }) => {
    const snapshot = (counters: Record<string, number>): acp.SessionUpdate => ({
      sessionUpdate: 'usage_update',
      used: 5_000, // above every counter: the reading never caps a step
      size: 400_000,
      _meta: { ...counters, steps: 1 },
    });
    const base = {
      promptTokens: 1_000,
      completionTokens: 100,
      cachedTokens: 400,
      totalTokens: 1_100,
    };
    const next = {
      promptTokens: 1_200,
      completionTokens: 130,
      cachedTokens: 450,
      totalTokens: 1_330,
      ...after,
    };
    const h = makePool({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, snapshot(base));
        await sendUpdate(agent, params.sessionId, snapshot(next));
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const { result } = await collect(session.prompt('go'));
      // the second snapshot counts from zero, not as growth over the first
      const step = {
        input: next.promptTokens - next.cachedTokens,
        output: next.completionTokens,
        cacheRead: next.cachedTokens,
      };
      expect(result.usage).toMatchObject(step);
      expect(session.takeBilled()).toEqual({
        input: 600 + step.input,
        output: 100 + step.output,
        cacheRead: 400 + step.cacheRead,
      });
    } finally {
      await h.pool.dispose();
    }
  });

  it('takeBilled never stores a 2nd+ prompt response delta as its baseline (vibe-acp 3.2.3, ADR-0034)', async () => {
    const h = makePool({
      promptScript: async (params, agent, fake) => {
        if (fake.promptCount === 1) {
          await sendUpdate(agent, params.sessionId, cumulative(100, 20, 0, 120));
          return { stopReason: 'end_turn' };
        }
        if (fake.promptCount === 2) {
          // no usage_update; on vibe-acp 3.2.3 the response of a 2nd+ prompt
          // carries the per-prompt DELTA (research note section 5)
          return {
            stopReason: 'end_turn',
            [PROMPT_RESPONSE_USAGE]: {
              totalTokens: 60,
              inputTokens: 50,
              outputTokens: 10,
              cachedReadTokens: 0,
            },
          };
        }
        await sendUpdate(agent, params.sessionId, cumulative(200, 40, 0, 240));
        return { stopReason: 'end_turn' };
      },
    });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      const first = await collect(session.prompt('go'));
      const billed1 = session.takeBilled();
      const second = await collect(session.prompt('again'));
      const billed2 = session.takeBilled();
      const third = await collect(session.prompt('once more'));
      const billed3 = session.takeBilled();
      // message.usage is ADR-0026 territory: byte-identical before and after
      expect(first.result.usage).toMatchObject({
        input: 100,
        output: 20,
        cacheRead: 0,
        totalTokens: 120,
      });
      expect(second.result.usage).toMatchObject({
        input: 50,
        output: 10,
        cacheRead: 0,
        totalTokens: 120,
      });
      // known limitation of the ADR-0026 computation: the response delta of
      // prompt 2 was stored in usageBaseline, so input reads 150 (output 30)
      // although the counters grew by only 100 (20) since prompt 2
      expect(third.result.usage).toMatchObject({
        input: 150,
        output: 30,
        cacheRead: 0,
        totalTokens: 240,
      });
      // billed sums to the final cumulative counters: the response delta of
      // prompt 2 adds nothing and must not inflate prompt 3's growth
      expect(billed1).toEqual({ input: 100, output: 20, cacheRead: 0 });
      expect(billed2).toEqual({ input: 0, output: 0, cacheRead: 0 });
      expect(billed3).toEqual({ input: 100, output: 20, cacheRead: 0 });
      expect(billed1.input + billed2.input + billed3.input).toBe(200);
      expect(billed1.output + billed2.output + billed3.output).toBe(40);
    } finally {
      await h.pool.dispose();
    }
  });

  /** A response without any usage_update: only the `usage` object of the reply. */
  const responseOnly = (input: number, output: number, cached: number) => ({
    stopReason: 'end_turn' as const,
    [PROMPT_RESPONSE_USAGE]: {
      totalTokens: input + output,
      inputTokens: input,
      outputTokens: output,
      cachedReadTokens: cached,
    },
  });

  /** Delivers an update to the registered session between two prompts. */
  async function sendBetweenPrompts(
    h: Harness,
    session: AcpSession,
    update: acp.SessionUpdate
  ): Promise<void> {
    const agent = h.agents[0]?.agentCtx;
    if (!agent) throw new Error('no fake agent context');
    await sendUpdate(agent, session.sessionId, update);
    await tick();
    await tick();
  }

  it('feeds a usage-less first response into billed after the initial all-zero snapshot (ADR-0034)', async () => {
    const h = makePool({ promptScript: async () => responseOnly(80, 20, 5) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await sendBetweenPrompts(h, session, cumulative(0, 0, 0, 0));
      const first = await collect(session.prompt('go'));
      expect(session.takeBilled()).toEqual({ input: 75, output: 20, cacheRead: 5 });
      expect(first.result.usage).toMatchObject({
        input: 75,
        output: 20,
        cacheRead: 5,
        totalTokens: 100,
      });
    } finally {
      await h.pool.dispose();
    }
  });

  it.each([
    ['with', true],
    ['without', false],
  ])(
    'never takes a 2nd prompt response as the billed baseline after a usage-less first response, %s the zero snapshot (ADR-0034)',
    async (_label, zeroSnapshot) => {
      const h = makePool({
        promptScript: async (params, agent, fake) => {
          if (fake.promptCount === 1) return { stopReason: 'end_turn' }; // no usage at all
          if (fake.promptCount === 2) return responseOnly(50, 10, 0); // per-prompt delta
          await sendUpdate(agent, params.sessionId, cumulative(200, 40, 0, 240));
          return { stopReason: 'end_turn' };
        },
      });
      try {
        const proc = await h.pool.get('devstral-small');
        const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
        if (zeroSnapshot) await sendBetweenPrompts(h, session, cumulative(0, 0, 0, 0));
        await collect(session.prompt('go'));
        await collect(session.prompt('again'));
        expect(session.takeBilled()).toEqual({ input: 0, output: 0, cacheRead: 0 });
        await collect(session.prompt('once more'));
        expect(session.takeBilled()).toEqual({ input: 200, output: 40, cacheRead: 0 });
      } finally {
        await h.pool.dispose();
      }
    }
  );

  it('adds nothing from a first response once counters were counted (ADR-0034)', async () => {
    const h = makePool({ promptScript: async () => responseOnly(50, 10, 0) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await sendBetweenPrompts(h, session, cumulative(100, 20, 0, 120));
      await collect(session.prompt('go'));
      expect(session.takeBilled()).toEqual({ input: 100, output: 20, cacheRead: 0 });
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('VibeProcessPool thinking keys (ADR-0024)', () => {
  it('keys a fixed thinking level so no alias string can collide with it', () => {
    expect(poolKey('devstral-small', undefined)).toBe('devstral-small');
    expect(poolKey('a@thinking=high', undefined)).not.toBe(
      poolKey('a', { apiId: 'api-a', level: 'high' })
    );
  });

  it('stops the child of an alias when its thinking level changes: one child per alias', async () => {
    const h = makePool();
    try {
      const first = await h.pool.get('devstral-small');
      const second = await h.pool.get('devstral-small', {
        apiId: 'devstral-small-latest',
        level: 'high',
      });
      expect(second).not.toBe(first);
      await tick();
      await tick();
      expect(first.alive).toBe(false);
      expect(second.alive).toBe(true);
    } finally {
      await h.pool.dispose();
    }
  });
});

describe('release review: child lifecycle never leaves a vibe-acp running (AGENTS.md §15)', () => {
  it('a child error after startup kills the child, not only marks the process dead', async () => {
    const fake = makeFakeSpawn();
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-child-error-'));
    const proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir,
      spawnChild: fake.spawnChild,
      logFileBase: 'child-error',
    });
    fake.children[0].emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(fake.children[0].killedWith).toContain('SIGKILL');
    await proc.terminate('test done');
  });

  it('killLiveChildren SIGKILLs a child that was marked dead but is still running', async () => {
    const fake = makeFakeSpawn();
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-live-children-'));
    const proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir,
      spawnChild: fake.spawnChild,
      logFileBase: 'live-children',
    });
    const child = fake.children[0];
    // a child that ignores SIGTERM: the watchdog marks the process dead, but it lives on
    child.kill = (signal = 'SIGTERM'): boolean => {
      child.killedWith.push(signal);
      return true;
    };
    proc.killNow();
    killLiveChildren();
    expect(child.killedWith).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('the abort hook is dropped when the child exits, so a long-lived signal keeps no listener', async () => {
    const fake = makeFakeSpawn();
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-abort-listener-'));
    const abort = new AbortController();
    const removeSpy = vi.spyOn(abort.signal, 'removeEventListener');
    const proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd: CWD,
      abortWatchdogMs: 5_000,
      debug: false,
      logDir,
      spawnChild: fake.spawnChild,
      logFileBase: 'abort-listener',
      signal: abort.signal,
    });
    expect(removeSpy).not.toHaveBeenCalledWith('abort', expect.any(Function));
    await proc.terminate('test done');
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

describe('per-prompt active tool-call tracking (provider heartbeat gate)', () => {
  const toolCallScript = (withTerminalUpdate: boolean): PromptScript => {
    return async (params, agent) => {
      const sessionId = params.sessionId;
      await sendUpdate(agent, sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'mcp_pi.pi__echo',
        status: 'in_progress',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'mcp_pi.pi__echo' },
      });
      // a usage snapshot while the call is still running must not lose it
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
      if (withTerminalUpdate) {
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
        });
      }
      return { stopReason: 'end_turn' };
    };
  };

  it('keeps a tool call mappable across a usage update (permission identity, ADR-0006)', async () => {
    const h = makePool({ promptScript: toolCallScript(false) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      // no terminal update arrived: the id must still resolve for a late
      // permission request (previously the usage snapshot cleared it)
      expect(session.toolCallInfo('tc-1')).toBeDefined();
      expect(session.knownToolCallIds()).toEqual(['tc-1']);
    } finally {
      await h.pool.dispose();
    }
  });

  it('still drops the metadata once the terminal update arrives after a usage update', async () => {
    const h = makePool({ promptScript: toolCallScript(true) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      expect(session.toolCallInfo('tc-1')).toBeUndefined();
      expect(session.knownToolCallIds()).toEqual([]);
    } finally {
      await h.pool.dispose();
    }
  });

  it('scopes activity to the prompt: a settled prompt leaves no active call behind', async () => {
    const h = makePool({ promptScript: toolCallScript(false) });
    try {
      const proc = await h.pool.get('devstral-small');
      const session = await proc.newSession({ cwd: CWD, mcpServer: MCP_SERVER });
      await collect(session.prompt('go'));
      // the call never ended, but its prompt did: the next prompt must not
      // inherit it, or a later genuine model stall would be masked
      expect(session.hasActiveToolCalls()).toBe(false);
    } finally {
      await h.pool.dispose();
    }
  });
});
