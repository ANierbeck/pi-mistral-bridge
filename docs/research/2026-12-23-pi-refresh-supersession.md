# Upstream Pi finding: startup refresh can return before provider models are published

Status: committed local research note, 2026-12-23; not posted upstream. No upstream repository URL was present in the evidence, so none is invented here.

## Affected versions

- @earendil-works/pi-coding-agent 1.11.0
- @earendil-works/pi-ai 1.11.0

The ADR-0032 spike cited Pi 1.10.0. This finding is against the installed 1.11.0 packages; behavior on other versions has not been tested.

## Summary

During startup, extension providers are registered before Pi awaits a cache-phase refresh. Registration itself starts an unawaited refresh. Both refreshes load model configuration and rebuild providers. A later rebuild calls clearProviders(), which supersedes and aborts the earlier provider refresh. The aborted refresh can return normally even though its provider callback has not published models. Initial model selection does not wait for the newer refresh.

The issue is therefore not merely that a refresh is slow: an awaited refresh can cease to be a barrier for model availability.

## Control flow evidence

Package-relative references are to the installed 1.11.0 dist files:

1. @earendil-works/pi-coding-agent/dist/core/agent-session-services.js:74 calls modelRuntime.registerProvider(...); line 111 subsequently awaits modelRuntime.refresh({ allowNetwork: false }) and discards the result.
2. @earendil-works/pi-coding-agent/dist/core/model-runtime.js:636-685 implements refresh(). It awaits ModelConfig.load() at line 641, calls rebuildProviders() at line 648, and awaits this.models.refresh(...) at line 657. The registration path called in item 1, registerProvider() (lines 716-734), fires void this.refresh({ allowNetwork: false }) at line 733; the native path, registerNativeProvider() (lines 686-695), does the same at line 694.
3. model-runtime.js:180-185 implements rebuildProviders(); its first statement is this.models.clearProviders() at line 181.
4. @earendil-works/pi-ai/dist/models.js:64-66 implements clearProviders() by superseding each provider refresh. Lines 131-170 track generations/controllers and race queued work against the abort signal. Lines 184-232 implement refresh() and race the operation against the caller signal.
5. @earendil-works/pi-coding-agent/dist/core/provider-composer.js:535 drops a callback result when context.signal.aborted is set.
6. @earendil-works/pi-coding-agent/dist/core/model-resolver.js:398-417 implements findInitialModel(); the discovery branch is limited to providers with getDefaultModelId. No later wait for the superseding refresh was found in the inspected path.

The resulting interleaving is: the awaited startup refresh is in flight; the registration-triggered refresh finishes its config load later; its rebuild supersedes the first refresh; the first refresh returns after abort handling without waiting for the newer operation; model selection can then observe no published models.

## Synthetic reproduction evidence

A read-only scout ran the real Pi ModelRuntime with a synthetic provider, without the bridge, offline and without a models.json. It reproduced the register-then-awaited-refresh startup shape:

- Provider callback delayed by 60 ms: 71 of 300 runs returned from the awaited refresh before the model was available.
- Immediate callback: 0 of 500 runs showed the model missing.

These are synthetic trial counts, not a production frequency or user-impact rate. The controller inspected the cited control flow but did not independently rerun the 300/500 trials. The reproduction script should be attached to the upstream report before posting.

A focused regression test was designed but not run: gate the provider callback, start a refresh, call registerProvider while discovery is in flight, release the gate, await the original refresh, and assert that both models are present. On the affected code, the expected RED result is an empty model list.

## Impact on pi-mistral-bridge

ADR-0032 states that Pi awaits the cache phase at startup before picking the initial model (docs/adr/0032-persisted-model-catalog-cache.md:71) and explicitly relies on that ordering (line 140). The synthetic result contradicts the implied stronger assumption that return from the awaited refresh guarantees publication of the callback's models.

No user-facing symptom was reproduced. Statements about a fallback model, a non-interactive exit, or production frequency would currently be inference and should not be presented as observed facts. Cached-start risk, slow store reads, --list-models, --model, and --models were not established by this investigation.

The accepted ADR is immutable. Any bridge-side workaround requires a separate Proposed ADR and owner approval; this note proposes no workaround.

## Suggested upstream investigation

- Define whether refresh() must wait for the latest superseding generation before returning, or whether startup must explicitly await the registration-triggered refresh.
- Add the gated regression test above against the real ModelRuntime.
- Check all callers that treat refresh() as a publication barrier, not only initial model selection.

## Open evidence items before posting

- Attach the synthetic reproduction script and its exact package versions.
- Independently rerun the reproduction and the proposed regression test.
- Confirm the upstream issue tracker and supported report format.
- Reproduce or explicitly omit any claimed user-facing symptom.
