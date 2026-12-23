// ADR-0032 / plan 2026-12-14-persisted-model-catalog: the bridge serves its
// model list from Pi's own persisted model store (`refreshModels` +
// `context.publish({ persist })`). These tests drive the REAL `ModelRuntime`
// of the pinned Pi devDependency (public export) against a temporary agent
// directory; the ACP side is the shared in-process fake agent. No network, no
// real `vibe-acp` (AGENTS.md §4), no Pi user file is touched.
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ModelRuntime, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  normalizeContext,
  type AssistantMessageEventStream,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { BridgeConfig } from '../src/config.ts';
import { wireExtension, type WiredExtension } from '../src/index.ts';
import { VIBE_ENV } from '../src/vibe-protocol.ts';
import {
  makeFakeSpawn,
  sendUpdate,
  type FakeBehavior,
  type FakeSpawnHarness,
} from './helpers/fake-acp-agent.ts';

const PROVIDER = 'mistral-bridge';
const CWD = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-store-cwd-'));
const LOG_DIR = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-store-logs-'));

const BASE_CONFIG: BridgeConfig = {
  vibeAcpPath: 'vibe-acp',
  providerName: PROVIDER,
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

/** Two models; the alias (`value`) is deliberately unlike the API id (`description`). */
const OPTIONS_ONE = [
  { value: 'alias-one', name: 'Model One', description: 'api-one' },
  { value: 'alias-two', name: 'Model Two', description: 'api-two' },
];
/** The same API id behind a CHANGED alias (Vibe aliases are volatile, ADR-0007) and one model fewer. */
const OPTIONS_ALIAS_CHANGED = [
  { value: 'alias-one-v2', name: 'Model One', description: 'api-one' },
];
const OPTIONS_OTHER = [{ value: 'alias-three', name: 'Model Three', description: 'api-three' }];

interface Env {
  dir: string;
  storePath: string;
}

function makeEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-store-'));
  return { dir, storePath: join(dir, 'models-store.json') };
}

// The create options and the provider config are cast through `as never`:
// pi-coding-agent 1.10.0 does not export their types by name (the entry is
// typed through `publish`, and `ModelRuntime.create` narrows its input), so
// the cast only satisfies tsc — the contract itself is pinned by the runtime
// behavior these tests drive.
async function newRuntime(env: Env): Promise<ModelRuntime> {
  return ModelRuntime.create({
    authPath: join(env.dir, 'auth.json'),
    modelsPath: join(env.dir, 'models.json'),
    modelsStorePath: env.storePath,
    refreshOnCreate: false,
  } as never);
}

interface Wired {
  rt: ModelRuntime;
  fake: FakeSpawnHarness;
  wired: WiredExtension;
  /** The provider config the extension handed to `registerProvider` (last call). */
  config: () => any;
  registrations: () => number;
  /**
   * Resolves once a live (`allowNetwork`) `refreshModels` call was made and
   * every call so far and its publish promises have settled. An aborted publish
   * can settle before its underlying store write finishes. `runtime.refresh()`
   * is no such barrier: superseded, it returns while the callback still runs.
   */
  liveRefreshSettled: () => Promise<void>;
}

/** Wires the extension into a REAL ModelRuntime: `pi.registerProvider` forwards to it. */
async function wire(
  env: Env,
  options: FakeBehavior['modelOptions'],
  overrides: Partial<BridgeConfig> = {},
  behavior: FakeBehavior = {},
  onWarn: (message: string) => void = () => {}
): Promise<Wired> {
  const rt = await newRuntime(env);
  const fake = makeFakeSpawn({ ...behavior, modelOptions: options });
  let last: any;
  let count = 0;
  let liveCalls = 0;
  const pending: Promise<unknown>[] = [];
  /** Passes Pi's call through and records the promises `liveRefreshSettled` awaits. */
  const tracked = (config: any) => ({
    ...config,
    refreshModels: (context: any) => {
      if (context.allowNetwork) liveCalls++;
      const call = config.refreshModels({
        ...context,
        publish: (publication: unknown) => {
          const write = context.publish(publication);
          pending.push(write);
          return write;
        },
      });
      pending.push(call);
      return call;
    },
  });
  const pi = {
    registerProvider: (name: string, config: unknown) => {
      last = config;
      count++;
      rt.registerProvider(name, tracked(config) as never);
    },
    registerTool: () => {},
    registerCommand: () => {},
    on: () => () => {},
  } as unknown as ExtensionAPI;
  const wired = wireExtension(
    pi,
    { ...BASE_CONFIG, ...overrides },
    {
      cwd: CWD,
      spawnChild: fake.spawnChild,
      logDir: LOG_DIR,
      onWarn: (event) => onWarn(event.message),
      onAnomaly: () => {},
    }
  );
  const liveRefreshSettled = async (): Promise<void> => {
    await waitFor(() => liveCalls > 0, 'live refreshModels call');
    // indexed on purpose: promises recorded while waiting are awaited too
    for (let i = 0; i < pending.length; i++) await Promise.allSettled([pending[i]]);
  };
  return {
    rt,
    fake,
    wired,
    config: () => last,
    registrations: () => count,
    liveRefreshSettled,
  };
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

function modelIds(rt: ModelRuntime): string[] {
  return rt
    .getModels(PROVIDER)
    .map((m) => m.id)
    .sort();
}

/**
 * The models Pi serves, once they are there. `await runtime.refresh()` is not
 * used as a barrier: a refresh superseded by Pi's own background refresh (every
 * `registerProvider` starts one) can return before its list is applied.
 */
async function modelsOf(rt: ModelRuntime, expected: string[]): Promise<string[]> {
  await waitFor(() => modelIds(rt).join() === expected.join(), `models ${expected.join()}`).catch(
    () => {}
  );
  return modelIds(rt);
}

function storeText(env: Env): string {
  return existsSync(env.storePath) ? readFileSync(env.storePath, 'utf8') : '';
}

function storedModels(env: Env, provider = PROVIDER): any[] {
  const text = storeText(env);
  return text === '' ? [] : (JSON.parse(text)[provider]?.models ?? []);
}

/** Pi's startup: the cache phase, awaited before the initial model is picked. */
async function cachePhase(w: Wired): Promise<void> {
  await w.rt.refresh({ allowNetwork: false });
}

/** First run in a fresh environment: discovers once and persists. */
async function seedSnapshot(env: Env, options = OPTIONS_ONE): Promise<void> {
  const first = await wire(env, options);
  await cachePhase(first);
  await waitFor(() => storedModels(env).length === options.length, 'seeded snapshot');
  await first.wired.provider.dispose();
}

function ctxOf(text: string): TranscriptContext {
  return normalizeContext({
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: text, timestamp: 1 }],
    tools: [],
  });
}

async function runTurn(
  w: Wired,
  apiId: string
): Promise<{ stopReason: string; errorMessage?: string | undefined }> {
  await waitFor(() => w.rt.getModels(PROVIDER).some((m) => m.id === apiId), `model ${apiId}`);
  const model = w.rt.getModels(PROVIDER).find((m) => m.id === apiId);
  if (!model) throw new Error(`model ${apiId} is not registered`);
  const stream = w.config().streamSimple(model, ctxOf('hi'), {
    sessionId: 'pi-1',
  } satisfies Partial<SimpleStreamOptions>) as AssistantMessageEventStream;
  for await (const event of stream) void event;
  const message = await stream.result();
  return { stopReason: message.stopReason, errorMessage: message.errorMessage };
}

describe('persisted model catalog through Pi’s own model store (ADR-0032)', () => {
  it('1. starts from a stored snapshot: models are served after the cache phase and no vibe-acp is spawned', async () => {
    const env = makeEnv();
    await seedSnapshot(env);

    const w = await wire(env, OPTIONS_ONE);
    try {
      await cachePhase(w);
      expect(await modelsOf(w.rt, ['api-one', 'api-two'])).toEqual(['api-one', 'api-two']);
      expect(w.fake.spawns).toHaveLength(0);
    } finally {
      await w.wired.provider.dispose();
    }
  });

  it('2. starts without a snapshot: one bounded discovery, persisted, and a fresh runtime restores it without a spawn', async () => {
    const env = makeEnv();
    const first = await wire(env, OPTIONS_ONE);
    try {
      await cachePhase(first);
      expect(await modelsOf(first.rt, ['api-one', 'api-two'])).toEqual(['api-one', 'api-two']);
      expect(first.fake.spawns).toHaveLength(1);
      expect(
        storedModels(env)
          .map((m) => m.id)
          .sort()
      ).toEqual(['api-one', 'api-two']);
    } finally {
      await first.wired.provider.dispose();
    }

    const second = await wire(env, OPTIONS_ONE);
    try {
      await cachePhase(second);
      expect(await modelsOf(second.rt, ['api-one', 'api-two'])).toEqual(['api-one', 'api-two']);
      expect(second.fake.spawns).toHaveLength(0);
    } finally {
      await second.wired.provider.dispose();
    }
  });

  it('3. network phase: a live discovery replaces the stored list and is persisted', async () => {
    const env = makeEnv();
    await seedSnapshot(env);

    const w = await wire(env, OPTIONS_OTHER);
    try {
      await cachePhase(w);
      expect(await modelsOf(w.rt, ['api-one', 'api-two'])).toEqual(['api-one', 'api-two']); // the snapshot first
      await w.rt.refresh({ allowNetwork: true });
      expect(await modelsOf(w.rt, ['api-three'])).toEqual(['api-three']);
      await waitFor(
        () =>
          storedModels(env)
            .map((m) => m.id)
            .join() === 'api-three',
        'live list persisted'
      );
    } finally {
      await w.wired.provider.dispose();
    }
  });

  it('4. never persists the Vibe alias; the first turn after a cached start awaits the live discovery and routes by the live alias', async () => {
    const env = makeEnv();
    await seedSnapshot(env);
    expect(storeText(env)).not.toContain('alias-one');

    const w = await wire(env, OPTIONS_ALIAS_CHANGED);
    try {
      await cachePhase(w);
      expect(w.fake.spawns).toHaveLength(0); // cached start: nothing discovered yet
      const result = await runTurn(w, 'api-one');
      expect(result.stopReason).toBe('stop');
      // spawn 0 = the discovery the turn waited for, spawn 1 = the pool process
      const pool = w.fake.spawns[1];
      expect(pool?.env[VIBE_ENV.ACTIVE_MODEL]).toBe('alias-one-v2');
    } finally {
      await w.wired.provider.dispose();
    }
  });

  it('5. a model the live discovery no longer lists fails its turn with the refresh hint', async () => {
    const env = makeEnv();
    await seedSnapshot(env);

    const w = await wire(env, OPTIONS_ALIAS_CHANGED); // api-two is gone
    try {
      await cachePhase(w);
      const result = await runTurn(w, 'api-two');
      expect(result.stopReason).toBe('error');
      expect(result.errorMessage).toContain('api-two');
      expect(result.errorMessage).toContain('/mistral-bridge.models refresh');
    } finally {
      await w.wired.provider.dispose();
    }
  });

  it('6. a learned context window is persisted and a fresh runtime serves it', async () => {
    const env = makeEnv();
    const w = await wire(
      env,
      OPTIONS_ONE,
      {},
      {
        promptScript: async (_params, agent) => {
          await sendUpdate(agent, 'sess-1', {
            sessionUpdate: 'usage_update',
            used: 10,
            size: 654_321,
            cost: { amount: 0, currency: 'USD' },
            _meta: {
              promptTokens: 8,
              completionTokens: 2,
              cachedTokens: 0,
              totalTokens: 10,
              steps: 1,
            },
          });
          return { stopReason: 'end_turn' };
        },
      }
    );
    try {
      await cachePhase(w);
      await runTurn(w, 'api-one');
      await waitFor(
        () => storedModels(env).find((m) => m.id === 'api-one')?.contextWindow === 654_321,
        'learned context window persisted'
      );
    } finally {
      await w.wired.provider.dispose();
    }

    const fresh = await wire(env, OPTIONS_ONE);
    try {
      await cachePhase(fresh);
      await waitFor(
        () =>
          fresh.rt.getModels(PROVIDER).find((m) => m.id === 'api-one')?.contextWindow === 654_321,
        'learned context window served from the store'
      );
      expect(fresh.fake.spawns).toHaveLength(0);
    } finally {
      await fresh.wired.provider.dispose();
    }
  });

  it('7. a failed or an empty live discovery never overwrites the snapshot', async () => {
    const env = makeEnv();
    await seedSnapshot(env);
    const before = storeText(env);

    for (const behavior of [
      { failInitialize: true },
      { modelOptions: [] },
    ] satisfies FakeBehavior[]) {
      const w = await wire(env, behavior.modelOptions ?? OPTIONS_ONE, {}, behavior);
      try {
        await cachePhase(w);
        await w.rt.refresh({ allowNetwork: true });
        await w.liveRefreshSettled(); // live discovery and publish promises are settled
        expect(await modelsOf(w.rt, ['api-one', 'api-two'])).toEqual(['api-one', 'api-two']); // still served
        expect(w.fake.spawns.length).toBeGreaterThan(0); // the live attempt did run
        expect(storeText(env)).toBe(before);
      } finally {
        await w.wired.provider.dispose();
      }
    }
  });

  it('8. modelCache false: the stored snapshot is ignored and nothing is persisted', async () => {
    const env = makeEnv();
    await seedSnapshot(env);
    const before = storeText(env);

    const w = await wire(env, OPTIONS_OTHER, { modelCache: false });
    try {
      await cachePhase(w);
      expect(await modelsOf(w.rt, ['api-three'])).toEqual(['api-three']); // discovered, the snapshot was not used
      expect(w.fake.spawns).toHaveLength(1);
      await w.rt.refresh({ allowNetwork: true });
      expect(storeText(env)).toBe(before);
    } finally {
      await w.wired.provider.dispose();
    }
  });

  it('11. first run: the cache phase waits for the discovery only up to startupDiscoveryTimeoutMs, then the list lands without a restart', async () => {
    const env = makeEnv();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const warnings: string[] = [];
    const w = await wire(
      env,
      OPTIONS_ONE,
      { startupDiscoveryTimeoutMs: 50 },
      {
        onInitialize: () => gate,
      },
      (message) => warnings.push(message)
    );
    try {
      const started = Date.now();
      await cachePhase(w);
      expect(Date.now() - started).toBeLessThan(2_000); // bounded, not the discovery time
      expect(modelIds(w.rt)).toEqual([]); // nothing known yet, nothing registered as empty-garbage
      // the bounded startup does not fail silently: it warns. A superseded refresh
      // returns before the callback's bound elapses, so wait for the warning itself
      await waitFor(() => warnings.length > 0, 'startup warning');
      expect(warnings).toEqual([
        'startup model discovery still in progress after 50 ms — continuing startup; the "mistral-bridge" models appear as soon as the discovery finishes',
      ]);
      release();
      await waitFor(() => modelIds(w.rt).length === 2, 'models after the late discovery');
      await waitFor(() => storedModels(env).length === 2, 'late discovery persisted');
    } finally {
      release();
      await w.wired.provider.dispose();
    }
  });
});

describe('ADR-0032 source promise: the bridge never reads PI_OFFLINE', () => {
  // Pi reads PI_OFFLINE itself to skip its network refresh; the bridge must
  // not key any decision on it (ADR-0032). A source scan pins the promise.
  // The literal is fragment-assembled so the scanner never flags this test.
  const ENV_NAME = ['PI', 'OFFLINE'].join('_');

  function tsFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? tsFiles(full) : entry.name.endsWith('.ts') ? [full] : [];
    });
  }

  it('no file under src/ mentions the variable', () => {
    const hits = tsFiles(join(import.meta.dirname, '..', 'src')).filter((file) =>
      readFileSync(file, 'utf-8').includes(ENV_NAME)
    );
    expect(hits).toEqual([]);
  });
});

describe('Pi contract the bridge relies on (ADR-0032 consequences)', () => {
  // These pin observed Pi behaviour that is not documented as such. They use a
  // plain fake provider, not the bridge: they fail when Pi changes the
  // behaviour, which is their purpose (AGENTS.md §6, plan test 9).
  const API = 'openai-completions' as const;
  const model = (id: string, contextWindow: number) => ({
    id,
    name: id,
    api: API,
    provider: 'contract-prov',
    baseUrl: 'http://127.0.0.1:9/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 8_192,
  });

  function contractConfig(
    seen: Array<{ allowNetwork: boolean; stored: number | null }>,
    list: () => ReturnType<typeof model>[]
  ) {
    return {
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'placeholder',
      api: API,
      async refreshModels(ctx: any) {
        seen.push({
          allowNetwork: ctx.allowNetwork,
          stored: ctx.stored ? ctx.stored.models.length : null,
        });
        if (!ctx.allowNetwork) {
          return (ctx.stored?.models ?? []).map(
            ({ api: _a, provider: _p, baseUrl: _b, ...rest }: any) => rest
          );
        }
        const models = list();
        await ctx.publish({ persist: { models, checkedAt: Date.now() } });
        return models.map(({ api: _a, provider: _p, baseUrl: _b, ...rest }) => rest);
      },
    };
  }

  it('9a. a stored catalog round-trips into the cache phase of a fresh runtime', async () => {
    const env = makeEnv();
    const seen: Array<{ allowNetwork: boolean; stored: number | null }> = [];
    const first = await newRuntime(env);
    first.registerProvider(
      'contract-prov',
      contractConfig(seen, () => [model('m1', 111_111)]) as never
    );
    await first.refresh({ allowNetwork: false }); // Pi's startup order: cache phase first
    await first.refresh({ allowNetwork: true });
    await waitFor(
      () => storedModels(env, 'contract-prov').length === 1,
      'contract catalog persisted'
    );
    seen.length = 0;
    const second = await newRuntime(env);
    second.registerProvider('contract-prov', contractConfig(seen, () => []) as never);
    await second.refresh({ allowNetwork: false });
    await waitFor(
      () =>
        second
          .getModels('contract-prov')
          .map((m) => `${m.id}:${m.contextWindow}`)
          .join() === 'm1:111111',
      'stored catalog served by the fresh runtime'
    );
    expect(seen.some((s) => !s.allowNetwork && s.stored === 1)).toBe(true);
  });

  it('9b. re-registering the provider with an unchanged config makes Pi run its own cache-phase refresh', async () => {
    const env = makeEnv();
    const seen: Array<{ allowNetwork: boolean; stored: number | null }> = [];
    const rt = await newRuntime(env);
    const cfg = contractConfig(seen, () => [model('m1', 111_111)]);
    rt.registerProvider('contract-prov', cfg as never);
    await rt.refresh({ allowNetwork: true });
    await rt.refresh({ allowNetwork: false });
    seen.length = 0;
    rt.registerProvider('contract-prov', cfg as never);
    await waitFor(
      () => seen.some((s) => !s.allowNetwork),
      'cache-phase refresh after re-registration'
    );
  });
});
