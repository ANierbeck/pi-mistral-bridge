# Upstream Pi finding: startup refresh can return before provider models are published

Date: 2026-12-23
Related: [ADR-0032](../adr/0032-persisted-model-catalog-cache.md)
Verified against: repo commit `a1d7e4ee6a873006502b2ccb6574ebaf35690c67`,
`@earendil-works/pi-coding-agent` 1.11.0, `@earendil-works/pi-ai` 1.11.0

Status: committed local research note, 2026-12-23; not posted upstream. No upstream repository URL was present in the evidence, so none is invented here.

## Affected versions

- @earendil-works/pi-coding-agent 1.11.0
- @earendil-works/pi-ai 1.11.0

The ADR-0032 spike cited Pi 1.10.0. This investigation tested only the installed 1.11.0 packages; it did not test other versions. Earlier evidence recorded on Pi 1.10.0 is listed under "Prior evidence in this repository".

## Summary

During startup, extension providers are registered before Pi awaits a cache-phase refresh. Registration itself starts an unawaited refresh. Both refreshes load model configuration and rebuild providers. A later rebuild calls clearProviders(), which supersedes and aborts the provider refresh already in flight; in the failing interleaving that is the awaited one. A registerProvider() call made while a refresh is in flight also supersedes it directly (control flow item 3). The aborted refresh can return normally even though its provider callback has not published models. Initial model selection does not wait for the newer refresh.

The issue is therefore not merely that a refresh is slow: an awaited refresh can cease to be a barrier for model availability.

## Prior evidence in this repository

The supersession mechanism was already recorded here on Pi 1.10.0. This investigation did not rerun those earlier trials.

- [Refresh races: an awaited refresh() is not a barrier (2026-12-15)](2026-12-14-pi-native-model-store.md#refresh-races-an-awaited-refresh-is-not-a-barrier-2026-12-15) describes a superseded refresh returning before its list is applied.
- [spikes/spike-pi-refresh-race.ts](../../spikes/spike-pi-refresh-race.ts) drives the same register-then-awaited-refresh startup shape against a stored catalog.
- The `modelsOf` comment at [test/pi-model-store.test.ts:145-149](../../test/pi-model-store.test.ts#L145-L149) rejects an awaited refresh() as a barrier.

The older spike's stored-catalog callback returns immediately. The 2026-12-14 note reports reproduced failures over 300 runs but records no failure counts, whereas this investigation saw the model missing in 0 of 500 immediate-callback runs. The two results are not reconciled (see "Open evidence items before posting").

## Control flow evidence

Package-relative references are to the installed 1.11.0 dist files:

1. @earendil-works/pi-coding-agent/dist/core/agent-session-services.js:74 calls modelRuntime.registerProvider(...); line 111 subsequently awaits modelRuntime.refresh({ allowNetwork: false }) and discards the result.
2. @earendil-works/pi-coding-agent/dist/core/model-runtime.js:636-685 implements refresh(). It awaits ModelConfig.load() at line 641, calls rebuildProviders() at line 648, and awaits this.models.refresh(...) at line 657. The registration path called in item 1, registerProvider() (lines 716-734), fires void this.refresh({ allowNetwork: false }) at line 733; the native path, registerNativeProvider() (lines 686-695), does the same at line 694.
3. registerProvider() also supersedes directly, before it fires that refresh: it calls recomposeProvider() at line 730 (implemented at model-runtime.js:150-160), which calls models.setProvider(). @earendil-works/pi-ai/dist/models.js:56-59 implements setProvider(); its first statement is this.supersedeProviderRefresh(provider.id). A refresh already in flight for that provider is therefore aborted by the registerProvider() call itself. In the startup shape of item 1, registration (line 74) precedes the awaited refresh (line 111), so there the awaited refresh is superseded through the later rebuild in items 4 and 5.
4. model-runtime.js:180-186 implements rebuildProviders(); its first statement is this.models.clearProviders() at line 181.
5. @earendil-works/pi-ai/dist/models.js:64-69 implements clearProviders() by superseding each provider refresh. Lines 131-171 track generations/controllers and race queued work against the abort signal. Lines 184-239 implement refresh() and race the operation against the caller signal.
6. @earendil-works/pi-coding-agent/dist/core/provider-composer.js:535 drops a callback result when context.signal.aborted is set.
7. findInitialModel(), starting at @earendil-works/pi-coding-agent/dist/core/model-resolver.js:398, selects the initial model; the discovery branch is limited to providers with getDefaultModelId. No later wait for the superseding refresh was found in the inspected path.

The resulting interleaving is: the awaited startup refresh is in flight; the registration-triggered refresh finishes its config load later; its rebuild supersedes the awaited refresh; the awaited refresh returns after abort handling without waiting for the newer operation; model selection can then observe no published models.

## Synthetic reproduction evidence

A read-only scout ran the real Pi ModelRuntime with a synthetic provider, without the bridge, offline and without a models.json. It reproduced the register-then-awaited-refresh startup shape:

- Provider callback delayed by 60 ms: 71 of 300 runs returned from the awaited refresh before the model was available.
- Immediate callback: 0 of 500 runs showed the model missing.

These are synthetic trial counts, not a production frequency or user-impact rate. The controller inspected the cited control flow but did not independently rerun the 300/500 trials. The reproduction script should be attached to the upstream report before posting.

### Proposed regression test (not run)

This test is a design only; it has not been written or run.

1. Give the test provider a refreshModels callback that waits on a gate and then returns two models, `a` and `b`, so that the provider publishes both. Keep the gate closed.
2. Register the provider and wait until the registration-triggered refresh has entered the callback.
3. Start the original refresh with refresh({ allowNetwork: false }) and wait until it has entered the callback too.
4. Call registerProvider again while that discovery is in flight.
5. Assert that the original refresh does not settle, within a bounded wait, while the gate is closed.
6. Open the gate, await the original refresh, and assert that both `a` and `b` are present.

Expected on the affected code, from code reading and not observed: RED at step 5, because setProvider() supersedes the original refresh and lets it return while the gate is still closed.

## Impact on pi-mistral-bridge

ADR-0032 states that Pi awaits the cache phase at startup before picking the initial model (docs/adr/0032-persisted-model-catalog-cache.md:71) and explicitly relies on that ordering (line 140). The synthetic result contradicts the implied stronger assumption that return from the awaited refresh guarantees publication of the callback's models.

No user-facing symptom was reproduced. Statements about a fallback model, a non-interactive exit, or production frequency would currently be inference and should not be presented as observed facts. Cached-start risk, slow store reads, --list-models, --model, and --models were not established by this investigation.

The accepted ADR is immutable. Any bridge-side workaround requires a separate Proposed ADR and owner approval; this note proposes no workaround.

## Suggested upstream investigation

- Define whether refresh() must wait for the latest superseding generation before returning, or whether startup must explicitly await the registration-triggered refresh.
- Add the gated regression test above against the real ModelRuntime.
- Check all callers that treat refresh() as a publication barrier, not only initial model selection.

## Open evidence items before posting

- Reconcile the older spike's immediate-callback failures (Pi 1.10.0, no failure counts) with this investigation's 0 of 500 immediate-callback runs.
- Attach the synthetic reproduction script and its exact package versions.
- Independently rerun the reproduction and the proposed regression test.
- Confirm the upstream issue tracker and supported report format.
- Reproduce or explicitly omit any claimed user-facing symptom.
