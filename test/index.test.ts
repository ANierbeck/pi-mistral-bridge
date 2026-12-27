// Unit tests for src/index.ts (T5 slice C2): extension entry, model discovery
// from the ACP `model` config option (ADR-0005/0007) and lifecycle wiring.
// The ACP side is the shared in-process fake ACP agent (no real vibe-acp,
// AGENTS.md §4); `pi` is a minimal fake ExtensionAPI capturing registrations
// and event handlers.
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import {
  normalizeContext,
  type Api,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import type { BridgeConfig } from '../src/config.ts';
import {
  BRIDGE_API,
  bridgeExtension,
  createExtensionErrorSink,
  FALLBACK_CONTEXT_WINDOW,
  FALLBACK_MAX_TOKENS,
  registerMistralProvider,
  reservedProviderNames,
  wireExtension,
} from '../src/index.ts';
import { HEAD_TRUNCATED_MARKER, transcriptBudgetChars } from '../src/transcript.ts';
import { VIBE_ENV } from '../src/vibe-protocol.ts';
import { refreshOf } from './helpers/refresh-models.ts';
import {
  DEFAULT_MODEL_OPTIONS,
  makeFakeSpawn,
  type FakeSpawnHarness,
} from './helpers/fake-acp-agent.ts';

const CWD = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-index-cwd-'));
const LOG_DIR = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-index-logs-'));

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

const MODEL: Model<Api> = {
  id: 'devstral-small-latest',
  name: 'Devstral Small',
  api: BRIDGE_API,
  provider: 'mistral-bridge',
  baseUrl: 'vibe-acp',
  input: ['text'],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

// ------------------------------------------------------------------- fake pi

interface FakeCommand {
  description?: string | undefined;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

interface FakePi {
  pi: ExtensionAPI;
  registrations: Array<{ name: string; config: any }>;
  tools: Array<{ name: string; definition: any }>;
  commands: Map<string, FakeCommand>;
  handlers: Map<string, (event: any, ctx: any) => unknown>;
}

function makeFakePi(): FakePi {
  const registrations: FakePi['registrations'] = [];
  const tools: FakePi['tools'] = [];
  const commands: FakePi['commands'] = new Map();
  const handlers: FakePi['handlers'] = new Map();
  const pi = {
    registerProvider: (name: string, config: unknown) => {
      registrations.push({ name, config });
    },
    registerTool: (definition: any) => {
      tools.push({ name: definition.name, definition });
    },
    registerCommand: (name: string, options: FakeCommand) => {
      commands.set(name, options);
    },
    on: (event: string, handler: (event: any, ctx: any) => unknown) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  } as unknown as ExtensionAPI;
  return { pi, registrations, tools, commands, handlers };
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
): Promise<{ types: string[]; stopReason: string }> {
  const types: string[] = [];
  for await (const event of stream) types.push(event.type);
  const message = await stream.result();
  return { types, stopReason: message.stopReason };
}

function ctxOf(text: string): TranscriptContext {
  return normalizeContext({
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: text, timestamp: 1 }],
    tools: [],
  });
}

// --------------------------------------------------------------------- tests

describe('registerMistralProvider: model discovery + registration (ADR-0005/0007)', () => {
  it('discovers the model list from the session/new model config option (no hardcoded ids) and registers the provider with cost 0 models + streamSimple', async () => {
    const fake = makeFakeSpawn({
      // custom option list proves the registered models are derived, not literal
      modelOptions: [
        { value: 'alias-one', name: 'Model One', description: 'api-id-one' },
        { value: 'alias-two', name: 'Model Two', description: 'api-id-two' },
      ],
    });
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const provider = registerMistralProvider(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (e) => warns.push(e.message),
    });
    try {
      // ADR-0032: one registration at once, with no static list; the list is
      // delivered by the refreshModels callback of Pi's cache phase
      expect(registrations).toHaveLength(1);
      expect(fake.spawns).toHaveLength(0); // nothing is discovered before Pi asks
      const { name, config } = registrations[0];
      expect(name).toBe('mistral-bridge');
      expect(config.models).toBeUndefined();
      const models = await refreshOf(registrations);
      expect(warns).toEqual([]);
      // models come from the fake configOptions: id = API id (description), alias = value
      expect(models).toEqual([
        {
          id: 'api-id-one',
          name: 'Model One',
          input: ['text'],
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: FALLBACK_CONTEXT_WINDOW,
          maxTokens: FALLBACK_MAX_TOKENS,
        },
        {
          id: 'api-id-two',
          name: 'Model Two',
          input: ['text'],
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: FALLBACK_CONTEXT_WINDOW,
          maxTokens: FALLBACK_MAX_TOKENS,
        },
      ]);
      expect(typeof config.streamSimple).toBe('function');
      expect(config.api).toBe(BRIDGE_API);

      // the discovery process ran on Vibe's default model with no MCP server
      expect(fake.spawns).toHaveLength(1);
      expect(fake.spawns[0].env[VIBE_ENV.ACTIVE_MODEL]).toBeUndefined();
      expect('VIBE_MCP_SERVERS' in fake.spawns[0].env).toBe(false);
      const newReq = fake.agents[0].recorded.find((r) => r.method === 'session/new');
      expect(newReq?.params.mcpServers).toEqual([]);
      // ... and was terminated after reading the model option (no orphan)
      expect(fake.children[0].killedWith.length).toBeGreaterThan(0);

      // the alias map is wired: Pi model id (API id) → Vibe alias (pool key)
      expect(provider.modelAliasFor({ ...MODEL, id: 'api-id-one' })).toBe('alias-one');
    } finally {
      await provider.dispose();
    }
  });

  it('registers nothing and logs a clear message when discovery fails', async () => {
    const fake = makeFakeSpawn({ failInitialize: true });
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const provider = registerMistralProvider(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (e) => warns.push(e.message),
    });
    try {
      const models = await refreshOf(registrations);
      expect(models).toEqual([]); // nothing is served on failure (an empty list is not published)
      await waitFor(() => warns.length === 1, 'discovery failure warning');
      expect(warns[0]).toContain('model discovery failed');
      expect(warns[0]).toContain('vibe-acp --setup');
      // the failed child was killed, not orphaned (AGENTS.md §15)
      expect(fake.children[0].killedWith.length).toBeGreaterThan(0);
    } finally {
      await provider.dispose();
    }
  });

  it("refuses to shadow Pi's builtin mistral provider (AGENTS.md §6)", async () => {
    const fake = makeFakeSpawn();
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const provider = registerMistralProvider(
      pi,
      { ...CONFIG, providerName: 'mistral' },
      {
        cwd: CWD,
        spawnChild: fake.spawnChild,
        logDir: LOG_DIR,
        onWarn: (e) => warns.push(e.message),
      }
    );
    try {
      await waitFor(() => warns.length === 1, 'shadow warning');
      expect(registrations).toEqual([]);
      expect(warns[0]).toContain('mistral');
      expect(fake.spawns).toHaveLength(0); // no discovery process needed
    } finally {
      await provider.dispose();
    }
  });

  it('refuses any providerName colliding with a Pi builtin provider, not just mistral (AGENTS.md §6)', async () => {
    const fake = makeFakeSpawn();
    const { pi, registrations, commands } = makeFakePi();
    const warns: string[] = [];
    const provider = registerMistralProvider(
      pi,
      { ...CONFIG, providerName: 'anthropic' },
      {
        cwd: CWD,
        home: CWD,
        spawnChild: fake.spawnChild,
        logDir: LOG_DIR,
        onWarn: (e) => warns.push(e.message),
      }
    );
    try {
      await waitFor(() => warns.length === 1, 'collision warning');
      expect(registrations).toEqual([]); // nothing registered: no shadowing
      expect(warns[0]).toContain('anthropic');
      expect(warns[0]).toContain('collides with a Pi builtin provider name');
      // the commands name the same check: only builtin names are compared
      const notes: string[] = [];
      const ctx = {
        hasUI: true,
        ui: { notify: (text: string) => notes.push(text) },
      } as unknown as ExtensionCommandContext;
      for (const command of ['mistral-bridge.doctor', 'mistral-bridge.models']) {
        await commands.get(command)?.handler('', ctx);
      }
      expect(notes).toHaveLength(2);
      for (const note of notes) {
        expect(note).toContain('collides with a Pi builtin provider name');
      }
      expect(fake.spawns).toHaveLength(0); // no discovery process needed
    } finally {
      await provider.dispose();
    }
  });

  it('reservedProviderNames covers the Pi builtin catalog incl. mistral, but not the bridge default name', () => {
    const reserved = reservedProviderNames();
    expect(reserved.has('mistral')).toBe(true);
    expect(reserved.has('anthropic')).toBe(true);
    expect(reserved.has('openai')).toBe(true);
    expect(reserved.has('google')).toBe(true);
    expect(reserved.has('mistral-bridge')).toBe(false);
  });

  it('kills a hung discovery child after discoveryTimeoutMs and registers nothing', async () => {
    const fake = makeFakeSpawn({
      // initialize never answers: the discovery process hangs mid-handshake
      onInitialize: () => new Promise(() => {}),
    });
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const provider = registerMistralProvider(
      pi,
      { ...CONFIG, discoveryTimeoutMs: 120 },
      {
        cwd: CWD,
        spawnChild: fake.spawnChild,
        logDir: LOG_DIR,
        onWarn: (e) => warns.push(e.message),
      }
    );
    try {
      const models = await refreshOf(registrations);
      expect(models).toEqual([]); // nothing served on timeout
      await waitFor(() => warns.length === 1, 'discovery timeout warning', 5_000);
      expect(warns[0]).toContain('model discovery failed');
      // content-free (ADR-0013): the error class name, never the error text
      expect(warns[0]).toContain('(AcpClientError)');
      expect(warns[0]).not.toContain('timed out');
      // the hung child was killed by the timeout, not orphaned (AGENTS.md §15)
      expect(fake.children[0].killedWith.length).toBeGreaterThan(0);
    } finally {
      await provider.dispose();
    }
  });

  it('dispose() during discovery kills the discovery child and never calls registerProvider', async () => {
    const fake = makeFakeSpawn({
      onInitialize: () => new Promise(() => {}), // hangs until killed
    });
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const provider = registerMistralProvider(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (e) => warns.push(e.message),
    });
    try {
      void refreshOf(registrations); // Pi's cache phase starts the first discovery
      await waitFor(() => fake.spawns.length === 1, 'discovery child spawned');
      await provider.dispose(); // session_shutdown while discovery is in flight
      await waitFor(() => fake.children[0].killedWith.length > 0, 'discovery child killed', 5_000);
      await sleep(300); // let the aborted discovery reject and the catch handler run
      // the dispose-abort is an intentional shutdown, not a discovery failure:
      // no "model discovery failed" warning (see the quiet-shutdown test below)
      expect(warns.filter((m) => m.includes('model discovery failed'))).toEqual([]);
      expect(registrations).toHaveLength(1); // the disposed check held: no second registerProvider
    } finally {
      await provider.dispose();
    }
  });

  it('dispose() during the initial discovery is a quiet shutdown: no "model discovery failed" warning', async () => {
    const fake = makeFakeSpawn({
      onInitialize: () => new Promise(() => {}), // hangs until killed
    });
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const provider = registerMistralProvider(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (e) => warns.push(e.message),
    });
    try {
      void refreshOf(registrations); // Pi's cache phase starts the first discovery
      await waitFor(() => fake.spawns.length === 1, 'discovery child spawned');
      await provider.dispose(); // session_shutdown while discovery is in flight
      await waitFor(() => fake.children[0].killedWith.length > 0, 'discovery child killed', 5_000);
      await sleep(300); // let the aborted discovery reject and the catch handler run
      // The abort is the catalog's own dispose() — an intentional shutdown that
      // killed the child (AGENTS.md §15), not a discovery failure — so the
      // "model discovery failed" error must NOT be logged.
      expect(warns.filter((m) => m.includes('model discovery failed'))).toEqual([]);
      expect(registrations).toHaveLength(1); // no registration beyond the initial one
    } finally {
      await provider.dispose();
    }
  });
});

// ---------------------------------------------------- async factory (startup race)
//
// Pi awaits an async extension factory before session_start and before queued
// registerProvider calls are flushed (pi-coding-agent docs/extensions.md,
// "Async factory functions"). The factory's returned promise therefore must
// NOT resolve before the FIRST model discovery resolves — and must still
// resolve after `startupDiscoveryTimeoutMs` when the discovery never does.

describe('async extension factory: bounded await of the first model discovery', () => {
  it('the default export is an async factory, so Pi awaits the returned promise before session_start / registerProvider flush', async () => {
    const mod = await import('../src/index.ts');
    expect(typeof mod.default).toBe('function');
    // an async function returns a Promise — that is Pi's await point
    expect(mod.default.constructor.name).toBe('AsyncFunction');
  });

  it('the factory resolves at once and spawns nothing (ADR-0032); the first discovery waits inside Pi’s cache phase and is bounded there', async () => {
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const fake = makeFakeSpawn({ onInitialize: () => initGate }); // discovery gated on initialize
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const config: BridgeConfig = { ...CONFIG, discoveryTimeoutMs: 2_000 };
    const wired = await bridgeExtension(pi, config, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (e) => warns.push(e.message),
    });
    try {
      // the factory returned without a discovery: startup is not blocked on vibe-acp
      expect(fake.spawns).toHaveLength(0);
      expect(registrations).toHaveLength(1);

      let phaseSettled = false;
      const phase = refreshOf(registrations).then((models) => {
        phaseSettled = true;
        return models;
      });
      await waitFor(() => fake.spawns.length === 1, 'discovery child spawned');
      await sleep(100); // initialize still gated: the first discovery is unresolved
      expect(phaseSettled).toBe(false); // Pi's cache phase waits for it (bounded)
      releaseInit();
      const models = await phase;
      expect(models.map((m) => m.id)).toEqual(['devstral-small-latest', 'mistral-medium-3.5']);
      expect(registrations).toHaveLength(1); // delivered by the callback, no second registration
      expect(warns).toEqual([]);
    } finally {
      releaseInit(); // idempotent: a failing test must not hang on the gate
      await wired.provider.dispose();
    }
  });

  it('the cache phase DOES return after startupDiscoveryTimeoutMs when the discovery never resolves (quiet warning; the background discovery keeps running)', async () => {
    const fake = makeFakeSpawn({
      onInitialize: () => new Promise(() => {}), // hangs until killed
    });
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const config: BridgeConfig = {
      ...CONFIG,
      startupDiscoveryTimeoutMs: 150,
      discoveryTimeoutMs: 60_000,
    };
    const wired = await bridgeExtension(pi, config, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (e) => warns.push(e.message),
    });
    const start = Date.now();
    try {
      const models = await refreshOf(registrations);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(140);
      expect(elapsed).toBeLessThan(5_000);
      expect(models).toEqual([]); // discovery still in flight: nothing to serve yet
      expect(warns).toHaveLength(1); // a QUIET warning, not an error
      expect(warns[0]).toContain('150 ms');
      expect(warns[0]).toContain('continuing startup');
      expect(warns[0]).not.toContain('model discovery failed');
      // the startup timeout did NOT kill the discovery child — it keeps running
      expect(fake.children[0].killedWith).toEqual([]);
      await wired.provider.dispose();
      await waitFor(() => fake.children[0].killedWith.length > 0, 'discovery child killed', 5_000);
      await sleep(200); // let the aborted discovery's catch handler run
      expect(warns).toHaveLength(1); // still just the startup warning: quiet shutdown
    } finally {
      await wired.provider.dispose();
    }
  });

  it('cache phases that run again while the first discovery is pending warn discovery-slow once; its later failure still warns', async () => {
    let failInitialize!: (error: Error) => void;
    const initGate = new Promise<void>((_resolve, reject) => {
      failInitialize = reject;
    });
    const fake = makeFakeSpawn({ onInitialize: () => initGate });
    const { pi, registrations } = makeFakePi();
    const warned: string[] = [];
    const wired = wireExtension(
      pi,
      { ...CONFIG, startupDiscoveryTimeoutMs: 50, discoveryTimeoutMs: 60_000 },
      {
        cwd: CWD,
        spawnChild: fake.spawnChild,
        logDir: LOG_DIR,
        onWarn: (e) => warned.push(e.category),
      }
    );
    try {
      // Pi starts a newer cache phase while the older one still waits (a superseding refresh)
      await Promise.all([refreshOf(registrations), refreshOf(registrations)]);
      const start = Date.now();
      await refreshOf(registrations); // and another one after the bound has elapsed
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(40); // it still does its own bounded wait
      expect(elapsed).toBeLessThan(5_000);
      expect(warned).toEqual(['discovery-slow']);
      failInitialize(new Error('initialize failed'));
      await waitFor(() => warned.length > 1, 'discovery failure warning');
      expect(warned).toEqual(['discovery-slow', 'discovery-failed']);
    } finally {
      await wired.provider.dispose();
    }
  });

  it('dispose during the startup wait stays silent (no startup-timeout warning, no discovery-failure warning — 828f223 behavior)', async () => {
    const fake = makeFakeSpawn({
      onInitialize: () => new Promise(() => {}), // hangs until killed
    });
    const { pi, registrations } = makeFakePi();
    const warns: string[] = [];
    const config: BridgeConfig = {
      ...CONFIG,
      startupDiscoveryTimeoutMs: 60_000,
      discoveryTimeoutMs: 60_000,
    };
    const { provider } = wireExtension(pi, config, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (e) => warns.push(e.message),
    });
    const phase = refreshOf(registrations); // Pi's cache phase is waiting for the discovery
    await waitFor(() => fake.spawns.length === 1, 'discovery child spawned');
    await provider.dispose(); // session_shutdown while the cache phase would still be waiting
    await phase; // resolves quietly: the dispose-abort is an intentional shutdown
    await waitFor(() => fake.children[0].killedWith.length > 0, 'discovery child killed', 5_000);
    await sleep(200); // let the aborted discovery's catch handler run
    expect(warns).toEqual([]);
    expect(registrations).toHaveLength(1);
  });
});

describe('extension lifecycle wiring (session_start / session_shutdown)', () => {
  it('streamSimple works through the registered provider and session_shutdown disposes pool + bridge (no orphaned children)', async () => {
    const fake: FakeSpawnHarness = makeFakeSpawn(); // default prompt: immediate end_turn
    const { pi, registrations, handlers } = makeFakePi();
    const provider = registerMistralProvider(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: () => {},
    });
    try {
      await waitFor(() => registrations.length === 1, 'provider registration');
      expect(handlers.has('session_start')).toBe(true);
      expect(handlers.has('session_shutdown')).toBe(true);

      // a full text turn through the registered streamSimple (pool spawns a
      // second child with the bridge MCP server in its env)
      const stream = registrations[0].config.streamSimple(MODEL, ctxOf('hi'), {
        sessionId: 'pi-1',
      } satisfies Partial<SimpleStreamOptions>) as AssistantMessageEventStream;
      const result = await collectStream(stream);
      expect(result.types).toEqual(['start', 'done']);
      expect(result.stopReason).toBe('stop');
      await waitFor(() => fake.spawns.length === 2, 'pool spawn');
      const poolEnv = fake.spawns[1].env;
      expect(poolEnv[VIBE_ENV.ACTIVE_MODEL]).toBe('devstral-small'); // default alias of option 1
      // no spawn-time VIBE_MCP_SERVERS entry (ADR-0018): scopes travel only
      // through each session's session/new mcpServers entry
      expect('VIBE_MCP_SERVERS' in poolEnv).toBe(false);

      // session_shutdown disposes the pool (kills every child) — no orphans
      await handlers.get('session_shutdown')!({ type: 'session_shutdown', reason: 'quit' }, {});
      await waitFor(
        () => fake.children.every((c) => c.killedWith.length > 0),
        'all children killed'
      );
    } finally {
      await provider.dispose();
    }
  });

  it("limits the rebuild cap by the window of Pi's builtin registry", async () => {
    // the smallest builtin window, so the test does not depend on a concrete id
    const [small] = [...getBuiltinModels('mistral')].sort(
      (a, b) => a.contextWindow - b.contextWindow
    );
    if (!small) throw new Error('empty builtin registry');
    const fake: FakeSpawnHarness = makeFakeSpawn({
      modelOptions: [{ value: 'alias-one', name: 'Model One', description: small.id }],
    });
    const { pi, registrations } = makeFakePi();
    const provider = registerMistralProvider(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: () => {},
    });
    try {
      const contextWindow = small.contextWindow * 100;
      const history = 'x'.repeat(transcriptBudgetChars(small.contextWindow) + 1_000);
      expect(history.length).toBeLessThan(transcriptBudgetChars(contextWindow));
      const stream = registrations[0].config.streamSimple(
        { ...MODEL, id: small.id, contextWindow },
        ctxOf(history),
        { sessionId: 'pi-1' } satisfies Partial<SimpleStreamOptions>
      ) as AssistantMessageEventStream;
      await collectStream(stream);

      const prompt = fake.agents
        .flatMap((a) => a.recorded)
        .find((r) => r.method === 'session/prompt');
      expect(prompt?.params.prompt[0].text).toContain(HEAD_TRUNCATED_MARKER);
    } finally {
      await provider.dispose();
    }
  });

  it('registers the diagnostics commands and reports the discovered models through the session UI', async () => {
    const fake: FakeSpawnHarness = makeFakeSpawn({
      modelOptions: [{ value: 'alias-one', name: 'Model One', description: 'api-id-one' }],
    });
    const { pi, registrations, handlers, commands } = makeFakePi();
    const provider = registerMistralProvider(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: () => {},
    });
    try {
      await waitFor(() => registrations.length === 1, 'provider registration');
      await refreshOf(registrations); // Pi's cache phase runs the first discovery
      expect([...commands.keys()].sort()).toEqual([
        'mistral-bridge.doctor',
        'mistral-bridge.models',
      ]);

      const notes: Array<{ text: string; type: string | undefined }> = [];
      const ctx = {
        hasUI: true,
        ui: { notify: (text: string, type?: string) => notes.push({ text, type }) },
      } as unknown as ExtensionCommandContext;
      await handlers.get('session_start')!({ type: 'session_start' }, ctx);

      const doctor = commands.get('mistral-bridge.doctor');
      if (!doctor) throw new Error('doctor command not registered');
      await doctor.handler('', ctx);
      expect(notes.at(-1)?.text).toContain('discovery: ok');
      expect(notes.at(-1)?.text).toContain('api-id-one (Model One) → alias alias-one');
      expect(notes.at(-1)?.type).toBe('info');
    } finally {
      await provider.dispose();
    }
  });

  it('routes background refresh failures to the session UI', async () => {
    const fake: FakeSpawnHarness = makeFakeSpawn({
      modelOptions: [{ value: 'alias-one', name: 'Model One', description: 'api-id-one' }],
    });
    const { pi, registrations, handlers } = makeFakePi();
    const provider = registerMistralProvider(
      pi,
      { ...CONFIG, modelRefreshIntervalMs: 25 },
      {
        cwd: CWD,
        spawnChild: fake.spawnChild,
        logDir: LOG_DIR,
        onWarn: () => {},
      }
    );
    try {
      await waitFor(() => registrations.length === 1, 'provider registration');
      const notes: string[] = [];
      const ctx = {
        hasUI: true,
        ui: { notify: (text: string) => notes.push(text) },
      } as unknown as ExtensionCommandContext;
      await handlers.get('session_start')!({ type: 'session_start' }, ctx);

      fake.behavior.failInitialize = true; // every later spawn fails the handshake
      await waitFor(
        () => notes.some((note) => note.includes('model refresh failed')),
        'refresh anomaly in the UI'
      );
    } finally {
      await provider.dispose();
    }
  });
});

// AGENTS.md §9 (ADR-0005): shipped src/ must not name a concrete Mistral
// model id in any position that admits, selects, ranks or excludes a model —
// the model list is derived from what vibe-acp reports for the session (the
// `model` config option). Tests may use model literals freely (§9), so only
// src/ is scanned, never test/ or scripts/.
//
// The pattern/allow style mirrors scripts/forbidden-patterns.ts: every
// pattern carries a WHY comment, and the strings that are allowed on purpose
// (provider names, the bridge's own config keys) are listed explicitly with
// their reason — like the case-sensitive owner-handle pattern there, which
// deliberately lets the capitalized legal name in LICENSE/package.json pass.
const MODEL_ID_PATTERNS: ReadonlyArray<{ name: string; re: RegExp; why: string }> = [
  // "mistral/<id>" is a Pi model reference.
  {
    name: 'provider-prefixed model ref',
    re: /mistral\//,
    why: '"mistral/<model-id>" selects a model',
  },
  { name: 'mistral-large id', re: /mistral-large/, why: 'concrete mistral-large-* model id' },
  { name: 'mistral-medium id', re: /mistral-medium/, why: 'concrete mistral-medium-* model id' },
  { name: 'mistral-small id', re: /mistral-small/, why: 'concrete mistral-small-* model id' },
  { name: 'open-mistral id', re: /open-mistral/, why: 'concrete open-mistral-* model id' },
  { name: 'devstral id', re: /devstral/, why: 'concrete devstral-* model id' },
  { name: 'ministral id', re: /ministral/, why: 'concrete ministral-* model id' },
  { name: 'pixtral id', re: /pixtral/, why: 'concrete pixtral-* model id' },
  { name: 'codestral id', re: /codestral/, why: 'concrete codestral-* model id' },
  { name: 'glm id', re: /glm-/, why: '"glm-<version>" used as a model ref' },
];

// Allowed on purpose (AGENTS.md §6): the provider NAME strings and the
// bridge's own config keys are not model references. The guard test below
// fails if a future pattern ever matches one of them.
const ALLOWED_MODEL_TOKENS: readonly string[] = [
  "'mistral'", // Pi's builtin provider name (PI_BUILTIN_MISTRAL_PROVIDER, src/index.ts)
  "'mistral-bridge'", // the bridge's own default provider name (DEFAULT_PROVIDER_NAME, src/config.ts)
  'mistral-bridge', // config file name / log dir / bridge config keys (mistral-bridge.json)
  'pi-mistral-bridge', // ACP client identity (AGENTS.md §14, ACP_CLIENT_NAME)
  'mistral.vibe.', // vibe-acp extension _meta key namespace (src/vibe-protocol.ts)
];

describe('error log + UI notify wiring (ADR-0013)', () => {
  function hungDiscovery(): ReturnType<typeof makeFakeSpawn> {
    return makeFakeSpawn({ onInitialize: () => new Promise(() => {}) });
  }

  function errorRecords(dir: string): Array<Record<string, unknown>> {
    return readFileSync(join(dir, `errors-${process.pid}.jsonl`), 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('with no sink injected, a discovery failure after session_start (UI present) is written to errors-<pid>.jsonl and shown via ctx.ui.notify(…, "error")', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-index-errors-ui-'));
    const fake = hungDiscovery();
    const { pi, handlers, registrations } = makeFakePi();
    const notified: Array<[string, string | undefined]> = [];
    const { provider } = wireExtension(
      pi,
      { ...CONFIG, discoveryTimeoutMs: 150, debug: false },
      { cwd: CWD, spawnChild: fake.spawnChild, logDir }
    );
    try {
      await handlers.get('session_start')!(
        { type: 'session_start' },
        { hasUI: true, ui: { notify: (m: string, t?: string) => notified.push([m, t]) } }
      );
      void refreshOf(registrations); // Pi's cache phase starts the discovery, which fails
      await waitFor(() => notified.length === 1, 'error notification');
      expect(notified[0][1]).toBe('error');
      expect(notified[0][0]).toContain('model discovery failed');
      const records = errorRecords(logDir);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        severity: 'error',
        category: 'discovery-failed',
        notified: true,
      });
    } finally {
      await provider.dispose();
    }
  });

  it('a discovery failure BEFORE session_start reaches the UI once the session starts; its file record stays notified:false', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-index-errors-early-'));
    const fake = hungDiscovery();
    const { pi, handlers, registrations } = makeFakePi();
    const notified: Array<[string, string | undefined]> = [];
    const { provider } = wireExtension(
      pi,
      { ...CONFIG, discoveryTimeoutMs: 100, debug: false },
      { cwd: CWD, spawnChild: fake.spawnChild, logDir }
    );
    try {
      // Pi's cache phase runs before session_start: the failure happens with no UI known yet
      void refreshOf(registrations);
      await waitFor(
        () => readdirSync(logDir).includes(`errors-${process.pid}.jsonl`),
        'early error record'
      );
      expect(notified).toEqual([]);
      await handlers.get('session_start')!(
        { type: 'session_start' },
        { hasUI: true, ui: { notify: (m: string, t?: string) => notified.push([m, t]) } }
      );
      expect(notified).toHaveLength(1);
      expect(notified[0][1]).toBe('error');
      expect(notified[0][0]).toContain('model discovery failed');
      expect(errorRecords(logDir)[0]).toMatchObject({
        category: 'discovery-failed',
        notified: false,
      });
    } finally {
      await provider.dispose();
    }
  });

  it('after session_shutdown an error no longer calls the old ctx.ui.notify and its record says notified:false', async () => {
    // Discovery is aborted by the shutdown, so drive the extension's sink
    // through the same setUi calls the lifecycle handlers make.
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-index-errors-shutdown-'));
    const fake = hungDiscovery();
    const { pi, handlers } = makeFakePi();
    const notified: string[] = [];
    const errors = createExtensionErrorSink(logDir);
    const { provider } = wireExtension(
      pi,
      { ...CONFIG, discoveryTimeoutMs: 30_000 },
      { cwd: CWD, spawnChild: fake.spawnChild, logDir },
      errors
    );
    try {
      await handlers.get('session_start')!(
        { type: 'session_start' },
        { hasUI: true, ui: { notify: (m: string) => notified.push(m) } }
      );
      await handlers.get('session_shutdown')!({ type: 'session_shutdown', reason: 'quit' }, {});
      errors.sink({ severity: 'error', category: 'consume-failed', message: 'after shutdown' });
      expect(notified).toEqual([]);
      expect(errorRecords(logDir)).toEqual([
        expect.objectContaining({ category: 'consume-failed', notified: false }),
      ]);
    } finally {
      await provider.dispose();
    }
  });

  it('without a UI (hasUI false) the error is written to the file only, notified:false', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-index-errors-noui-'));
    const fake = hungDiscovery();
    const { pi, handlers, registrations } = makeFakePi();
    const notified: string[] = [];
    const { provider } = wireExtension(
      pi,
      { ...CONFIG, discoveryTimeoutMs: 150 },
      { cwd: CWD, spawnChild: fake.spawnChild, logDir }
    );
    try {
      await handlers.get('session_start')!(
        { type: 'session_start' },
        { hasUI: false, ui: { notify: (m: string) => notified.push(m) } }
      );
      void refreshOf(registrations);
      await waitFor(
        () => readdirSync(logDir).includes(`errors-${process.pid}.jsonl`),
        'error record'
      );
      expect(notified).toEqual([]);
      expect(errorRecords(logDir)[0]).toMatchObject({
        category: 'discovery-failed',
        notified: false,
      });
    } finally {
      await provider.dispose();
    }
  });

  it('a startup-timeout warning is written to the file and never notified', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-index-errors-warn-'));
    const fake = hungDiscovery();
    const { pi, handlers, registrations } = makeFakePi();
    const notified: string[] = [];
    const wired = wireExtension(
      pi,
      { ...CONFIG, startupDiscoveryTimeoutMs: 50 },
      { cwd: CWD, spawnChild: fake.spawnChild, logDir }
    );
    try {
      await handlers.get('session_start')!(
        { type: 'session_start' },
        { hasUI: true, ui: { notify: (m: string) => notified.push(m) } }
      );
      await refreshOf(registrations); // the bounded wait of Pi's cache phase
      expect(notified).toEqual([]);
      expect(errorRecords(logDir)).toEqual([
        expect.objectContaining({
          severity: 'warning',
          category: 'discovery-slow',
          notified: false,
        }),
      ]);
    } finally {
      await wired.provider.dispose();
    }
  });
});

describe('AGENTS.md §9: no hardcoded model ids in shipped src', () => {
  const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));
  // Recursive over src/: a model literal in ANY shipped file must be caught,
  // not just in the entry point.
  const srcFiles = readdirSync(SRC_DIR, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.ts'))
    .sort();

  it('scans every src/**/*.ts file, not just src/index.ts', () => {
    expect(srcFiles).toContain('index.ts');
    expect(srcFiles.length).toBeGreaterThan(1);
  });

  it('no src file names a concrete model id; provider names and config keys stay allowed', () => {
    const hits: string[] = [];
    for (const file of srcFiles) {
      const source = readFileSync(join(SRC_DIR, file), 'utf-8');
      for (const { name, re, why } of MODEL_ID_PATTERNS) {
        if (re.test(source)) hits.push(`${file}: pattern "${name}" matched (${why})`);
      }
      for (const option of DEFAULT_MODEL_OPTIONS) {
        if (source.includes(option.value)) {
          hits.push(`${file}: literal model option value "${option.value}"`);
        }
        if (typeof option.description === 'string' && source.includes(option.description)) {
          hits.push(`${file}: literal model option description "${option.description}"`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('the allowed provider names / config keys match no model-id pattern', () => {
    const hits: string[] = [];
    for (const token of ALLOWED_MODEL_TOKENS) {
      for (const { name, re } of MODEL_ID_PATTERNS) {
        if (re.test(token)) hits.push(`allowed token "${token}" matches pattern "${name}"`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('src/models.ts derives every model from the ACP model config option (pinned id read, nothing hardcoded)', () => {
    const source = readFileSync(new URL('../src/models.ts', import.meta.url), 'utf-8');
    // the model list is read via the pinned config-option accessor
    expect(source).toContain('modelOptions');
  });
});

// ------------------------------------------------------------------ T6 wiring

describe('wireExtension: AskVibe tool registration (ADR-0004, askVibe.enabled)', () => {
  it('registers the ask_vibe tool next to the provider when askVibe.enabled=true', async () => {
    const fake = makeFakeSpawn();
    const { pi, registrations, tools } = makeFakePi();
    const config: BridgeConfig = {
      ...CONFIG,
      askVibe: { enabled: true, defaultMode: 'ask', autoApprove: false },
    };
    const { provider, askVibe } = wireExtension(pi, config, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: () => {},
    });
    try {
      expect(tools.map((t) => t.name)).toEqual(['ask_vibe']);
      expect(tools[0].definition.parameters).toBeDefined();
      await waitFor(() => registrations.length === 1, 'provider registration');
      expect(registrations[0].name).toBe('mistral-bridge');
      expect(askVibe).not.toBeNull();
    } finally {
      await provider.dispose();
      await askVibe?.dispose();
    }
  });

  it('registers NO ask_vibe tool when askVibe.enabled=false (provider still registered)', async () => {
    const fake = makeFakeSpawn();
    const { pi, registrations, tools } = makeFakePi();
    const { provider, askVibe } = wireExtension(pi, CONFIG, {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: () => {},
    });
    try {
      expect(tools).toEqual([]);
      expect(askVibe).toBeNull();
      await waitFor(() => registrations.length === 1, 'provider registration');
    } finally {
      await provider.dispose();
    }
  });
});
