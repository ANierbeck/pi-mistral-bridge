# Upstream Pi finding: startup refresh can return before provider models are published

Date: 2026-12-23
Related: [ADR-0032](../adr/0032-persisted-model-catalog-cache.md)
Verified against: repo commit `a1d7e4ee6a873006502b2ccb6574ebaf35690c67`,
`@earendil-works/pi-coding-agent` 1.11.0, `@earendil-works/pi-ai` 1.11.0

Status: committed local research note, 2026-12-23; not posted upstream. The installed @earendil-works/pi-coding-agent 1.11.0 package.json names the upstream repository: repository.url git+https://github.com/earendil-works/pi.git, repository.directory packages/coding-agent.

## Affected versions

- @earendil-works/pi-coding-agent 1.11.0
- @earendil-works/pi-ai 1.11.0

The ADR-0032 spike cited Pi 1.10.0. This investigation tested only the installed 1.11.0 packages; it did not test other versions. Earlier evidence recorded on Pi 1.10.0 is listed under "Prior evidence in this repository".

## Summary

During startup, extension providers are registered before Pi awaits a cache-phase refresh. Registration itself starts an unawaited refresh. Both refreshes load model configuration and rebuild providers. The following interleaving is inferred from the code, not instrumented. A later rebuild calls clearProviders(), which supersedes and aborts the provider refresh already in flight; in the failing interleaving that is the awaited one. A registerProvider() call made while a refresh is in flight also supersedes it directly (control flow item 3). The aborted refresh can return normally even though its provider callback has not published models. Initial model selection does not wait for the newer refresh.

The issue is therefore not merely that a refresh is slow: an awaited refresh can cease to be a barrier for model availability.

## Prior evidence in this repository

The supersession mechanism was already recorded here on Pi 1.10.0. This investigation did not rerun those earlier trials.

- [Refresh races: an awaited refresh() is not a barrier (2026-12-15)](2026-12-14-pi-native-model-store.md#refresh-races-an-awaited-refresh-is-not-a-barrier-2026-12-15) describes a superseded refresh returning before its list is applied.
- [spikes/spike-pi-refresh-race.ts](../../spikes/spike-pi-refresh-race.ts) drives the same register-then-awaited-refresh startup shape against a stored catalog.
- The `modelsOf` comment at [test/pi-model-store.test.ts:145-149](../../test/pi-model-store.test.ts#L145-L149) rejects an awaited refresh() as a barrier.

The older spike's stored-catalog callback returns immediately. The 2026-12-14 note reports reproduced failures over 300 runs but records no failure counts, whereas the separate synthetic investigation (see "Synthetic reproduction evidence") saw the model missing in 0 of 500 immediate-callback runs. The two results are not reconciled (see "Open evidence items before posting").

## Control flow evidence

Package-relative references are to the installed 1.11.0 dist files:

These are the unbundled library files. The CLI bundle that package.json maps bin.pi to (dist/bundle/cli.js) was not inspected, and the line numbers here are not claimed for it.

1. @earendil-works/pi-coding-agent/dist/core/agent-session-services.js:74 calls modelRuntime.registerProvider(...); line 111 subsequently awaits modelRuntime.refresh({ allowNetwork: false }) and discards the result.
2. @earendil-works/pi-coding-agent/dist/core/model-runtime.js:636-685 implements refresh(). It awaits ModelConfig.load() at line 641, calls rebuildProviders() at line 648, and awaits this.models.refresh(...) at line 657. The registration path called in item 1, registerProvider() (lines 716-734), fires void this.refresh({ allowNetwork: false }) at line 733; the native path, registerNativeProvider() (lines 686-695), does the same at line 694.
3. registerProvider() also supersedes directly, before it fires that refresh: it calls recomposeProvider() at line 730 (implemented at model-runtime.js:150-160), which calls models.setProvider(). @earendil-works/pi-ai/dist/models.js:56-59 implements setProvider(); its first statement is this.supersedeProviderRefresh(provider.id). A refresh already in flight for that provider is therefore aborted by the registerProvider() call itself. In the startup shape of item 1, registration (line 74) precedes the awaited refresh (line 111), so there the awaited refresh is superseded through the later rebuild in items 4 and 5.
4. model-runtime.js:180-186 implements rebuildProviders(); its first statement is this.models.clearProviders() at line 181.
5. @earendil-works/pi-ai/dist/models.js:64-69 implements clearProviders() by superseding each provider refresh. Lines 131-171 track generations/controllers and race queued work against the abort signal. Lines 184-239 implement refresh(). Each provider operation is raced against a signal that combines the caller signal with the controller of that provider's generation, which supersession aborts (lines 194 and 216), so supersession ends the wait without waiting for the callback. The outer aggregate of all providers is raced against the caller signal alone (line 232).
6. An aborted provider refresh does not end ModelRuntime.refresh(). After this.models.refresh(...) returns, a call without options.providers (the startup shape of item 1) still updates the snapshot and awaits this.queueAvailabilityRefresh(signal) (model-runtime.js:675-682). Supersession does not abort that signal, which combines only the caller signal and the runtime lifetime signal (line 638). The pass (lines 195-234) awaits getAvailable(), checkAuth() for every provider and credentials.list(). It does not wait for the superseding provider refresh.
7. @earendil-works/pi-coding-agent/dist/core/provider-composer.js:535 drops a callback result when context.signal.aborted is set.
8. findInitialModel(), starting at @earendil-works/pi-coding-agent/dist/core/model-resolver.js:398, selects the initial model; the discovery branch is limited to providers with getDefaultModelId. No later wait for the superseding refresh was found in the inspected path.

The interleaving inferred from the code (not instrumented) is: the awaited startup refresh is in flight; the registration-triggered refresh finishes its config load later; its rebuild supersedes the awaited refresh; the awaited refresh finishes abort handling, runs its own availability pass (item 6) and returns without waiting for the newer operation; model selection can then observe no published models. The relative completion order of the two config loads was inferred, not measured.

## Synthetic reproduction evidence

A separate read-only investigation ran the real Pi ModelRuntime with a synthetic provider, without the bridge, offline and without a models.json. It reproduced the register-then-awaited-refresh startup shape:

- Provider callback delayed by 60 ms: 71 of 300 runs returned from the awaited refresh before the model was available.
- Immediate callback: 0 of 500 runs showed the model missing.

These are synthetic trial counts, not a production frequency or user-impact rate. The author of this note inspected the cited control flow but did not independently rerun the 300/500 trials. The reproduction script should be attached to the upstream report before posting.

### Proposed regression tests (not run)

These are designs only; none has been written or run. Which fix upstream should make is open, and the two contracts below need different tests.

Every design below, including the setProvider() variant and the startup-level one, must create its runtime with ModelRuntime.create(), passing `modelsPath: null` and a test credential store as `credentials`. In Pi 1.11.0, `modelsPath: null` selects no file config and an InMemoryCodingAgentModelsStore (model-runtime.js:84-89), which prevents the test from reading or writing real on-disk model configuration and catalogs. Omitting modelsPath instead selects the developer's agent models.json and a file-backed models-store.json next to it.

#### Proposed: refresh() waits for the latest superseding generation (later-rebuild path)

This design tests one proposed contract: an older refresh() waits for the latest superseding generation. Its bounded-wait assertion is specific to that contract and is not a universal test for every possible fix. It supersedes through rebuildProviders() and clearProviders(), as the startup failure does.

1. Give the test provider a refreshModels callback that records each invocation and its context.signal, waits on a gate that belongs to that invocation alone and then returns two models, `a` and `b`, so that the provider publishes both. All gates start closed.
2. Create the runtime with ModelRuntime.create(), passing `modelsPath: null` and a test credential store as its `credentials` option. The store's list() records when a call made by the original refresh has been entered and has returned. An AsyncLocalStorage context set around that one refresh() call can identify those calls.
3. Register the provider and wait, within a bounded wait, until the registration-triggered refresh has entered the callback (invocation 1).
4. Start the original refresh with refresh({ allowNetwork: false }) without awaiting it, and wait, within a bounded wait, until it has entered the callback too (invocation 2).
5. Start a second refresh({ allowNetwork: false }), also without awaiting it.
6. Prove that the later rebuild has superseded the original refresh: wait, within a bounded wait, until the context.signal of invocation 2 is aborted and the second refresh has entered the callback (invocation 3, the latest generation).
7. Open the gates of invocations 1 and 2 and keep the gate of invocation 3 closed. A refresh() that merely waits for its own superseded callback can then finish, so it cannot pass for one that waits for the latest generation.
8. Wait, within a bounded wait, until the list() call of the original refresh has returned. An expired wait is not a failure here: a fix may wait for the latest generation before the availability pass.
9. Assert that the original refresh does not settle, within a further bounded wait, while the gate of invocation 3 is closed. This wait has to cover the rest of the post-abort availability pass (control flow item 6).
10. Open the gate of invocation 3, await the original refresh within a bounded wait, and assert that both `a` and `b` are present.

Step 9 is not deterministic. ModelRuntime.refresh() still awaits its availability pass after the abort, and list() is only one of the operations in that pass, so a bound that is too short reports "pending" on affected code and the test passes falsely. Step 8 synchronizes with the part of the pass that the test can observe through the public `credentials` option; it does not remove the time bound. A pass of this test is not to be trusted until the same test, with the same bounds, has been observed RED on the affected code.

Expected on the affected code, from code reading and not observed: RED at step 9, because clearProviders() supersedes the original refresh and lets it return, after its availability pass, while the gate of invocation 3 is still closed.

#### Proposed variant: direct setProvider() supersession (not the startup path)

Keep the isolated runtime of step 2 (`modelsPath: null`). Replace step 5 with a second registerProvider() call, and in step 6 wait for the callback entry of the refresh that call triggers (invocation 3). The gates stay per invocation: open those of invocations 1 and 2, keep that of invocation 3 closed while asserting that the original refresh remains pending, and only then open it. This exercises the direct supersession through recomposeProvider() and setProvider() (control flow item 3). It does not exercise the startup path, where a later rebuild supersedes the awaited refresh. The limit on the time bound in step 9 applies here too. Expected on the affected code, from code reading and not observed: RED at step 9, because setProvider() supersedes the original refresh and lets it return while the gate of invocation 3 is still closed.

#### Proposed startup-level requirement: startup awaits the registration-triggered refresh

For the alternative fix, where startup awaits the registration-triggered refresh, a separate test has to run at startup level:

- Create the runtime with `modelsPath: null` and a test credential store, as above. createAgentSessionServices() otherwise builds its own runtime with the agent directory's models.json (agent-session-services.js:56-60), so a test that goes through it must pass the isolated runtime as its `modelRuntime` option.
- The isolated runtime is not enough: `modelsPath: null` does not isolate settings or extensions. createAgentSessionServices() still creates a SettingsManager and a DefaultResourceLoader from `cwd` and `agentDir` and awaits its reload() (agent-session-services.js:54-69). The test must therefore also pass a new, empty temporary `cwd` and a new, empty temporary `agentDir`, and supply the test provider through `resourceLoaderOptions.extensionFactories`. It then cannot load the developer's settings or installed extensions, so the injected runtime does not refresh their providers; refreshing them could start the real vibe-acp, which unit tests must never do.
- Use a gated callback returning `a` and `b`. Here all invocations can share one gate, because this test does not distinguish generations. Keep the gate closed until startup reaches initial model selection or a bounded wait expires, then open it.
- Assert that both `a` and `b` are present when startup reaches initial model selection.
- Do not require the superseded original refresh itself to remain pending.
- A pass is evidence only if the same test fails on the affected code, which depends on the later rebuild superseding the awaited refresh. How to force that ordering from a startup-level test is open.

## Impact on pi-mistral-bridge

ADR-0032 states that Pi awaits the cache phase at startup before picking the initial model (docs/adr/0032-persisted-model-catalog-cache.md:71) and explicitly relies on that ordering (line 140). The synthetic result contradicts the implied stronger assumption that return from the awaited refresh guarantees publication of the callback's models.

What was reproduced is the synthetic cache-phase result above: with a real ModelRuntime and no models.json, the awaited refresh returned before the model was available. No end-to-end user-facing symptom was reproduced with the bridge or the Pi CLI. Statements about a fallback model, a non-interactive exit, or production frequency would currently be inference and should not be presented as observed facts. The user-facing impact was not established for the first run without a stored snapshot (ADR-0032 rule 3) or for modelCache: false, which takes that path on every start. It was also not established for cached starts, slow store reads, --list-models, --model, or --models.

The accepted ADR is immutable. Any bridge-side workaround requires a separate Proposed ADR and owner approval; this note proposes no workaround.

## Suggested upstream investigation

- Define whether refresh() must wait for the latest superseding generation before returning, or whether startup must explicitly await the registration-triggered refresh.
- Add the gated regression test above that matches the chosen contract, against the real ModelRuntime.
- Check all callers that treat refresh() as a publication barrier, not only initial model selection.

## Open evidence items before posting

- Reconcile the older spike's immediate-callback failures (Pi 1.10.0, no failure counts) with the 0 of 500 immediate-callback runs of the separate synthetic investigation.
- Attach the synthetic reproduction script and its exact package versions.
- Record the exact availability probe and the stored-snapshot precondition of the synthetic reproduction before posting; the reproduction script is not yet attached.
- Independently rerun the reproduction, and run the proposed regression test that matches the chosen contract.
- Confirm the issue tracker and supported report format for the identified upstream repository (github.com/earendil-works/pi); neither is confirmed.
- Reproduce or explicitly omit any claimed user-facing symptom.
