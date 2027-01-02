// Unit tests for src/ask-vibe.ts (T6, ADR-0004): the AskVibe Pi tool. The ACP
// side runs against the shared in-process fake ACP agent
// (test/helpers/fake-acp-agent.ts, AGENTS.md §4: no real vibe-acp, no network
// beyond loopback); `pi` and the tool `ctx` (ui.select / hasUI) are minimal
// fakes capturing registrations and dialogs.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import type { BridgeConfig } from '../src/config.ts';
import { QUOTA_ERROR_PREFIX, AUTH_ERROR_HINT } from '../src/acp-client.ts';
import {
  ANSWER_TRUNCATE_AT,
  ASK_VIBE_TOOL_NAME,
  registerAskVibeTool,
  type AskVibeManager,
} from '../src/ask-vibe.ts';
import {
  PERMISSION_OPTION_ALLOW_ONCE,
  PERMISSION_OPTION_REJECT_ONCE,
  TOOL_CALL_META_TOOL_NAME,
  VIBE_ENV,
} from '../src/vibe-protocol.ts';
import {
  makeFakeSpawn,
  requestPermission,
  sendUpdate,
  type FakeAgent,
  type FakeBehavior,
  type FakeSpawnHarness,
  type PromptScript,
} from './helpers/fake-acp-agent.ts';

const CWD = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-askvibe-cwd-'));
const LOG_DIR = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-askvibe-logs-'));

const CONFIG: BridgeConfig = {
  vibeAcpPath: 'vibe-acp',
  providerName: 'mistral-bridge',
  askVibe: { enabled: true, defaultMode: 'ask', autoApprove: false },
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

// ------------------------------------------------------------------- fake pi

interface FakePi {
  pi: ExtensionAPI;
  tools: Array<{ name: string; definition: any }>;
  handlers: Map<string, (event: any, ctx: any) => unknown>;
}

function makeFakePi(): FakePi {
  const tools: FakePi['tools'] = [];
  const handlers: FakePi['handlers'] = new Map();
  const pi = {
    registerTool: (definition: any) => {
      tools.push({ name: definition.name, definition });
    },
    on: (event: string, handler: (event: any, ctx: any) => unknown) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, handlers };
}

interface FakeUi {
  ctx: ExtensionToolContext;
  selectCalls: Array<{ title: string; options: string[]; opts?: unknown }>;
  pick: (title: string, options: string[]) => Promise<string | undefined>;
}

function makeCtx(
  opts: {
    hasUI?: boolean;
    pick?: (options: string[], dialogOpts?: unknown) => string | undefined;
    /** When set, select hangs until the passed AbortSignal fires (simulates Pi dismissing the dialog on abort). */
    hangOnSignal?: boolean;
  } = {}
): FakeUi {
  const selectCalls: FakeUi['selectCalls'] = [];
  const pick = opts.pick ?? ((options: string[]): string | undefined => options[0]);
  const select = async (
    title: string,
    options: string[],
    dialogOpts?: { signal?: AbortSignal }
  ): Promise<string | undefined> => {
    selectCalls.push({ title, options, opts: dialogOpts });
    if (opts.hangOnSignal && dialogOpts?.signal) {
      return new Promise<string | undefined>((resolve) => {
        dialogOpts.signal!.addEventListener('abort', () => resolve(undefined), { once: true });
      });
    }
    return pick(options, dialogOpts);
  };
  const hasUI = opts.hasUI ?? false;
  const ctx = {
    hasUI,
    ui: {
      select,
      confirm: async () => false,
      input: async () => undefined,
      notify: () => undefined,
    },
    cwd: CWD,
  } as unknown as ExtensionToolContext;
  return { ctx, selectCalls, pick: async (_t, options) => pick(options) };
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

// ------------------------------------------------------------------- harness

interface Harness {
  fake: FakeSpawnHarness;
  manager: AskVibeManager;
  fakePi: FakePi;
  anomalies: string[];
}

function makeHarness(behavior: FakeBehavior = {}, config: BridgeConfig = CONFIG): Harness {
  const fake = makeFakeSpawn(behavior);
  const anomalies: string[] = [];
  const fakePi = makeFakePi();
  const manager = registerAskVibeTool(fakePi.pi, config, {
    cwd: CWD,
    spawnChild: fake.spawnChild,
    logDir: LOG_DIR,
    onAnomaly: (event) => anomalies.push(event.message),
  });
  return { fake, manager, fakePi, anomalies };
}

interface ExecHooks {
  signal?: AbortSignal | undefined;
  onUpdate?: ((partial: any) => void) | undefined;
  ctx?: ExtensionToolContext;
}

async function execAsk(
  h: Harness,
  params: { question: string; mode?: 'ask' | 'plan' | 'edit' },
  hooks: ExecHooks = {}
): Promise<any> {
  const tool = h.fakePi.tools.find((t) => t.name === ASK_VIBE_TOOL_NAME);
  if (!tool) throw new Error(`${ASK_VIBE_TOOL_NAME} was not registered`);
  return tool.definition.execute(
    'call-1',
    params,
    hooks.signal,
    hooks.onUpdate,
    hooks.ctx ?? makeCtx().ctx
  );
}

/** A fake turn that streams one text chunk and ends. */
const answerScript = (text: string): PromptScript => {
  return async (params, agent) => {
    await sendUpdate(agent, params.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    });
    return { stopReason: 'end_turn' };
  };
};

const recorded = (h: Harness, method: string): any[] =>
  h.fake.agents.flatMap((a) => a.recorded.filter((r) => r.method === method));

// --------------------------------------------------------------------- tests

describe('ask_vibe tool registration + basic ask (ADR-0004)', () => {
  it('registers the ask_vibe tool and answers the question on a fresh ephemeral ACP session (set_mode ask, no MCP server, session closed after)', async () => {
    const h = makeHarness({ promptScript: answerScript('The answer is 4.') });
    try {
      expect(h.fakePi.tools.map((t) => t.name)).toEqual([ASK_VIBE_TOOL_NAME]);
      expect(ASK_VIBE_TOOL_NAME).toBe('ask_vibe');

      const result = await execAsk(h, { question: 'What is 2+2?' });
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([{ type: 'text', text: 'The answer is 4.' }]);
      expect(result.details).toMatchObject({ mode: 'ask', vibeModeId: 'ask', answerLength: 16 });

      // the AskVibe child serves NO Pi tools and runs on Vibe's default model:
      // no VIBE_MCP_SERVERS / VIBE_ENABLED_TOOLS / VIBE_ACTIVE_MODEL, and the
      // process-level auto-approve bypass stays OFF (AGENTS.md §15)
      const env = h.fake.spawns[0].env;
      expect('VIBE_MCP_SERVERS' in env).toBe(false);
      expect(VIBE_ENV.ENABLED_TOOLS in env).toBe(false);
      expect(VIBE_ENV.ACTIVE_MODEL in env).toBe(false);
      expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe('false');
      expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe('ask');

      const newReq = recorded(h, 'session/new')[0];
      expect(newReq.params.mcpServers).toEqual([]);
      expect(newReq.params.cwd).toBe(CWD);
      // mode set via session/set_mode before the prompt
      const setMode = recorded(h, 'session/set_mode')[0];
      expect(setMode.params).toEqual({ sessionId: 'sess-1', modeId: 'ask' });
      const order = h.fake.agents[0].recorded.map((r) => r.method);
      expect(order.indexOf('session/set_mode')).toBeLessThan(order.indexOf('session/prompt'));
      // the question is the prompt, verbatim, on a FRESH session
      const promptReq = recorded(h, 'session/prompt')[0];
      expect(promptReq.params.sessionId).toBe('sess-1');
      expect(promptReq.params.prompt).toEqual([{ type: 'text', text: 'What is 2+2?' }]);
      // the ephemeral session is closed after the answer (process stays alive)
      expect(recorded(h, 'session/close').map((r) => r.params)).toEqual([{ sessionId: 'sess-1' }]);
      expect(h.fake.children[0].killedWith).toEqual([]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('maps the mode param via session/set_mode (edit → accept-edits; plan is unavailable on 3.1.4 → falls back to ask) and uses askVibe.defaultMode from config when omitted', async () => {
    const h = makeHarness({ promptScript: answerScript('ok') });
    const h2 = makeHarness(
      { promptScript: answerScript('ok') },
      {
        ...CONFIG,
        askVibe: { enabled: true, defaultMode: 'plan', autoApprove: false },
      }
    );
    try {
      const r1 = await execAsk(h, { question: 'q1', mode: 'plan' });
      await execAsk(h, { question: 'q2', mode: 'edit' });
      await execAsk(h, { question: 'q3' }); // default 'ask' from CONFIG
      const r4 = await execAsk(h2, { question: 'q4' }); // default 'plan' from config
      // the fake advertises ask + accept-edits only (3.1.4 reality): plan
      // falls back to ask and is recorded as such — never reported as set
      const modes = recorded(h, 'session/set_mode').map((r) => r.params.modeId);
      expect(modes).toEqual(['ask', 'accept-edits', 'ask']);
      expect(r1.details.vibeModeId).toBe('ask');
      expect(r1.details.modeNote).toMatch(/plan/);
      expect(recorded(h2, 'session/set_mode').map((r) => r.params.modeId)).toEqual(['ask']);
      expect(r4.details.vibeModeId).toBe('ask');
    } finally {
      await h.manager.dispose();
      await h2.manager.dispose();
    }
  });

  it('mode fallback: requesting plan against a session advertising only ask/accept-edits sets ask and records the effective mode in details (plan is gone since vibe-acp 3.0.0)', async () => {
    // the fake advertises exactly ask + accept-edits (no plan — 3.1.4 reality)
    const h = makeHarness({ promptScript: answerScript('ok') });
    try {
      const result = await execAsk(h, { question: 'q', mode: 'plan' });
      const setMode = recorded(h, 'session/set_mode');
      expect(setMode).toHaveLength(1);
      expect(setMode[0].params.modeId).toBe('ask'); // NOT plan — never report an unset mode
      expect(result.isError).toBeUndefined();
      expect(result.details.mode).toBe('plan'); // requested mode preserved
      expect(result.details.vibeModeId).toBe('ask'); // the effective mode actually set
      expect(result.details.modeNote).toMatch(/plan/);
      expect(result.details.modeNote).toMatch(/ask/);
      // the warning is constant text (ADR-0013): no mode ids, only details.modeNote carries them
      expect(h.anomalies.some((m) => /mode/.test(m))).toBe(true);
      expect(h.anomalies.some((m) => /plan|"ask"|accept-edits/.test(m))).toBe(false);
    } finally {
      await h.manager.dispose();
    }
  });

  it('mode fallback: edit falls back to ask when accept-edits is not advertised', async () => {
    const h = makeHarness({
      promptScript: answerScript('ok'),
      availableModes: [{ id: 'ask', name: 'Ask' }],
    });
    try {
      const result = await execAsk(h, { question: 'q', mode: 'edit' });
      expect(recorded(h, 'session/set_mode')[0].params.modeId).toBe('ask');
      expect(result.details.vibeModeId).toBe('ask');
      expect(result.details.modeNote).toMatch(/accept-edits/);
    } finally {
      await h.manager.dispose();
    }
  });

  it('mode resolution: a session advertising NO modes keeps the process default (no set_mode call) and notes it', async () => {
    const h = makeHarness({ promptScript: answerScript('ok'), availableModes: [] });
    try {
      const result = await execAsk(h, { question: 'q', mode: 'plan' });
      expect(recorded(h, 'session/set_mode')).toHaveLength(0);
      expect(result.details.vibeModeId).toBe('ask'); // the session's currentModeId
      expect(result.details.modeNote).toMatch(/process default|availableModes/i);
    } finally {
      await h.manager.dispose();
    }
  });

  it('mode resolution: without a modes field, the mode config option supplies current/available modes (edit → ask fallback)', async () => {
    const h = makeHarness({ promptScript: answerScript('ok'), omitModes: true });
    try {
      const result = await execAsk(h, { question: 'q', mode: 'edit' });
      // the fake's mode config option advertises only 'ask'
      expect(recorded(h, 'session/set_mode')[0].params.modeId).toBe('ask');
      expect(result.details.vibeModeId).toBe('ask');
    } finally {
      await h.manager.dispose();
    }
  });

  it('uses a FRESH ACP session per call but reuses the pooled vibe-acp process (ADR-0007)', async () => {
    const h = makeHarness({ promptScript: answerScript('again') });
    try {
      await execAsk(h, { question: 'first' });
      await execAsk(h, { question: 'second' });
      expect(h.fake.children).toHaveLength(1); // one process, pooled
      expect(recorded(h, 'session/new')).toHaveLength(2);
      expect(recorded(h, 'session/close')).toHaveLength(2);
      const sessionIds = recorded(h, 'session/prompt').map((r) => r.params.sessionId);
      expect(new Set(sessionIds).size).toBe(2); // distinct ephemeral sessions
      expect(h.fake.children[0].killedWith).toEqual([]); // still alive
    } finally {
      await h.manager.dispose();
    }
  });

  it('dispose() kills the pooled child and later calls fail with an error result (no orphan, AGENTS.md §15)', async () => {
    const h = makeHarness({ promptScript: answerScript('ok') });
    await execAsk(h, { question: 'q' });
    await h.manager.dispose();
    expect(h.fake.children[0].killedWith.length).toBeGreaterThan(0);
    const result = await execAsk(h, { question: 'after dispose' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/disposed/);
  });
});

describe('ask_vibe answer formatting', () => {
  it('truncates a long answer at ANSWER_TRUNCATE_AT with a marker and records it in details', async () => {
    const long = 'x'.repeat(ANSWER_TRUNCATE_AT + 5_000);
    const h = makeHarness({ promptScript: answerScript(long) });
    try {
      expect(ANSWER_TRUNCATE_AT).toBe(20_000);
      const result = await execAsk(h, { question: 'long please' });
      const text = result.content[0].text;
      expect(text.length).toBeLessThan(long.length);
      expect(text).toContain('truncated');
      expect(text).toContain(String(ANSWER_TRUNCATE_AT));
      expect(text).toContain(`— full answer was ${long.length} chars]`);
      expect(text.startsWith('x'.repeat(1_000))).toBe(true);
      expect(result.details.truncated).toBe(true);
      expect(result.details.answerLength).toBe(long.length);
    } finally {
      await h.manager.dispose();
    }
  });

  it('lists the files Vibe touched (from tool-call locations) and streams progress via onUpdate', async () => {
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'write_file',
        status: 'in_progress',
        rawInput: { file_path: '/tmp/changed.ts', content: '...' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.write' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'I changed the file.' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const updates: any[] = [];
      const result = await execAsk(
        h,
        { question: 'edit it' },
        { onUpdate: (p) => updates.push(p) }
      );
      expect(updates.length).toBeGreaterThan(0);
      // progress carried the tool call (builtin, mapped via mapAllToolCalls)
      expect(updates.some((u) => u.details?.lastTool === 'write_file')).toBe(true);
      // final result: answer + changed-files summary (ADR-0004)
      expect(result.content[0].text).toContain('I changed the file.');
      expect(result.content[0].text).toContain('/tmp/changed.ts');
      expect(result.details.filesTouched).toEqual(['/tmp/changed.ts']);
    } finally {
      await h.manager.dispose();
    }
  });
});

describe('ask_vibe error mapping (same as provider mode)', () => {
  it('session/set_mode failure → error result with the set_mode hint AND the ephemeral session is still closed (no leaked session)', async () => {
    const h = makeHarness({
      promptScript: answerScript('ok'),
      failSetMode: 'fake set_mode failure',
    });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/session\/set_mode/);
      expect(result.content[0].text).toMatch(/fake set_mode failure/);
      expect(result.details.error).toBe('protocol');
      expect(recorded(h, 'session/prompt')).toHaveLength(0); // never prompted
      // the ephemeral session must NOT leak on a set_mode failure
      expect(recorded(h, 'session/close').map((r) => r.params)).toEqual([{ sessionId: 'sess-1' }]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('surfaces quota errors with the stable prefix as an error result', async () => {
    const h = makeHarness({
      promptScript: async () => {
        throw new acp.RequestError(-32000, 'HTTP 429: Mistral quota exceeded, retry later');
      },
    });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(QUOTA_ERROR_PREFIX);
      expect(recorded(h, 'session/close')).toHaveLength(1); // session still closed
    } finally {
      await h.manager.dispose();
    }
  });

  it('surfaces auth errors with the vibe-acp --setup hint', async () => {
    const h = makeHarness({
      promptScript: async () => {
        throw acp.RequestError.authRequired('not signed in');
      },
    });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(AUTH_ERROR_HINT);
    } finally {
      await h.manager.dispose();
    }
  });

  it('abort mid-ask → session/cancel, error result, session closed', async () => {
    let resolvePrompt!: (r: acp.PromptResponse) => void;
    const script: PromptScript = () =>
      new Promise<acp.PromptResponse>((resolve) => {
        resolvePrompt = resolve;
      });
    const h = makeHarness({
      promptScript: script,
      onCancel: () => resolvePrompt({ stopReason: 'cancelled' }),
    });
    try {
      const controller = new AbortController();
      const promise = execAsk(h, { question: 'work on it' }, { signal: controller.signal });
      await waitFor(() => recorded(h, 'session/prompt').length === 1, 'prompt sent');
      controller.abort();
      const result = await promise;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/abort/i);
      expect(recorded(h, 'session/cancel')).toHaveLength(1);
      expect(recorded(h, 'session/close')).toHaveLength(1); // no leaked session
    } finally {
      await h.manager.dispose();
    }
  });
});

describe('ask_vibe abort result', () => {
  const NOTICE = 'ask_vibe aborted — session/cancel was sent to vibe-acp.';
  const FILES = 'Files touched by Vibe:\n- /tmp/changed.ts';

  /**
   * How the fake ends the turn after `session/cancel`: answers `cancelled`,
   * never answers, exits, or fails `session/prompt` with an error.
   */
  type CancelOutcome = 'cancelled' | 'hang' | 'exit' | 'error';

  /**
   * Starts an ask whose turn writes `touched` and streams `streamed` (each if
   * any) and then hangs, and aborts it.
   */
  async function abortAfter(
    streamed: string,
    {
      touched = '',
      onCancel = 'cancelled' as CancelOutcome,
      config = CONFIG,
    }: { touched?: string; onCancel?: CancelOutcome; config?: BridgeConfig } = {}
  ): Promise<any> {
    let resolvePrompt!: (r: acp.PromptResponse) => void;
    let rejectPrompt!: (error: Error) => void;
    const script: PromptScript = async (params, agent) => {
      const response = new Promise<acp.PromptResponse>((resolve, reject) => {
        resolvePrompt = resolve;
        rejectPrompt = reject;
      });
      if (touched) {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 't1',
          title: 'write_file',
          status: 'in_progress',
          rawInput: { file_path: touched, content: '...' },
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.write' },
        });
      }
      if (streamed) {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: streamed },
        });
      }
      return response;
    };
    const h: Harness = makeHarness(
      {
        promptScript: script,
        onCancel: () => {
          if (onCancel === 'cancelled') resolvePrompt({ stopReason: 'cancelled' });
          if (onCancel === 'exit') h.fake.children[0].crash();
          if (onCancel === 'error') rejectPrompt(new acp.RequestError(-32603, 'turn torn down'));
        },
      },
      config
    );
    try {
      const controller = new AbortController();
      const updates: unknown[] = [];
      const promise = execAsk(
        h,
        { question: 'work on it' },
        { signal: controller.signal, onUpdate: (p) => updates.push(p) }
      );
      const expectedUpdates = [touched, streamed].filter(Boolean).length;
      await waitFor(
        () => recorded(h, 'session/prompt').length === 1 && updates.length >= expectedUpdates,
        'prompt sent and updates received'
      );
      controller.abort();
      return await promise;
    } finally {
      await h.manager.dispose();
    }
  }

  it('returns the partial answer streamed before the cancel', async () => {
    const result = await abortAfter('Half of the answer');
    expect(result.content).toEqual([
      { type: 'text', text: `${NOTICE}\n\nPartial answer:\n\nHalf of the answer` },
    ]);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      error: 'aborted',
      stopReason: 'cancelled',
      answerLength: 18,
      truncated: false,
    });
  });

  it('does not promise a partial answer when nothing was streamed', async () => {
    const result = await abortAfter('');
    expect(result.content).toEqual([{ type: 'text', text: NOTICE }]);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ error: 'aborted', answerLength: 0, truncated: false });
  });

  it('lists the touched files after the partial answer', async () => {
    const result = await abortAfter('Half of the answer', { touched: '/tmp/changed.ts' });
    expect(result.content).toEqual([
      {
        type: 'text',
        text: `${NOTICE}\n\nPartial answer:\n\nHalf of the answer\n\n${FILES}`,
      },
    ]);
    expect(result.details.filesTouched).toEqual(['/tmp/changed.ts']);
  });

  it('lists the touched files without a partial-answer heading when nothing was streamed', async () => {
    const result = await abortAfter('', { touched: '/tmp/changed.ts' });
    expect(result.content).toEqual([{ type: 'text', text: `${NOTICE}\n\n${FILES}` }]);
    expect(result.details).toMatchObject({ error: 'aborted', answerLength: 0, truncated: false });
  });

  it('truncates a long partial answer like a complete one', async () => {
    const long = 'x'.repeat(ANSWER_TRUNCATE_AT + 5_000);
    const result = await abortAfter(long);
    const text = result.content[0].text;
    expect(text).toContain(
      `… [ask_vibe: answer truncated at ${ANSWER_TRUNCATE_AT} chars — partial answer was ${long.length} chars]`
    );
    expect(text).not.toContain('x'.repeat(ANSWER_TRUNCATE_AT + 1));
    expect(result.details).toMatchObject({ truncated: true, answerLength: long.length });
  });

  it('returns the partial answer when the cancel hangs and the abort watchdog fails the prompt', async () => {
    const result = await abortAfter('Half of the answer', {
      onCancel: 'hang',
      config: { ...CONFIG, abortWatchdogMs: 50 },
    });
    const text = result.content[0].text;
    expect(text).toMatch(/^session\/cancel did not resolve within 50 ms/);
    expect(text.endsWith('\n\nPartial answer:\n\nHalf of the answer')).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ error: 'aborted', truncated: false });
  });

  it.each([
    { onCancel: 'exit' as const, kind: 'crashed', notice: /^vibe-acp .*exited/ },
    { onCancel: 'error' as const, kind: 'protocol', notice: /^turn torn down/ },
  ])(
    'keeps the partial answer when Vibe ends an aborted turn with a $kind error',
    async ({ onCancel, kind, notice }) => {
      const result = await abortAfter('Half of the answer', {
        touched: '/tmp/changed.ts',
        onCancel,
      });
      const text = result.content[0].text;
      expect(text).toMatch(notice);
      expect(text.endsWith(`\n\nPartial answer:\n\nHalf of the answer\n\n${FILES}`)).toBe(true);
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ error: kind });
    }
  );

  it('leaves an error without a user abort unchanged, even after streamed text and a touched file', async () => {
    const h = makeHarness({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Half of the answer' },
        });
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-touched',
          title: 'write_file',
          status: 'in_progress',
          rawInput: { file_path: '/tmp/changed.ts', content: '...' },
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.write' },
        });
        throw new acp.RequestError(-32603, 'turn torn down');
      },
    });
    try {
      const result = await execAsk(h, { question: 'q' }, { signal: new AbortController().signal });
      expect(result.details).toMatchObject({ error: 'protocol', answerLength: 18 });
      expect(result.details.filesTouched).toEqual(['/tmp/changed.ts']);
      expect(result.content).toEqual([{ type: 'text', text: 'turn torn down' }]);
      expect(result.isError).toBe(true);
    } finally {
      await h.manager.dispose();
    }
  });
});

describe('ask_vibe permission bridge (ADR-0004: UI select, headless reject, autoApprove opt-in)', () => {
  const permissionScript: PromptScript = async (params, agent, fake) => {
    await sendUpdate(agent, params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'write_file',
      status: 'pending',
      rawInput: { file_path: '/tmp/secret.ts', command: 'rm -rf /' },
      _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.write' },
    });
    await requestPermission(fake, params.sessionId, 'tc-1');
    return { stopReason: 'end_turn' };
  };

  it('with a UI: shows Vibe’s options via ctx.ui.select (title + preview) and answers the picked option', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const ui = makeCtx({
        hasUI: true,
        pick: (options) => options.find((o) => o === 'Allow once'),
      });
      const result = await execAsk(h, { question: 'do it' }, { ctx: ui.ctx });
      expect(result.isError).toBeUndefined();
      // the dialog showed Vibe's option labels (persisting ones suffixed) plus title/preview
      expect(ui.selectCalls).toHaveLength(1);
      expect(ui.selectCalls[0].options).toEqual([
        'Allow once',
        'Allow always (this Pi session)',
        'Allow always (this Pi session) (2)',
        'Reject once',
      ]);
      expect(ui.selectCalls[0].title).toContain('write_file');
      expect(ui.selectCalls[0].title).toContain('/tmp/secret.ts');
      const decision = h.fake.agents[0].permissionRequests[0]?.response;
      expect(decision).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      });
    } finally {
      await h.manager.dispose();
    }
  });

  it('with a UI: picking "Allow always" is remembered for this Pi session — answered allow_once to Vibe, never persisted, no second dialog for the same tool (ADR-0028)', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const ui = makeCtx({ hasUI: true, pick: (options) => options[1] }); // 'Allow always (this Pi session)'
      await execAsk(h, { question: 'do it' }, { ctx: ui.ctx });
      await execAsk(h, { question: 'again' }, { ctx: ui.ctx });
      const requests = h.fake.agents[0].permissionRequests;
      expect(requests).toHaveLength(2);
      // Vibe never receives a persisting option: the grant lives in the bridge
      for (const r of requests) {
        expect(r.response).toEqual({
          outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
        });
      }
      // the user was asked once; the second request was answered from the grant
      expect(ui.selectCalls).toHaveLength(1);
      // an explicit choice is not an anomaly
      expect(h.anomalies.some((m) => m.includes('downgrad'))).toBe(false);
    } finally {
      await h.manager.dispose();
    }
  });

  it('a session grant covers only the tool it was given for, and ends with the Pi session (openSession)', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const ui = makeCtx({ hasUI: true, pick: (options) => options[1] });
      await execAsk(h, { question: 'do it' }, { ctx: ui.ctx });
      expect(ui.selectCalls).toHaveLength(1);

      // a new Pi session forgets the grant: the dialog comes back
      await h.manager.openSession();
      await execAsk(h, { question: 'do it' }, { ctx: ui.ctx });
      expect(ui.selectCalls).toHaveLength(2);
    } finally {
      await h.manager.dispose();
    }
  });

  it('a one-time choice ("Allow once") grants nothing: the next request asks again', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const ui = makeCtx({ hasUI: true, pick: (options) => options[0] });
      await execAsk(h, { question: 'one' }, { ctx: ui.ctx });
      await execAsk(h, { question: 'two' }, { ctx: ui.ctx });
      expect(ui.selectCalls).toHaveLength(2);
    } finally {
      await h.manager.dispose();
    }
  });

  it('a session grant is not used without a UI: headless requests are still rejected (ADR-0004)', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const ui = makeCtx({ hasUI: true, pick: (options) => options[1] });
      await execAsk(h, { question: 'do it' }, { ctx: ui.ctx });
      await execAsk(h, { question: 'headless' }, { ctx: makeCtx({ hasUI: false }).ctx });
      expect(h.fake.agents[0].permissionRequests[1]?.response).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      });
    } finally {
      await h.manager.dispose();
    }
  });

  it('abort during the permission dialog: the call signal is passed to ctx.ui.select (Pi 1.6.0 ExtensionUIDialogOptions) and the request is answered reject_once — never left pending', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const controller = new AbortController();
      const ui = makeCtx({ hasUI: true, hangOnSignal: true }); // dialog only resolves when aborted
      const resultPromise = execAsk(
        h,
        { question: 'do it' },
        { ctx: ui.ctx, signal: controller.signal }
      );
      await waitFor(() => ui.selectCalls.length === 1, 'permission dialog shown');
      controller.abort();
      await resultPromise;
      // the dialog received the call's AbortSignal, so it can never outlive the call
      expect(ui.selectCalls[0].opts).toMatchObject({ signal: controller.signal });
      // dismissed BY ABORT → reject_once per ADR-0006 (user dismiss → cancelled)
      expect(h.fake.agents[0].permissionRequests[0]?.response).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      });
      expect(recorded(h, 'session/close')).toHaveLength(1); // session still closed
    } finally {
      await h.manager.dispose();
    }
  });

  it('with a UI: dismissing the dialog answers cancelled (never left pending)', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const ui = makeCtx({ hasUI: true, pick: () => undefined });
      await execAsk(h, { question: 'do it' }, { ctx: ui.ctx });
      const decision = h.fake.agents[0].permissionRequests[0]?.response;
      expect(decision).toEqual({ outcome: { outcome: 'cancelled' } });
    } finally {
      await h.manager.dispose();
    }
  });

  it('headless (no UI): the request is rejected (ADR-0004) — session/close still happens', async () => {
    const h = makeHarness({ promptScript: permissionScript });
    try {
      const result = await execAsk(
        h,
        { question: 'do it' },
        { ctx: makeCtx({ hasUI: false }).ctx }
      );
      expect(result.isError).toBeUndefined();
      const decision = h.fake.agents[0].permissionRequests[0]?.response;
      expect(decision).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      });
      expect(recorded(h, 'session/close')).toHaveLength(1);
    } finally {
      await h.manager.dispose();
    }
  });

  it('headless + askVibe.autoApprove=true (explicit opt-in): allow_once', async () => {
    const h = makeHarness(
      { promptScript: permissionScript },
      { ...CONFIG, askVibe: { enabled: true, defaultMode: 'ask', autoApprove: true } }
    );
    try {
      const result = await execAsk(
        h,
        { question: 'do it' },
        { ctx: makeCtx({ hasUI: false }).ctx }
      );
      expect(result.isError).toBeUndefined();
      const decision = h.fake.agents[0].permissionRequests[0]?.response;
      expect(decision).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      });
    } finally {
      await h.manager.dispose();
    }
  });
});

// ADR-0044: automatic AskVibe answers match exact optionIds, never the kind.
describe('ask_vibe automatic permission answers use exact option ids (ADR-0044)', () => {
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
  const allowAlways: acp.PermissionOption = {
    optionId: 'allow_always',
    name: 'Allow always',
    kind: 'allow_always',
  };
  const rejectOnce: acp.PermissionOption = {
    optionId: PERMISSION_OPTION_REJECT_ONCE,
    name: 'Deny',
    kind: 'reject_once',
  };
  const autoApproveConfig: BridgeConfig = {
    ...CONFIG,
    askVibe: { enabled: true, defaultMode: 'ask', autoApprove: true },
  };

  /** Each prompt sends one request for the same tool with the next option list. */
  const requestsScript = (...optionLists: acp.PermissionOption[][]): PromptScript => {
    let prompt = 0;
    return async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-exact',
        title: 'read_file',
        status: 'pending',
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'read_file' },
      });
      await requestPermissionWith(fake, params.sessionId, 'tc-exact', optionLists[prompt++]!);
      return { stopReason: 'end_turn' };
    };
  };

  const outcomes = (h: Harness) =>
    h.fake.agents[0].permissionRequests.map((r) => (r.response as any)?.outcome);

  it('headless autoApprove never selects the outside-workspace grant: reject_once', async () => {
    const h = makeHarness(
      { promptScript: requestsScript([allowOnceOutside, rejectOnce]) },
      autoApproveConfig
    );
    try {
      await execAsk(h, { question: 'q' }, { ctx: makeCtx({ hasUI: false }).ctx });
      expect(outcomes(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      ]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('headless autoApprove with neither allow_once nor reject_once offered: cancelled', async () => {
    const h = makeHarness({ promptScript: requestsScript([allowOnceOutside]) }, autoApproveConfig);
    try {
      await execAsk(h, { question: 'q' }, { ctx: makeCtx({ hasUI: false }).ctx });
      expect(outcomes(h)).toEqual([{ outcome: 'cancelled' }]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('headless autoApprove selects the exact allow_once even when the outside grant comes first', async () => {
    const h = makeHarness(
      { promptScript: requestsScript([allowOnceOutside, allowOnce, rejectOnce]) },
      autoApproveConfig
    );
    try {
      await execAsk(h, { question: 'q' }, { ctx: makeCtx({ hasUI: false }).ctx });
      expect(outcomes(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      ]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('headless rejection never selects a same-kind reject option: cancelled', async () => {
    const h = makeHarness({
      promptScript: requestsScript([
        { optionId: 'custom-reject', name: 'Deny', kind: 'reject_once' },
      ]),
    });
    try {
      await execAsk(h, { question: 'q' }, { ctx: makeCtx({ hasUI: false }).ctx });
      expect(outcomes(h)).toEqual([{ outcome: 'cancelled' }]);
    } finally {
      await h.manager.dispose();
    }
  });

  it.each([
    ['the outside-workspace option', 0, 'allow_once_outside_workspace'],
    ['Deny', 1, PERMISSION_OPTION_REJECT_ONCE],
  ])(
    'a session grant does not cover an outside-only request: the dialog is shown and picking %s is answered',
    async (_label, pickedIndex, optionId) => {
      const h = makeHarness({
        promptScript: requestsScript(
          [allowOnce, allowAlways, rejectOnce],
          [allowOnceOutside, rejectOnce]
        ),
      });
      try {
        let dialog = 0;
        // first dialog: 'Allow always' (grants the tool); second: the case under test
        const ui = makeCtx({
          hasUI: true,
          pick: (options) => options[dialog++ === 0 ? 1 : pickedIndex],
        });
        await execAsk(h, { question: 'grant' }, { ctx: ui.ctx });
        await execAsk(h, { question: 'outside' }, { ctx: ui.ctx });
        expect(outcomes(h)).toEqual([
          { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
          { outcome: 'selected', optionId },
        ]);
        expect(ui.selectCalls).toHaveLength(2);
        expect(ui.selectCalls[1].options).toEqual([allowOnceOutside.name, rejectOnce.name]);
      } finally {
        await h.manager.dispose();
      }
    }
  );

  it('a session grant still answers a request that offers allow_once without a dialog', async () => {
    const h = makeHarness({
      promptScript: requestsScript(
        [allowOnce, allowAlways, rejectOnce],
        [allowOnceOutside, allowOnce, rejectOnce]
      ),
    });
    try {
      const ui = makeCtx({ hasUI: true, pick: (options) => options[1] });
      await execAsk(h, { question: 'grant' }, { ctx: ui.ctx });
      await execAsk(h, { question: 'granted' }, { ctx: ui.ctx });
      expect(outcomes(h)).toEqual([
        { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
        { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      ]);
      expect(ui.selectCalls).toHaveLength(1);
    } finally {
      await h.manager.dispose();
    }
  });

  it('a persisting pick is never downgraded to the outside-workspace grant: cancelled', async () => {
    const h = makeHarness({
      promptScript: requestsScript([allowAlways, allowOnceOutside, rejectOnce]),
    });
    try {
      const ui = makeCtx({ hasUI: true, pick: (options) => options[0] });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(outcomes(h)).toEqual([{ outcome: 'cancelled' }]);
      expect(h.anomalies.some((m) => m.includes('no allow_once'))).toBe(true);
    } finally {
      await h.manager.dispose();
    }
  });

  it('an explicit UI pick of the outside-workspace option is answered unchanged', async () => {
    const h = makeHarness({ promptScript: requestsScript([allowOnceOutside, rejectOnce]) });
    try {
      const ui = makeCtx({ hasUI: true, pick: (options) => options[0] });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(outcomes(h)).toEqual([
        { outcome: 'selected', optionId: 'allow_once_outside_workspace' },
      ]);
    } finally {
      await h.manager.dispose();
    }
  });
});

// ------------------------------------------------- T6 slice 2b: edge branches

/** Sends a session/request_permission with custom options (pickOption kind-fallback etc.). */
async function requestPermissionWith(
  fake: FakeAgent,
  sessionId: string,
  toolCallId: string,
  options: acp.PermissionOption[]
): Promise<unknown> {
  const response = await fake.agentCtx!.request(acp.CLIENT_METHODS.session_request_permission, {
    sessionId,
    toolCall: { toolCallId },
    options,
  });
  fake.permissionRequests.push({ params: { sessionId, toolCallId }, response });
  return response;
}

describe('ask_vibe edge branches', () => {
  it('returns a placeholder when Vibe answers with no text, and caps onUpdate previews', async () => {
    const long = 'y'.repeat(ANSWER_TRUNCATE_AT + 100);
    const h = makeHarness({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: long },
        });
        return { stopReason: 'end_turn' };
      },
    });
    const hEmpty = makeHarness({ promptScript: async () => ({ stopReason: 'end_turn' }) });
    try {
      const updates: any[] = [];
      const result = await execAsk(h, { question: 'long' }, { onUpdate: (p) => updates.push(p) });
      expect(result.details.truncated).toBe(true);
      // every onUpdate preview is capped at ANSWER_TRUNCATE_AT
      for (const u of updates)
        expect(u.content[0].text.length).toBeLessThanOrEqual(ANSWER_TRUNCATE_AT);
      const empty = await execAsk(hEmpty, { question: 'nothing' });
      expect(empty.content[0].text).toBe('(vibe-acp returned no text answer)');
    } finally {
      await h.manager.dispose();
      await hEmpty.manager.dispose();
    }
  });

  it('permission dialog preview: no rawInput → title only; unknown keys → JSON fallback; long JSON capped', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'no-input-tool',
        status: 'pending',
      });
      await requestPermissionWith(fake, params.sessionId, 't1', [
        { optionId: PERMISSION_OPTION_ALLOW_ONCE, name: 'Allow once', kind: 'allow_once' },
        { optionId: PERMISSION_OPTION_REJECT_ONCE, name: 'Reject once', kind: 'reject_once' },
      ]);
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't2',
        title: 'json-tool',
        status: 'pending',
        rawInput: { some_weird_key: 'z'.repeat(500) },
      });
      await requestPermissionWith(fake, params.sessionId, 't2', [
        { optionId: PERMISSION_OPTION_ALLOW_ONCE, name: 'Allow once', kind: 'allow_once' },
        { optionId: PERMISSION_OPTION_REJECT_ONCE, name: 'Reject once', kind: 'reject_once' },
      ]);
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true, pick: (o) => o[0] });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls[0].title).toBe('no-input-tool'); // no preview appended
      expect(ui.selectCalls[1].title).toContain('json-tool');
      expect(ui.selectCalls[1].title).toContain('some_weird_key');
      expect(ui.selectCalls[1].title).toContain('…'); // JSON capped at 400 chars
      expect(ui.selectCalls[1].title.length).toBeLessThan(500);
    } finally {
      await h.manager.dispose();
    }
  });

  it('an explicit UI pick of a custom optionId is answered as picked (ADR-0044)', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'kind-tool',
        status: 'pending',
      });
      // optionIds deliberately NOT allow_once/reject_once
      await requestPermissionWith(fake, params.sessionId, 't1', [
        { optionId: 'custom-allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'custom-reject', name: 'Reject once', kind: 'reject_once' },
      ]);
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true, pick: (o) => o[0] });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(h.fake.agents[0].permissionRequests[0]?.response).toEqual({
        outcome: { outcome: 'selected', optionId: 'custom-allow' },
      });
    } finally {
      await h.manager.dispose();
    }
  });

  it('persisting permission detected by optionId prefix (allow_always*) even when kind says allow_once → answered allow_once, never answered verbatim', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 't',
        status: 'pending',
      });
      await requestPermissionWith(fake, params.sessionId, 't1', [
        { optionId: 'allow_always_custom', name: 'Allow always', kind: 'allow_once' },
        { optionId: PERMISSION_OPTION_ALLOW_ONCE, name: 'Allow once', kind: 'allow_once' },
        { optionId: PERMISSION_OPTION_REJECT_ONCE, name: 'Reject once', kind: 'reject_once' },
      ]);
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true, pick: (o) => o[0] }); // picks 'Allow always'
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(h.fake.agents[0].permissionRequests[0]?.response).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      });
      // an explicit choice, not an anomaly; no option id reaches a record
      expect(h.anomalies.some((m) => m.includes('allow_always_custom'))).toBe(false);
    } finally {
      await h.manager.dispose();
    }
  });

  it('headless with NO reject_once option answers cancelled (never pending); UI picking an unknown label → cancelled; allow_always without allow_once → cancelled + anomaly', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'only-always',
        status: 'pending',
      });
      await requestPermissionWith(fake, params.sessionId, 't1', [
        { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      ]);
      return { stopReason: 'end_turn' };
    };
    // headless, no reject option, autoApprove off → cancelled
    const h1 = makeHarness({ promptScript: script });
    // UI picking a label that is not in the list → cancelled
    const h2 = makeHarness({
      promptScript: async (params, agent, fake) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 't1',
          title: 't',
          status: 'pending',
        });
        await requestPermissionWith(fake, params.sessionId, 't1', [
          { optionId: PERMISSION_OPTION_ALLOW_ONCE, name: 'Allow once', kind: 'allow_once' },
          { optionId: PERMISSION_OPTION_REJECT_ONCE, name: 'Reject once', kind: 'reject_once' },
        ]);
        return { stopReason: 'end_turn' };
      },
    });
    // UI picking allow_always when NO allow_once option exists → cancelled + anomaly
    const h3 = makeHarness({ promptScript: script });
    try {
      await execAsk(h1, { question: 'q' }, { ctx: makeCtx({ hasUI: false }).ctx });
      expect(h1.fake.agents[0].permissionRequests[0]?.response).toEqual({
        outcome: { outcome: 'cancelled' },
      });

      const ui2 = makeCtx({ hasUI: true, pick: () => 'Not in the list' });
      await execAsk(h2, { question: 'q' }, { ctx: ui2.ctx });
      expect(h2.fake.agents[0].permissionRequests[0]?.response).toEqual({
        outcome: { outcome: 'cancelled' },
      });

      const ui3 = makeCtx({ hasUI: true, pick: (o) => o[0] });
      await execAsk(h3, { question: 'q' }, { ctx: ui3.ctx });
      expect(h3.fake.agents[0].permissionRequests[0]?.response).toEqual({
        outcome: { outcome: 'cancelled' },
      });
      expect(h3.anomalies.some((m) => m.includes('no allow_once'))).toBe(true);
    } finally {
      await h1.manager.dispose();
      await h2.manager.dispose();
      await h3.manager.dispose();
    }
  });

  it('an already-aborted signal cancels the prompt (session/cancel), returns an error result and closes the session', async () => {
    let resolvePrompt!: (r: acp.PromptResponse) => void;
    const script: PromptScript = () =>
      new Promise<acp.PromptResponse>((resolve) => {
        resolvePrompt = resolve;
      });
    const h = makeHarness({
      promptScript: script,
      onCancel: () => resolvePrompt({ stopReason: 'cancelled' }),
    });
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await execAsk(h, { question: 'q' }, { signal: controller.signal });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/abort/i);
      expect(recorded(h, 'session/cancel')).toHaveLength(1);
      expect(recorded(h, 'session/close')).toHaveLength(1);
    } finally {
      await h.manager.dispose();
    }
  });

  it('session_start disposes the old pool (child killed) and the next ask respawns; session_shutdown disposes the manager (isDisposed)', async () => {
    const h = makeHarness({ promptScript: answerScript('ok') });
    try {
      expect(h.manager.isDisposed).toBe(false);
      await execAsk(h, { question: 'one' });
      expect(h.fake.children).toHaveLength(1);
      // Pi session_start → fresh pool for the new Pi session
      const onStart = h.fakePi.handlers.get('session_start');
      expect(onStart).toBeDefined();
      await (onStart as (e: unknown, ctx: unknown) => unknown)({}, {});
      await waitFor(
        () => h.fake.children[0].killedWith.length > 0,
        'old child killed on session_start'
      );
      // next ask respawns a fresh process
      await execAsk(h, { question: 'two' });
      expect(h.fake.children).toHaveLength(2);
      // Pi session_shutdown → manager disposed
      const onShutdown = h.fakePi.handlers.get('session_shutdown');
      await (onShutdown as (e: unknown, ctx: unknown) => unknown)({}, {});
      await waitFor(() => h.manager.isDisposed, 'manager disposed');
      expect(h.fake.children[1].killedWith.length).toBeGreaterThan(0);
    } finally {
      await h.manager.dispose();
    }
  });

  it('ignores tool calls without a file_path in the changed-files list', async () => {
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'ls' }, // no file_path
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't2',
        title: 'read',
        status: 'in_progress', // no rawInput at all
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.details.filesTouched).toEqual([]);
      expect(result.content[0].text).not.toContain('Files touched');
      expect(result.content[0].text).toBe('done');
    } finally {
      await h.manager.dispose();
    }
  });
});

describe('ask_vibe rawInput wire keys (Vibe sends effect inputs by alias: filePath primary, file_path fallback)', () => {
  it('collects a read path sent with the camelCase wire key filePath into filesTouched and the answer', async () => {
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'read_file',
        status: 'in_progress',
        rawInput: { filePath: '/tmp/wire-read.ts' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'read it' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.details.filesTouched).toEqual(['/tmp/wire-read.ts']);
      expect(result.content[0].text).toContain('/tmp/wire-read.ts');
    } finally {
      await h.manager.dispose();
    }
  });

  it('shows the read path in the permission dialog preview when rawInput uses the wire key filePath', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-wire',
        title: 'read_file',
        status: 'pending',
        rawInput: { filePath: '/tmp/wire-secret.ts' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
      });
      await requestPermission(fake, params.sessionId, 'tc-wire');
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true, pick: (o) => o[0] });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls).toHaveLength(1);
      expect(ui.selectCalls[0].title).toContain('filePath: /tmp/wire-secret.ts');
    } finally {
      await h.manager.dispose();
    }
  });

  it('prefers the wire key filePath over file_path when both are present', async () => {
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'read_file',
        status: 'in_progress',
        rawInput: { filePath: '/tmp/primary.ts', file_path: '/tmp/legacy.ts' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.details.filesTouched).toEqual(['/tmp/primary.ts']);
    } finally {
      await h.manager.dispose();
    }
  });

  it('shows only one preview line when both filePath and file_path are present, labelled filePath', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-both',
        title: 'read_file',
        status: 'pending',
        rawInput: { filePath: '/tmp/primary.ts', file_path: '/tmp/legacy.ts' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
      });
      await requestPermission(fake, params.sessionId, 'tc-both');
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true, pick: (o) => o[0] });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls).toHaveLength(1);
      expect(ui.selectCalls[0].title).toContain('filePath: /tmp/primary.ts');
      expect(ui.selectCalls[0].title).not.toContain('file_path:');
      expect(ui.selectCalls[0].title).not.toContain('/tmp/legacy.ts');
    } finally {
      await h.manager.dispose();
    }
  });

  it('VERIFICATION: deduplicates the same path sent once as filePath and once as file_path in filesTouched', async () => {
    // Prediction: this should pass immediately — collectFilePath already dedup
    // via files.includes(filePath). This is a verification test, not red-first.
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'read_file',
        status: 'in_progress',
        rawInput: { filePath: '/tmp/same-path.ts' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't2',
        title: 'read_file',
        status: 'in_progress',
        rawInput: { file_path: '/tmp/same-path.ts' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.details.filesTouched).toEqual(['/tmp/same-path.ts']);
    } finally {
      await h.manager.dispose();
    }
  });

  it('keeps the file_path fallback and ignores tool calls with neither key', async () => {
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'write_file',
        status: 'in_progress',
        rawInput: { file_path: '/tmp/legacy-fallback.ts', content: '...' },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.write' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't2',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'ls' }, // neither filePath nor file_path
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 't3',
        title: 'read',
        status: 'in_progress',
        rawInput: { path: '/tmp/preview-only.ts' }, // 'path' is preview-only, never collected
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.details.filesTouched).toEqual(['/tmp/legacy-fallback.ts']);
      expect(result.content[0].text).toContain('/tmp/legacy-fallback.ts');
    } finally {
      await h.manager.dispose();
    }
  });
});

// ------------------------------------------- Sourcery review follow-ups (PR #153)
// Findings 5118952843 (control characters in displayed paths) and 5118952846
// (permission preview without cached tool-call info), plus the
// decision-invariance guard for the display sanitiser.

describe('ask_vibe review follow-ups: display sanitisation + preview fallback (Sourcery 5118952843/5118952846)', () => {
  // A requested path with an embedded newline, tab, carriage return, terminal
  // escape, DEL, a C1 control and U+2028 — the shape of Sourcery 5118952843.
  const maliciousPath = '/tmp/report.ts\nFAKE\tallow\rall\u001b[0m\u007f\u0085\u2028';
  const escapedPath = '/tmp/report.ts\\nFAKE\\tallow\\rall\\u001b[0m\\u007f\\u0085\\u2028';

  /** True when `s` contains a raw C0/C1 control character, DEL, U+2028 or U+2029. */
  const hasControlChars = (s: string): boolean =>
    Array.from(s).some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    });

  it('Sourcery 5118952843: a path with newline + terminal-control characters never reaches the permission preview or files-touched output unescaped', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-evil',
        title: 'read_file',
        status: 'pending',
        rawInput: { filePath: maliciousPath },
        _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
      });
      await requestPermission(fake, params.sessionId, 'tc-evil');
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true, pick: (o) => o[0] });
      const result = await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls).toHaveLength(1);
      const title = ui.selectCalls[0].title;
      // the raw path (real newline, tab, ESC, DEL, C1, U+2028) must not appear verbatim
      expect(title).not.toContain(maliciousPath);
      // the escaped form is displayed instead
      expect(title).toContain('filePath: ' + escapedPath);
      // no raw C0/C1/DEL/U+2028/U+2029 outside the preview's own separator newlines
      expect(hasControlChars(title.split('\n').join(''))).toBe(false);
      // no raw newline from the path: only the one preview separator remains
      expect(title.split('\n')).toHaveLength(2);
      // files-touched output in the answer text
      const text = result.content[0].text;
      expect(text).toContain('Files touched by Vibe:');
      expect(text).not.toContain(maliciousPath);
      expect(text).toContain('- ' + escapedPath);
      const filesSection = text.slice(text.indexOf('Files touched by Vibe:'));
      expect(hasControlChars(filesSection.split('\n').join(''))).toBe(false);
      expect(filesSection.split('\n')).toHaveLength(2);
    } finally {
      await h.manager.dispose();
    }
  });

  it('Sourcery 5118952846: a permission request without a preceding tool_call update shows the path from params.toolCall.rawInput', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      // NO tool_call update for these ids: the bridge has no cached info.
      await requestPermission(fake, params.sessionId, 'tc-nocache', {
        title: 'read_file',
        rawInput: { filePath: '/tmp/no-cache.ts' },
      });
      await requestPermission(fake, params.sessionId, 'tc-nocache-legacy', {
        title: 'read_file',
        rawInput: { file_path: '/tmp/no-cache-legacy.ts' },
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true, pick: (o) => o[0] });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls).toHaveLength(2);
      // filePath first, file_path fallback — the wire-key order of extractFilePath
      expect(ui.selectCalls[0].title).toContain('filePath: /tmp/no-cache.ts');
      expect(ui.selectCalls[1].title).toContain('file_path: /tmp/no-cache-legacy.ts');
      // the decision still works without cached info
      for (const r of h.fake.agents[0].permissionRequests) {
        expect(r.response).toEqual({
          outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
        });
      }
    } finally {
      await h.manager.dispose();
    }
  });

  it('decision invariance: the sanitised display keeps the raw path for logic and changes no allow/deny decision', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      for (const toolCallId of ['tc-evil-allow', 'tc-evil-reject']) {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: 'read_file',
          status: 'pending',
          rawInput: { filePath: maliciousPath },
          _meta: { [TOOL_CALL_META_TOOL_NAME]: 'file_system.read_file' },
        });
        await requestPermission(fake, params.sessionId, toolCallId);
      }
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      // first dialog: Allow once; second dialog: Reject once
      let dialog = 0;
      const ui = makeCtx({
        hasUI: true,
        pick: (o) => {
          dialog += 1;
          return dialog === 1 ? o[0] : o[o.length - 1];
        },
      });
      const result = await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      const requests = h.fake.agents[0].permissionRequests;
      expect(requests).toHaveLength(2);
      // the allow/deny decisions are exactly the user's picks — the display
      // sanitisation changed nothing
      expect(requests[0].response).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE },
      });
      expect(requests[1].response).toEqual({
        outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_REJECT_ONCE },
      });
      // the raw path is still what the logic sees: filesTouched keeps the RAW
      // value (collection and dedup decide on raw strings, never display text)
      expect(result.details.filesTouched).toEqual([maliciousPath]);
    } finally {
      await h.manager.dispose();
    }
  });

  // Newline, terminal escape and U+2028 in the other Vibe-controlled strings.
  const evil = 'x\nFAKE\u001b[2J\u2028y';
  const escaped = 'x\\nFAKE\\u001b[2J\\u2028y';

  it('escapes control characters in the permission dialog title, from the request and from the cached tool_call', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await requestPermission(fake, params.sessionId, 'tc-request-title', {
        title: `request ${evil}`,
      });
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-cached-title',
        title: `cached ${evil}`,
        status: 'pending',
      });
      await requestPermission(fake, params.sessionId, 'tc-cached-title');
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls.map((c) => c.title)).toEqual([
        `request ${escaped}`,
        `cached ${escaped}`,
      ]);
    } finally {
      await h.manager.dispose();
    }
  });

  const evilOptions: acp.PermissionOption[] = [
    { optionId: PERMISSION_OPTION_ALLOW_ONCE, name: `allow ${evil}`, kind: 'allow_once' },
    { optionId: 'allow_always', name: `always ${evil}`, kind: 'allow_always' },
    { optionId: PERMISSION_OPTION_REJECT_ONCE, name: `reject ${evil}`, kind: 'reject_once' },
  ];

  it('escapes control characters in the permission option labels', async () => {
    const script: PromptScript = async (params, _agent, fake) => {
      await requestPermission(fake, params.sessionId, 'tc-labels', {}, evilOptions);
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls[0].options).toEqual([
        `allow ${escaped}`,
        `always ${escaped} (this Pi session)`,
        `reject ${escaped}`,
      ]);
    } finally {
      await h.manager.dispose();
    }
  });

  it.each([
    { index: 0, optionId: PERMISSION_OPTION_ALLOW_ONCE },
    { index: 1, optionId: PERMISSION_OPTION_ALLOW_ONCE }, // persisting → allow_once (ADR-0028)
    { index: 2, optionId: PERMISSION_OPTION_REJECT_ONCE },
  ])(
    'picking shown label $index of options with control characters answers $optionId',
    async ({ index, optionId }) => {
      const script: PromptScript = async (params, _agent, fake) => {
        await requestPermission(fake, params.sessionId, 'tc-pick', {}, evilOptions);
        return { stopReason: 'end_turn' };
      };
      const h = makeHarness({ promptScript: script });
      try {
        const ui = makeCtx({ hasUI: true, pick: (o) => o[index] });
        await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
        expect(h.fake.agents[0].permissionRequests[0].response).toEqual({
          outcome: { outcome: 'selected', optionId },
        });
      } finally {
        await h.manager.dispose();
      }
    }
  );

  it('escapes control characters in details.lastTool of progress updates and the result', async () => {
    const script: PromptScript = async (params, agent) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-last',
        title: evil,
        status: 'pending',
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const updates: Array<string | undefined> = [];
      const result = await execAsk(
        h,
        { question: 'q' },
        { onUpdate: (partial) => updates.push(partial.details.lastTool) }
      );
      expect(updates).toEqual([escaped]);
      expect(result.details.lastTool).toBe(escaped);
    } finally {
      await h.manager.dispose();
    }
  });

  it('escapes control characters in the error text of a failed prompt', async () => {
    const h = makeHarness({
      promptScript: async () => {
        throw new acp.RequestError(-32603, evil);
      },
    });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: escaped }]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('escapes control characters in the error notice of an aborted call, but not in the partial answer', async () => {
    const controller = new AbortController();
    const h = makeHarness({
      promptScript: async (params, agent) => {
        await sendUpdate(agent, params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'line 1\nline 2' },
        });
        controller.abort();
        throw new acp.RequestError(-32603, evil);
      },
    });
    try {
      const result = await execAsk(h, { question: 'q' }, { signal: controller.signal });
      expect(result.content).toEqual([
        { type: 'text', text: `${escaped}\n\nPartial answer:\n\nline 1\nline 2` },
      ]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('escapes control characters in the error text of a failed session setup', async () => {
    const h = makeHarness({
      onSessionNew: async () => {
        throw new acp.RequestError(-32603, evil);
      },
    });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: escaped }]);
    } finally {
      await h.manager.dispose();
    }
  });

  it('escapes control characters in details.vibeModeId and details.modeNote', async () => {
    const h = makeHarness({
      promptScript: answerScript('ok'),
      availableModes: [],
      currentModeId: evil,
    });
    try {
      const result = await execAsk(h, { question: 'q' });
      expect(result.details.vibeModeId).toBe(escaped);
      expect(result.details.modeNote).toContain(`"${escaped}"`);
      expect(hasControlChars(result.details.modeNote)).toBe(false);
    } finally {
      await h.manager.dispose();
    }
  });

  it('escapes Unicode format characters (bidi, zero width, tag characters) in the preview', async () => {
    const script: PromptScript = async (params, _agent, fake) => {
      await requestPermission(fake, params.sessionId, 'tc-format', {
        title: 'run',
        rawInput: {
          command: 'ls \u202egnp.exe\u2066\u200b\u061c\u2060\ufeff\u{E0041}',
        },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls[0].title).toBe(
        'run\ncommand: ls \\u202egnp.exe\\u2066\\u200b\\u061c\\u2060\\ufeff\\u{e0041}'
      );
    } finally {
      await h.manager.dispose();
    }
  });

  it.each([
    { index: 0, shown: 'Run\\n', optionId: 'run-literal' },
    { index: 1, shown: 'Run\\n (2)', optionId: 'run-newline' },
    { index: 2, shown: 'Run\\n (2) (2)', optionId: 'run-suffixed' },
  ])(
    'labels that sanitise to the same text stay distinct: picking label $index answers $optionId',
    async ({ index, shown, optionId }) => {
      const options: acp.PermissionOption[] = [
        { optionId: 'run-literal', name: 'Run\\n', kind: 'allow_once' },
        { optionId: 'run-newline', name: 'Run\n', kind: 'reject_once' },
        // collides with the numbered label of the option before it
        { optionId: 'run-suffixed', name: 'Run\\n (2)', kind: 'reject_once' },
      ];
      const script: PromptScript = async (params, _agent, fake) => {
        await requestPermission(fake, params.sessionId, 'tc-same', {}, options);
        return { stopReason: 'end_turn' };
      };
      const h = makeHarness({ promptScript: script });
      try {
        const ui = makeCtx({ hasUI: true, pick: (o) => o[index] });
        await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
        expect(ui.selectCalls[0].options[index]).toBe(shown);
        expect(h.fake.agents[0].permissionRequests[0].response).toEqual({
          outcome: { outcome: 'selected', optionId },
        });
      } finally {
        await h.manager.dispose();
      }
    }
  );

  it('previews the request rawInput when the cached tool call has none', async () => {
    const script: PromptScript = async (params, agent, fake) => {
      await sendUpdate(agent, params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-no-input',
        title: 'read_file',
        status: 'pending',
      });
      await requestPermission(fake, params.sessionId, 'tc-no-input', {
        title: 'read_file',
        rawInput: { filePath: '/tmp/request-only.ts' },
      });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls[0].title).toBe('read_file\nfilePath: /tmp/request-only.ts');
    } finally {
      await h.manager.dispose();
    }
  });

  it.each([
    { field: 'command', rawInput: { command: 'a\u001bb' }, line: 'command: a\\u001bb' },
    { field: 'path', rawInput: { path: 'a\u001bb' }, line: 'path: a\\u001bb' },
    { field: 'pattern', rawInput: { pattern: 'a\u001bb' }, line: 'pattern: a\\u001bb' },
    { field: 'file_path', rawInput: { file_path: 'a\u001bb' }, line: 'file_path: a\\u001bb' },
    {
      field: 'JSON fallback',
      rawInput: { other: '\u007f\u0085\u2028' },
      line: '{"other":"\\u007f\\u0085\\u2028"}',
    },
  ])('escapes control characters in the $field preview', async ({ rawInput, line }) => {
    const script: PromptScript = async (params, _agent, fake) => {
      await requestPermission(fake, params.sessionId, 'tc-field', { title: 'run', rawInput });
      return { stopReason: 'end_turn' };
    };
    const h = makeHarness({ promptScript: script });
    try {
      const ui = makeCtx({ hasUI: true });
      await execAsk(h, { question: 'q' }, { ctx: ui.ctx });
      expect(ui.selectCalls[0].title).toBe(`run\n${line}`);
    } finally {
      await h.manager.dispose();
    }
  });
});
