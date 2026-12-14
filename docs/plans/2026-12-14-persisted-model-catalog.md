# Persisted model catalog through Pi's model store

## Status

Done (2026-12-14; implementation, review fixes and docs complete on the
release branch `feat/persisted-model-catalog`). Still pending before the
0.5.0 release: the owner-approved integration run against the real
`vibe-acp` (one discovery, no prompt). Companion ADR:
[ADR-0032](../adr/0032-persisted-model-catalog-cache.md) (Accepted 2026-12-14).
Target release: **0.5.0** (minor: new startup behaviour, new config key, raised
Pi peer range). Not part of 0.4.1, which is bugfixes only.
Owner decisions 2026-12-14: fix issue #88 and release as 0.5.0; the open
decisions were answered (section "Decisions taken"); use Pi's own store, no
bridge-owned file; the owner approved the ADR and the start of implementation.

## Problem

Issue [#88](https://github.com/ANierbeck/pi-mistral-bridge/issues/88): every Pi
start blocks in the extension factory on a model discovery (short-lived
`vibe-acp`, `initialize` + `session/new`): 2.3–2.7 s per run in the bridge's
own logs (121 runs), 3–10 s in the reporter's runs, `startupDiscoveryTimeoutMs`
(10 s) reached on cold starts. Short-lived commands pay the same cost. Pi picks
the initial model before a late discovery finishes, so `defaultProvider:
"mistral-bridge"` and session resume can fall back to another provider.
Separately, the context window is learned only at runtime and starts at a
128 000 fallback although the observed sizes are 200 000 and 400 000.

## Solution

Implement ADR-0032: register the provider with `refreshModels`; serve the list
from Pi's persisted snapshot in the cache phase; discover and persist in the
network phase; never persist the Vibe alias; wait for a live discovery on the
first turn.

### Decisions taken (owner, 2026-12-14)

1. **Config knob:** yes, `modelCache` (boolean, default `true`).
2. **Stale alias on the first turn:** option (a), wait for the in-flight live
   discovery, bounded by the discovery timeout.
3. **Cache key (version/path):** the best option is no key. Pi's store has no
   key beyond the provider id; the first live discovery replaces the list and
   the alias rule protects routing. The `vibe-acp` version is shown in the
   doctor from the last live `initialize`, not stored.
4. **Learned context window:** persist it. Checked: Vibe reports no capability
   data, the fallback is 128 000, the logs show 200 000 and 400 000; the spike
   (rows D–F of the research note) persists the value through a cache-phase
   refresh and restores it in a fresh process.
5. **Pi's own store:** use it (it has a documented public interface). No
   bridge-owned file.
6. **No stored Pi context:** a learned context window is persisted by calling
   `pi.registerProvider` again with the unchanged configuration; Pi then runs
   the cache-phase refresh itself. The bridge keeps no `ctx` (owner direction
   2026-12-14: holding it would be poor design). Verified in the spike, row F.
7. **Minimum Pi version:** raise the `@earendil-works/pi-coding-agent` peer
   range from `"*"` to `">=1.10.0"` in 0.5.0 (ADR-0032 rule 11). No fallback
   path for older Pi versions.

### Changes by file

| File | Change |
|------|--------|
| `src/models.ts` | Map stored Pi models to the bridge's `ProviderModelConfig` and back (`api`, `provider`, `baseUrl` supplied from the bridge constants); `ModelCatalog` gets `applyStored(models)` (source `cache`), `ensureLive()` (shared in-flight discovery, awaited by the provider), `lastLiveAt`, and persists when the list changed. The alias map is filled from live discovery only. |
| `src/index.ts` | One `registerProvider` with `refreshModels` and no static `models`. Cache phase: `stored` present → return it, no spawn; absent → one bounded discovery (`startupDiscoveryTimeoutMs`) as today, then persist. Network phase: discovery, `context.publish({ persist })`, return the live list. Remove the factory's blocking `startupReady` for the cached case. `session_start`: start the refresh timer (no context object is stored). A learned context window or a timer refresh that changed the list is persisted by re-registering the provider with the unchanged config, which makes Pi run its cache-phase refresh. |
| `src/provider.ts` | Before routing a turn, await `ensureLive()` when no live alias map exists; unknown API id after live discovery → turn fails with the `/mistral-bridge.models refresh` hint. |
| `src/config.ts` | `modelCache` (default `true`) with validation; `false` ignores `stored`, persists nothing. |
| `src/commands.ts` | Doctor: list source (`cache`/`live`), age of the last live discovery, Vibe version from the last live `initialize`. |
| `src/acp-client.ts`, `src/vibe-protocol.ts` | Expose `agentInfo.version` from the `initialize` result (not read today); the field lives in `vibe-protocol.ts` (AGENTS.md §16). |
| `package.json` | `peerDependencies` for `@earendil-works/pi-coding-agent`: `"*"` → `">=1.10.0"`. |
| `AGENTS.md` §6 | Wording: the list is delivered by `refreshModels`; intent (own provider only, never shadow) unchanged. Rules change by commit (§2). |
| `README.md` | Startup text ("Models appear only after the first discovery"), config table (`modelCache`, `startupDiscoveryTimeoutMs`, `modelRefreshIntervalMs`), doctor row, Pi minimum version. |
| `CHANGELOG.md` | `0.5.0`: Added (`modelCache`, doctor source), Changed (startup, peer range). |
| `docs/adr/README.md` | Index row for 0032; relation to 0005/0008 recorded there only (§12). |

### Red-first test list

New `test/pi-model-store.test.ts` drives the real `ModelRuntime` of the pinned
devDependency (public export) with a temporary agent directory; the ACP side is
the existing fake agent (AGENTS.md §4: no network, no real `vibe-acp`).

1. Start with a stored snapshot: the models are registered after the cache
   phase, the fake spawn count is 0. (red: the factory discovers on every start)
2. Start without a snapshot: one bounded discovery, the result is persisted,
   a second runtime restores it without a spawn.
3. Network phase: discovery runs, the live list replaces the stored one and is
   persisted; `PI_OFFLINE` is not read by the bridge.
4. The Vibe alias is not persisted: the stored models contain no alias field;
   the first turn after a cached start awaits the live discovery and routes by
   the live alias. (red: aliases would otherwise come from the store)
5. A model missing from the live discovery fails its turn with the hint.
6. Learned context window: `usage_update.size` changes the in-memory list, a
   re-registration makes Pi's cache-phase refresh persist it, a fresh runtime shows the learned value.
7. Failed or empty discovery never overwrites the snapshot.
8. `modelCache: false`: `stored` ignored, nothing persisted.
9. Pin the Pi contract: the cache phase completes before the initial model is
   picked, and `stored` round-trips; the test fails if Pi changes either.
10. Doctor shows source, age and version; no model-store content.

### Gates

`npx tsc --noEmit`, `npm run lint`, `npm run format:check`, `npx vitest run`,
`npm run test:coverage` (thresholds unchanged), `npm run build`.

### Integration (owner-approved only)

One real discovery against `vibe-acp` 3.2.3 to fill a real snapshot and measure
the cached start. No prompt, so no model usage (ADR-0005), but it runs the real
process: it needs the owner's explicit approval naming the run (AGENTS.md §4).

## Open decisions

1. **First-run timeout.** With no snapshot the blocking path bounded by
   `startupDiscoveryTimeoutMs` stays. Recommendation: keep it as is.

## Verified against

- Bridge commit `e2f440d`; `vibe-acp` 3.2.3; Pi 1.10.0.
- Pi's code and docs, the spike results and the model-option facts: see the
  [research note](../research/2026-12-14-pi-native-model-store.md).
- Issue #88 (external reporter, 0 comments when read). The reporter's numbers are
  reproduced in shape by the bridge's logs, not re-measured by us; his prototype
  figure for a cached factory is not verified here.
- Not verified: the cached-start time of the real bridge (needs the integration
  run), behaviour of Pi versions other than 1.10.0, the cache-phase ordering as
  a documented contract (observed in code, pinned by test 9).
