# Research: Pi 1.10 native model store and `refreshModels`

Date: 2026-12-14
Related: [issue #88](https://github.com/ANierbeck/pi-mistral-bridge/issues/88),
[ADR-0032](../adr/0032-persisted-model-catalog-cache.md) (Option 3 there).
Spike: `spikes/spike-pi-model-store.ts` (throw-away, not shipped).

## Question

Can the bridge persist its discovered model list through Pi's own mechanism
(`refreshModels` with `context.stored` and `context.publish({ persist })`)
instead of a bridge-owned file, and does the list reach Pi before the initial
model is picked?

## Verified against

- Pi `@earendil-works/pi-coding-agent` 1.10.0 (`pi --version`):
  `dist/core/model-runtime.js`, `dist/core/provider-composer.js`,
  `dist/core/agent-session-services.js`, `dist/core/models-store.js`,
  `dist/modes/interactive/interactive-mode.js`
- `@earendil-works/pi-ai` (the bridge's installed copy): `dist/models.js`,
  `dist/models.d.ts` (`RefreshModelsContext`, `ModelsPublication`),
  `dist/models-store.d.ts`
- Pi docs: `docs/extensions.md` (`registerProvider`, `refreshModels`),
  `docs/custom-provider.md` ("Supply and refresh models")
- Bridge commit `e2f440d`; `vibe-acp` 3.2.3 for the model-option facts
- Not run: anything against the real `vibe-acp` or the real bridge. The spike
  uses a temporary agent directory and a fake provider; no network.

## Findings

Documented interface:

1. `refreshModels` is a documented field of the `registerProvider` config. Its
   context carries `stored` (the persisted snapshot), `allowNetwork`
   ("false during offline/cache-only initialization"), `force`, `signal` and
   `publish`. `context.publish({ persist })` is the documented way to write the
   snapshot; `persist: null` deletes it.
2. `ExtensionContext.modelRegistry.refresh({ providers, allowNetwork, force,
   signal })` is public and documented, so the extension can request a refresh
   of its own provider.
3. `ModelRuntime` is exported by the package's public entry, so a test can drive
   the real runtime of the pinned devDependency.

Behaviour observed in Pi's code (not stated as a contract in the docs):

4. Each refresh has two phases: a cache phase with `allowNetwork: false` and
   `stored` (`pi-ai` `models.js`, `runProviderRefreshPhase`), then, only when the
   caller allows the network, a network phase.
5. At startup Pi registers the extensions' queued providers and then
   `await modelRuntime.refresh({ allowNetwork: false })`
   (`agent-session-services.js`) before the session picks the initial model. The
   cache phase therefore runs before `findInitialModel()`.
6. `registerProvider` itself triggers a cache-phase refresh in the background,
   so the callback can run more than once per start and must be idempotent and
   deduplicate a running discovery.
7. Interactive mode starts a network-phase refresh after init unless `PI_OFFLINE`
   is set (15 s abort window), and again when the model selector opens. Print
   mode and subagents get no network phase. Pi owns the offline switch.
8. `FileModelsStore` writes `models-store.json`, keyed by provider id; the entry
   is `{ models, lastModified?, checkedAt?, etag? }`. There is no field for a
   bridge-specific key (such as the Vibe alias or the `vibe-acp` version).

## Spike results (2026-12-14, `spikes/spike-pi-model-store.ts`)

Temporary agent directory, fake provider, `ModelRuntime.create({ ...,
refreshOnCreate: false })`, then `registerProvider` and `refresh`:

| Step | Result |
|------|--------|
| A: first run, no store | cache phase `stored=none` returns `[]` (48 ms); network phase persists (`publish -> true`) and publishes `model-x:400000` |
| B: new runtime, same store, no network | cache phase `stored=1` restores `model-x:400000` in 34 ms |
| C: store plus changed live list | cache phase shows the old list (15 ms), network phase replaces it with `model-y:200000` |
| D: runtime observation | a cache-phase refresh requested through `refresh({ providers, allowNetwork: false })` persisted a changed context window (`publish -> true` in the cache phase) |
| E: fresh runtime after D | cache phase restores `model-y:123456`, the learned value |
| F: re-registration, no context object | calling `registerProvider` again with the same config started Pi's own cache-phase refresh; the callback persisted the learned window (`model-y:777777`), and a fresh runtime restored it (row G of the output) |
| provider of the models | all models carry the provider name they were registered under (`spike-prov`); nothing appeared under `mistral` |
| extra field | an unknown field on a persisted model survived the round trip when written and was dropped when the next write omitted it. The bridge does not rely on it. |

The `ms` figures include Pi's own work in a test process; they are not a
measurement of the bridge.

## Gaps and how the ADR handles them

- **No place for the Vibe alias.** It is volatile (ADR-0007) and must not be
  trusted from a cache anyway; the provider awaits a live discovery on first use
  (ADR-0032 rule 6).
- **No cache key for `vibeAcpPath` or the Vibe version.** The store is keyed by
  provider id only. The first live discovery replaces the list; the alias rule
  protects routing (ADR-0032 Consequences).
- **Cache-phase ordering is observed, not promised.** The implementation pins it
  with a test against the public `ModelRuntime` (ADR-0032 Consequences).
- **Minimum Pi version.** The interface exists in 1.10; the peer range `"*"`
  must move to `">=1.10.0"` (ADR-0032 rule 11).

## Learned context window (open decision 4 of the plan)

Vibe 3.2.3's model options carry no context window, max tokens or input types
(checked in the discovery log). The bridge enriches from
Pi's `mistral` registry by id and otherwise uses a 128 000 fallback. The
`usage_update.size` values in the bridge's logs are 200 000 and 400 000 for the
models seen. Persisting the learned value through the store therefore fixes the
displayed window and Pi's compaction threshold from frame 1; the spike shows the
mechanism (rows D and E).

## Refresh races: an awaited refresh() is not a barrier (2026-12-15)

Found while porting the bridge's test suite to the `refreshModels`
architecture: two contract tests intermittently failed although the
implementation was correct. `spikes/spike-pi-refresh-race.ts` drives Pi's
public `ModelRuntime` in a loop (300 runs) and pins the mechanism:

- **`registerProvider` starts a background cache-phase refresh.** A provider
  registered while Pi's model setup is still running gets an extra
  cache-phase refresh from `registerProvider` itself.
- **A superseded refresh returns before its list is applied.** Pi's refresh
  machinery works in generations (`supersedeProviderRefresh`,
  `publishProviderModels` in `pi-ai/dist/models.js`, Pi 1.10.0): when a newer
  refresh supersedes an older one, the older promise still resolves — but its
  result is discarded. Awaiting `refresh()` therefore proves nothing about
  which list Pi serves next.

Consequences the implementation and its tests rely on:

- The contract tests (`test/pi-model-store.test.ts`) and the ported suite
  never treat an awaited `refresh()` as a synchronization point; they poll
  for the observable outcome (`waitFor`) — the models a subsequent refresh
  serves, the store contents, or the spawn log.
- Re-registration on a list change is safe against this race: the callback
  serves the catalog's current state whenever Pi calls it, so a superseded
  generation cannot resurrect a stale list.

Verified against: Pi 1.10.0 (`@earendil-works/pi-ai` 1.10.0 dist),
`spikes/spike-pi-refresh-race.ts` (300 runs, failures reproduced before the
explanation, none after the tests stopped awaiting refresh as a barrier).
