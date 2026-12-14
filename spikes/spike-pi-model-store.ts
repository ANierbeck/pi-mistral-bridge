// Throw-away spike (AGENTS.md §4): does Pi 1.10's ModelRuntime restore a stored
// catalog through a legacy `refreshModels` BEFORE the network phase, and does a
// stored model survive the round trip? Temporary agent dir, no network, no vibe-acp,
// no Pi user files touched.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

const dir = mkdtempSync(join(tmpdir(), 'spike-pi-store-'));
const opts = {
  authPath: join(dir, 'auth.json'),
  modelsPath: join(dir, 'models.json'),
  modelsStorePath: join(dir, 'models-store.json'),
  refreshOnCreate: false,
};
const PROVIDER = 'spike-prov';
const log: string[] = [];
let pendingLearned: { id: string; ctx: number }[] | null = null;

function makeConfig(live: { id: string; ctx: number }[]) {
  return {
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'placeholder',
    api: 'openai-completions' as const,
    async refreshModels(ctx: any) {
      log.push(
        `refreshModels allowNetwork=${ctx.allowNetwork} stored=${ctx.stored ? ctx.stored.models.length : 'none'}`
      );
      if (!ctx.allowNetwork && pendingLearned) {
        // cache phase with newer in-memory data: persist it (runtime observation)
        const learned = pendingLearned;
        pendingLearned = null;
        const models = learned.map((l) => ({
          id: l.id, name: l.id, api: 'openai-completions', provider: PROVIDER,
          baseUrl: 'http://127.0.0.1:9/v1', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: l.ctx, maxTokens: 8192,
        }));
        const ok = await ctx.publish({ persist: { models, checkedAt: Date.now() } });
        log.push(`cache-phase publish(persist) -> ${ok}`);
        return models.map(({ api: _b, provider: _c, baseUrl: _d, ...rest }) => rest);
      }
      if (!ctx.allowNetwork) {
        // cache phase: serve what Pi stored
        return (ctx.stored?.models ?? []).map((m: any) => ({
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          input: m.input,
          cost: m.cost,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
        }));
      }
      const models = live.map((l) => ({
        id: l.id,
        name: l.id,
        api: 'openai-completions',
        provider: PROVIDER,
        baseUrl: 'http://127.0.0.1:9/v1',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: l.ctx,
        maxTokens: 8192,
        vibeAlias: `alias-of-${l.id}`, // extra field: does it survive? (informational only)
      }));
      const ok = await ctx.publish({ persist: { models, checkedAt: Date.now() } });
      log.push(`publish(persist) -> ${ok}`);
      return models.map(({ vibeAlias: _a, api: _b, provider: _c, baseUrl: _d, ...rest }) => rest);
    },
  };
}

async function run(label: string, live: { id: string; ctx: number }[], network: boolean) {
  const rt = await ModelRuntime.create(opts as any);
  rt.registerProvider(PROVIDER, makeConfig(live) as any);
  const t0 = Date.now();
  await rt.refresh({ allowNetwork: false });
  const afterCache = rt.getModels(PROVIDER).map((m) => `${m.id}:${m.contextWindow}`);
  log.push(`[${label}] after cache phase (${Date.now() - t0} ms): ${JSON.stringify(afterCache)}`);
  if (network) {
    await rt.refresh({ allowNetwork: true });
    const afterNet = rt.getModels(PROVIDER).map((m) => `${m.id}:${m.contextWindow}`);
    log.push(`[${label}] after network phase: ${JSON.stringify(afterNet)}`);
  }
}

await run('A first run (no store)', [{ id: 'model-x', ctx: 400000 }], true);
await run('B second run (store only, no network)', [{ id: 'model-x', ctx: 400000 }], false);
await run('C third run (store + changed live list)', [{ id: 'model-y', ctx: 200000 }], true);

// D: a runtime observation (learned context window) is persisted via a cache-phase refresh
{
  const rt = await ModelRuntime.create(opts as any);
  rt.registerProvider(PROVIDER, makeConfig([{ id: 'model-y', ctx: 200000 }]) as any);
  await rt.refresh({ allowNetwork: false });
  pendingLearned = [{ id: 'model-y', ctx: 123456 }];
  await rt.refresh({ providers: [PROVIDER], allowNetwork: false });
  log.push(`[D learned] in memory: ${JSON.stringify(rt.getModels(PROVIDER).map((m) => m.id + ':' + m.contextWindow))}`);
}
// F: variant B, no ctx: re-registering the provider triggers Pi's own cache-phase refresh,
// whose callback persists the learned in-memory list
{
  const rt = await ModelRuntime.create(opts as any);
  const cfg = makeConfig([{ id: 'model-y', ctx: 200000 }]);
  rt.registerProvider(PROVIDER, cfg as any);
  await rt.refresh({ allowNetwork: false });
  pendingLearned = [{ id: 'model-y', ctx: 777777 }];
  rt.registerProvider(PROVIDER, cfg as any); // no ctx, no modelRegistry.refresh
  await new Promise((r) => setTimeout(r, 300)); // Pi starts the refresh in the background
  const models = rt.getModels(PROVIDER);
  log.push(`[F re-register] in memory: ${JSON.stringify(models.map((m) => m.id + ':' + m.contextWindow))}`);
  log.push(`[F re-register] provider field of models: ${JSON.stringify([...new Set(models.map((m) => m.provider))])}`);
  log.push(`[F re-register] registered under other providers too? mistral models: ${rt.getModels('mistral').filter((m) => m.id === 'model-y').length}`);
}
await run('G fresh process after F', [{ id: 'model-y', ctx: 200000 }], false);
await run('E fresh process after D', [{ id: 'model-y', ctx: 200000 }], false);

const store = JSON.parse((await import('node:fs')).readFileSync(opts.modelsStorePath, 'utf8'));
const entry = store[PROVIDER] ?? store.providers?.[PROVIDER] ?? store;
log.push(`store keys: ${JSON.stringify(Object.keys(store))}`);
const first = (entry.models ?? [])[0];
log.push(`stored model fields: ${first ? JSON.stringify(Object.keys(first)) : 'n/a'}`);
log.push(`extra field survived in store: ${first ? 'vibeAlias' in first : 'n/a'}`);
console.log(log.join('\n'));
