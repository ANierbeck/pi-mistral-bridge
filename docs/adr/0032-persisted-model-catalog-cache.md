# 0032 — Persisted model catalog through Pi's own model store

## Status

Accepted (2026-12-14). Revisits ADR-0008 §5 (in-memory catalog, no cache file)
and completes the cache that ADR-0005 described but the code never implemented.
ADR-0005 and ADR-0008 stay unchanged (§12); the index records the relation.
The owner directed the use of Pi's own mechanism instead of a bridge-owned file
and answered the plan's open decisions on the same day. Research:
[2026-12-14-pi-native-model-store](../research/2026-12-14-pi-native-model-store.md).
Plan: [2026-12-14-persisted-model-catalog](../plans/2026-12-14-persisted-model-catalog.md).

## Context

ADR-0008 §5 dropped the on-disk catalog because re-discovery is one
`initialize` + `session/new` with no prompt, so "a cache adds staleness risk
without measurable benefit". Issue #88 measured the benefit:

- Every Pi start blocks in the extension factory on the first discovery. The
  bridge's own logs show 121 discovery runs, each about 2.3–2.7 s, with the
  `initialize` round trip alone about 1.6 s. Cold runs reach
  `startupDiscoveryTimeoutMs` (10 s) and emit `discovery-slow`.
- Short-lived commands (`pi --list-models`, `-p`, subagents) pay the same cost.
- Pi picks the initial model right after loading. If the bridge models are not
  registered by then, `defaultProvider: "mistral-bridge"` and session resume
  fall back to another provider.
- Vibe's model options carry no context window, max tokens or input types
  (checked in the 3.2.3 discovery log). The context window is learned only at runtime from `usage_update.size`; until
  then the bridge uses a 128 000 fallback, while the sizes seen in the logs are
  200 000 and 400 000.

Pi 1.10 offers exactly this mechanism for providers whose catalog comes from a
live service: a documented `refreshModels` callback on `registerProvider` with a
Pi-owned persisted snapshot (`context.stored`, `context.publish({ persist })`).
The owner decided on 2026-12-14 to use what Pi provides instead of inventing a
second store, as long as it is a proper public interface.

## Decision Drivers

- Use Pi's public, documented interface; do not import, copy or reach into Pi
  internals (AGENTS.md §6). The decision must not rest on undocumented
  behaviour without a test that fails when it changes.
- Frame-1 model selection: the models must be registered before Pi picks the
  initial model.
- Bounded, visible staleness.
- Routing correctness: the Vibe alias is volatile (ADR-0007) and must never be
  trusted from a cache.
- No secrets, prompts or session content in what is stored (AGENTS.md §8, §14).
- No dependence on Vibe internals (AGENTS.md §16).

## Options Considered

1. **Keep the in-memory catalog (ADR-0008 §5).** 2.3–10 s on every start.
2. **Bridge-owned cache file.** Full control, but a second store next to the one
   Pi already provides, with its own schema, atomic write, location rules
   (ADR-0029) and version handling. Rejected by the owner's direction.
3. **Pi's persisted catalog through `refreshModels`.** Chosen. Verified by a
   spike against Pi 1.10.0 (see the research note).
4. **Lower `startupDiscoveryTimeoutMs`.** Rejected in the issue: the initial
   model is picked before a late discovery finishes.
5. **Read Vibe's `~/.vibe/model_catalog_cache.json`.** Rejected: depends on
   Vibe's internal file format (AGENTS.md §16).

## Decision

Option 3, with these rules.

1. **One publication point.** The bridge registers its provider once, with a
   `refreshModels` callback and no static `models`. The callback is the only
   way the model list reaches Pi.
2. **Cache phase** (`context.allowNetwork === false`; Pi awaits it at startup
   before it picks the initial model). With a stored snapshot the callback
   returns the stored models immediately and spawns nothing. Stored entries are
   mapped back through the same path as a live discovery, so enrichment and
   thinking levels are identical.
3. **First run without a snapshot** (cache phase, `stored` undefined): the
   callback runs one discovery, bounded by `startupDiscoveryTimeoutMs`, exactly
   as the factory does today, and persists the result. On timeout it returns an
   empty list and the finished discovery is published afterwards.
4. **Network phase** (`context.allowNetwork === true`; Pi runs it in
   interactive mode unless `PI_OFFLINE` is set, and when the model selector
   opens): the callback runs a discovery, returns the live list and persists it
   with `context.publish({ persist })`. Pi owns the offline switch; the bridge
   does not read `PI_OFFLINE` itself.
5. **What is persisted:** the Pi model objects the bridge registers (id, name,
   input, reasoning, thinking-level map, cost, context window, max tokens, plus
   the fields Pi requires: `api`, `provider`, `baseUrl`). **The Vibe alias is
   not persisted.** The alias map comes from live discovery only. Persistence
   is written only when the list changed, and a failed or empty discovery never
   overwrites a snapshot (existing rule of ADR-0005).
6. **Alias on first use.** A turn needs the alias of its model. If no live
   discovery has completed in this process, the provider awaits the in-flight
   discovery, or starts one, and then uses the live map. A model that the live
   discovery no longer reports fails the turn with a message that names
   `/mistral-bridge.models refresh`. The wait is bounded by the discovery
   timeout.
7. **Runtime observations.** The context window learned from `usage_update.size`
   becomes part of the stored models. When it changes, the bridge calls
   `pi.registerProvider` again with its unchanged configuration (documented as
   taking effect immediately after load). Pi then runs a cache-phase refresh on
   its own, and the callback persists the current in-memory list. The bridge
   keeps no Pi context object: the only handle it uses is the `pi` object it
   received in the factory. A fresh Pi start then shows the real window from
   frame 1 instead of the 128 000 fallback. That a re-registration starts a
   refresh is observed in Pi's code, not documented; a test pins it.
8. **Staleness.** A stored list is replaced as soon as a discovery succeeds, at
   the latest by the network phase of the next interactive start or by the
   background refresh (`modelRefreshIntervalMs`, started at `session_start`,
   not in the factory). Cache age alone never invalidates the snapshot.
9. **Escape hatch.** A boolean `modelCache` in `mistral-bridge.json` (default
   `true`). When `false`, the callback ignores `stored`, persists nothing and
   the first-run path (rule 3) runs on every start.
10. **Visibility.** `/mistral-bridge.doctor` reports the list source
    (`cache` or `live`), the age of the last live discovery and the Vibe
    version from the last live `initialize` (`agentInfo.version`, not stored).
11. **Minimum Pi version.** `refreshModels` and the model store exist in
    Pi 1.10. The peer range moves from `"*"` to `">=1.10.0"` in the release that
    ships this, because an older Pi would never refresh the list.
12. **AGENTS.md §6** says the bridge always registers the full, current model
    list. With `refreshModels` the list is delivered by the callback; the
    wording is updated in the implementation PR (§2), the intent (own provider
    only, never shadow another) is unchanged.

## Consequences

- A start with a snapshot spawns no `vibe-acp` for the list. The spike restored
  a stored catalog in 15–48 ms including Pi's own work; the figure for the real
  bridge is measured in the owner-approved integration run, not claimed here.
- One store, owned and located by Pi (`models-store.json`, keyed by provider
  id). ADR-0029 needs nothing, and the bridge writes no file of its own.
- Staleness is bounded: in interactive mode the list is corrected right after
  start; in `-p` and subagent runs it is corrected when the first turn needs the
  alias. A model that Vibe retired can still be listed until then.
- A first turn after a start with a snapshot can wait for one discovery (about
  2.5 s) when no interactive network phase has produced the alias map yet. This
  moves the cost from every start to the first turn of a process.
- A change of `vibeAcpPath` is not a cache key: the store has none. The first
  live discovery replaces the list, and the alias rule (6) prevents routing on
  stale data.
- The behaviour relies on Pi awaiting the cache-phase refresh before picking the
  initial model. That ordering is observed in Pi's code and pinned by the spike,
  not promised by its documentation. The implementation adds a test against the
  public `ModelRuntime` of the pinned devDependency that fails when the order or
  the `stored` round trip changes.
- Stored models may carry extra fields; the spike showed that unknown fields
  survive a round trip, but the bridge does not use that.
- Real-Vibe verification (one discovery, no prompt) needs the owner's explicit
  approval per run (AGENTS.md §4).
