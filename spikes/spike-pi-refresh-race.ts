// Throw-away spike (AGENTS.md §4): how often does Pi's startup pattern
// (registerProvider -> await refresh({allowNetwork:false})) return BEFORE a
// stored catalog is applied? Temporary agent dir, fake provider, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

const dir = mkdtempSync(join(tmpdir(), 'spike-race-'));
const opts = {
  authPath: join(dir, 'auth.json'),
  modelsPath: join(dir, 'models.json'),
  modelsStorePath: join(dir, 'models-store.json'),
  refreshOnCreate: false,
};
const P = 'race-prov';
const m = (id: string) => ({
  id, name: id, api: 'openai-completions', provider: P, baseUrl: 'http://127.0.0.1:9/v1',
  reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000, maxTokens: 100,
});
const cfg = () => ({
  baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', api: 'openai-completions' as const,
  async refreshModels(ctx: any) {
    if (!ctx.allowNetwork) {
      return (ctx.stored?.models ?? []).map(({ api: _a, provider: _p, baseUrl: _b, ...r }: any) => r);
    }
    const models = [m('a'), m('b')];
    await ctx.publish({ persist: { models, checkedAt: Date.now() } });
    return models.map(({ api: _a, provider: _p, baseUrl: _b, ...r }) => r);
  },
});
{
  const rt = await ModelRuntime.create(opts as any);
  rt.registerProvider(P, cfg() as any);
  await rt.refresh({ allowNetwork: false });
  await rt.refresh({ allowNetwork: true });
}
const N = Number(process.argv[2] ?? 200);
const keepAlive: unknown[] = [];
const keep = process.argv[3] === 'keep';
let early = 0, late = 0;
for (let i = 0; i < N; i++) {
  const rt = await ModelRuntime.create(opts as any);
  if (keep) keepAlive.push(rt);
  rt.registerProvider(P, cfg() as any); // Pi flushes extension registrations like this
  await rt.refresh({ allowNetwork: false }); // agent-session-services.js:111
  const atReturn = rt.getModels(P).length;
  await new Promise((r) => setTimeout(r, 150));
  const later = rt.getModels(P).length;
  if (atReturn < 2) early++;
  if (later < 2) late++;
}
console.log(JSON.stringify({ runs: N, emptyAtReturnOfAwaitedRefresh: early, stillEmptyAfter150ms: late }));
