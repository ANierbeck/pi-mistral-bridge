# 0032 — Persisted model catalog for fast startup

## Status

Proposed (2026-12-14). Revisits ADR-0008 §5 (the in-memory catalog, no
cache file) and completes the cache mechanism that ADR-0005
described but never implemented. ADR-0005 and ADR-0008 stay unchanged (§12);
the index records the relation. Research:
[2026-12-14-pi-native-model-store](../research/2026-12-14-pi-native-model-store.md).
Plan: [2026-12-14-persisted-model-catalog](../plans/2026-12-14-persisted-model-catalog.md).

## Context

ADR-0008 §5 dropped the on-disk catalog on the grounds that re-discovery costs
one `initialize` + `session/new` with no prompt and no model usage, so a cache
"adds staleness risk without measurable benefit". Issue #88 measured the
benefit:

- Every Pi start blocks in the extension factory on the first discovery. The
  bridge's own logs show 121 discovery runs; each took about 2.3–2.7 s, with
  the `initialize` round trip alone about 1.6 s.
- Cold or slow runs hit `startupDiscoveryTimeoutMs` (10 s) and emit
  `discovery-slow`.
- Short-lived commands (`pi --list-models`, `-p`, subagents) pay the same cost
  on every call.
- Pi resolves `findInitialModel()` right after the factory. If the bridge
  models are not registered by then, `defaultProvider: "mistral-bridge"` and
  session resume fall back to another provider and do not switch back.

The staleness argument of ADR-0008 still holds, but it can be bounded: the
cache is served immediately and replaced by a background refresh, so a stale
list lasts at most until the refresh completes.

## Decision Drivers

- Frame-1 model selection: the bridge models must be registered before Pi
  picks the initial model.
- Staleness must stay bounded and visible (`/mistral-bridge.doctor` shows the
  source and age of the list).
- Routing correctness: the Vibe alias is volatile (ADR-0007). A cached alias
  must never be trusted beyond the refresh that replaces it.
- No dependence on Vibe internals (AGENTS.md §16): the cache is written by the
  bridge from ACP data only; `~/.vibe/` is never read.
- No secrets, prompts or session content in the file (AGENTS.md §8, §14).
- File locations follow Pi's agent directory (ADR-0029).
- Works on any Pi version the bridge supports (peer range `"*"`).

## Options Considered

1. **Keep the in-memory catalog (ADR-0008 §5).** Status quo: 2.3–10 s on every
   start, in every short-lived command.
2. **Bridge-owned cache file, stale-while-revalidate.** Chosen. Full control of
   alias and version keying; works on any Pi version.
3. **Pi-native persisted catalog** (`refreshModels` + `context.stored` +
   `publish({ persist })`, Pi 1.10). Elegant and Pi-owned, but the store is
   keyed by provider id only, the stored model objects have no field for the
   Vibe alias (unverified whether extra fields survive), the path needs a
   spike to confirm startup ordering, and older Pi versions would silently
   never refresh. Kept as the candidate for a later revision.
4. **Lower `startupDiscoveryTimeoutMs`** (e.g. 50 ms). Rejected in the issue:
   Pi resolves the initial model before background discovery finishes, so the
   bridge models arrive too late for `defaultProvider` and session resume.
5. **Read Vibe's own `~/.vibe/model_catalog_cache.json`.** Rejected: it depends
   on Vibe's internal on-disk format (AGENTS.md §16; ADR-0001).

## Decision

Option 2, with these rules.

1. **File.** `<resolvePiAgentDir()>/mistral-bridge-models-cache.json`
   (ADR-0029). Content: `schema` (integer, 1), `vibeAcpPath` (the configured
   command), `vibeAcpVersion` (from the `initialize` result's `agentInfo`),
   `updatedAt` (ISO time), and `models`: for each entry `apiId`, `alias`,
   `name`, `capabilities` and `thinkingLevels` (when reported). Nothing else.
   Written atomically (temporary file in the same directory, then rename),
   mode `0600`, directory created as the logs are.
2. **Write.** Only after a successful, non-empty discovery or refresh, and only
   when the list or alias map changed. A failed or empty discovery never
   overwrites the file (existing rule, ADR-0005).
3. **Startup with a valid cache.** The factory reads the file synchronously,
   maps the entries with the existing `toProviderModel` path (so enrichment
   and thinking levels are identical to a live discovery), publishes them
   through `onModels`, and resolves `startupReady` at once. No `vibe-acp` child
   is spawned in the factory. A valid cache is one with the expected `schema`,
   a `vibeAcpPath` equal to the configured path, and at least one model.
   Cache age alone never invalidates it.
4. **Refresh.** A refresh runs at `session_start` when the cache is missing,
   older than `modelRefreshIntervalMs`, or the list came from a failed load.
   The refresh timer starts there, not in the factory (no background process
   from the factory, as Pi's extension docs require). A fresh cache causes no
   spawn at all, so `pi --list-models` and `-p` runs stay free of discovery
   children.
5. **Without a valid cache** (first run, corrupt file, other schema or path):
   the current blocking `awaitFirstDiscovery` path is unchanged, bounded by
   `startupDiscoveryTimeoutMs`.
6. **Corrupt or unknown file.** Ignored with an anomaly of category
   `model-cache` (warning, shown once); the next successful discovery
   overwrites it. The bridge never deletes files it did not need to delete.
7. **Offline.** When `PI_OFFLINE` is set (Pi's own switch, also reported as
   `context.allowNetwork` by Pi's refresh), the background refresh is skipped.
   A first run without any cache still runs its blocking discovery, because
   without it no models exist at all.
8. **Staleness.** The cache is replaced as soon as a refresh succeeds, and the
   list is re-published on change (existing fingerprint logic). A cached alias
   that the refresh no longer reports is dropped at the same publish. The
   provider's alias lookup uses the current map only.
9. **Visibility.** `/mistral-bridge.doctor` reports the list source (`cache` or
   `live`), the cache age and the cache file path (no content).

## Consequences

- Cached startup is one file read and one registration (in-process, about 1
  ms on the measured hardware is the expected order of magnitude; to be
  confirmed by the test plan, not by a claim here). The 3–10 s factory block
  goes away for every start with a cache.
- Staleness is bounded by `modelRefreshIntervalMs` (default 30 min) plus the
  session-start refresh. A Vibe model change is therefore visible at the first
  session of a new Pi start, not at the first start after the change, which is
  the trade ADR-0008 §5 refused and this ADR accepts.
- A turn that starts before the session-start refresh completes may use a
  cached alias that Vibe no longer serves; vibe-acp then fails that turn. The
  plan's open decisions choose between waiting for the in-flight refresh
  (bounded) and failing with a hint.
- New state to test: schema, path, corrupt file, atomic write, mode `0600`,
  refresh-after-failure, offline skip, stale alias. The file contains no
  prompt text, no credentials and no Vibe-internal data; tests pin this.
- The first start after an upgrade (no cache yet) behaves exactly as before.
- Real-Vibe verification (one discovery, no prompt) needs the owner's explicit
  approval per run (AGENTS.md §4); until then the behaviour is pinned by unit
  tests against the fake ACP agent.
- Pi 1.10's native persisted catalog remains open as a later revision
  (Option 3), to be decided after the spike described in the research note.
