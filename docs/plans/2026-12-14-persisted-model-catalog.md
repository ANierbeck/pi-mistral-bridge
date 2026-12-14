# Persisted model catalog for fast startup

## Status

Proposed (2026-12-14). Companion ADR:
[ADR-0032](../adr/0032-persisted-model-catalog-cache.md) (Proposed).
Target release: **0.5.0** (a minor release: new persisted file and new startup
behaviour). Not part of 0.4.1, which is bugfixes only.
Owner decision in chat 2026-12-14: fix issue #88 and release as 0.5.0.
Implementation starts after the ADR is accepted (AGENTS.md §12, §17).

## Problem

Issue [#88](https://github.com/ANierbeck/pi-mistral-bridge/issues/88): every
Pi start blocks in the extension factory on a model discovery (short-lived
`vibe-acp`, `initialize` + `session/new`). Measured: 2.3–2.7 s per discovery
in the bridge's own logs (121 runs), 3–10 s in the reporter's runs, with the
10 s `startupDiscoveryTimeoutMs` reached on cold starts. Short-lived commands
pay the same cost. Pi resolves the initial model before a late discovery
finishes, so `defaultProvider: "mistral-bridge"` and session resume can fall
back to another provider. Background: ADR-0008 §5 dropped the cache on
purpose; ADR-0032 revisits that with bounded staleness.

## Solution

Implement ADR-0032 in red-first steps. Each step names its test; a step is
done only when its red evidence is recorded.

### Changes by file

| File | Change |
|------|--------|
| `src/pi-paths.ts` | Add `modelCachePath(home, env)` → `<resolvePiAgentDir>/mistral-bridge-models-cache.json`. |
| `src/models-cache.ts` (new) | Pure read/validate/write: schema 1, path match, non-empty list, atomic write (temp + rename), mode `0600`, owner-only directory; corrupt input → `undefined` plus an anomaly, never a throw. |
| `src/acp-client.ts` | Read `agentInfo.version` from the `initialize` result (not read today; `grep agentInfo src` is empty) and return it with the discovery result. Keep the ACP surface in `src/vibe-protocol.ts` (AGENTS.md §16). |
| `src/models.ts` | `discoverModels` returns `{ models, vibeAcpVersion }`. `ModelCatalog` gets `applyCached(entries)` (publishes through `applyDiscovered`), writes the cache after successful discover/refresh, tracks `lastSuccessAt` for the staleness check. |
| `src/index.ts` | Factory: valid cache → `applyCached` and `startupReady` resolved at once, no discovery spawn; otherwise the current blocking path. `session_start`: refresh when stale or missing, then start the refresh timer. Honour `PI_OFFLINE` for the background refresh. |
| `src/commands.ts` | `/mistral-bridge.doctor`: list source (`cache`/`live`), cache age, file path. |
| `src/provider.ts` | Alias handling per open decision 2 (wait for in-flight refresh or fail with a hint). |
| `README.md` | Startup section (lines about "Models appear only after the first discovery"), config table row for `startupDiscoveryTimeoutMs`, `modelRefreshIntervalMs` text, doctor table row. |
| `CHANGELOG.md` | `0.5.0` Unreleased entry (Added: cache; Changed: startup). |
| `docs/adr/README.md` | Row for 0032; relation to 0005/0008 recorded here (only the index records supersession, §12). |
| `docs/adr/0032-…md` | Proposed → Accepted only on the owner's word, in a small docs PR. |

No change to `src/config.ts` unless open decision 1 is taken.

### Red-first test list (`test/models-cache.test.ts` new, others extended)

1. Round trip: write then read returns the same entries; file mode `0600`;
   no temporary file left behind. (red: module missing)
2. Invalid inputs are ignored without throwing: corrupt JSON, unknown
   `schema`, `vibeAcpPath` mismatch, empty `models`. (red: module missing)
3. Content-free: the file holds only the allowed fields; a fixture prompt
   string never appears. (red: module missing)
4. Factory with a valid cache: models are registered synchronously, the
   fake spawn is called zero times, `startupReady` resolves before the timer
   of `startupDiscoveryTimeoutMs`. (red: current factory awaits discovery)
5. Factory without a cache: unchanged blocking behaviour (existing tests stay
   green).
6. `session_start` with a fresh cache: no spawn. With a stale cache: one
   refresh, the new list replaces the cached one, the file is rewritten.
7. Refresh failure with a cache: cached list kept, file not overwritten,
   anomaly `model-catalog` as today.
8. `PI_OFFLINE` set: no background refresh, cached list served.
9. Stale alias: after a refresh the alias map equals the live one
   (`setAliasByApiId` called with the new map).
10. Doctor shows `source: cache` and the age; no file content.

### Gates

`npx tsc --noEmit`, `npm run lint`, `npm run format:check`,
`npx vitest run`, `npm run test:coverage` (thresholds unchanged), `npm run build`.

### Integration (owner-approved only)

One real discovery against `vibe-acp` 3.2.3 to fill a real cache and measure
the cached start. No prompt, so no model usage (ADR-0005), but it is still a
run against the real process: it needs the owner's explicit approval naming
the run (AGENTS.md §4).

## Open decisions

1. **Config knob.** Add `modelCache: boolean` (default `true`) to
   `mistral-bridge.json` so users can turn the cache off? Recommendation: yes,
   a one-line escape hatch for debugging; the change then touches
   `src/config.ts`, its tests and the README table.
2. **Stale alias during the first turn.** (a) wait for the in-flight
   session-start refresh, bounded by `startupDiscoveryTimeoutMs`, then use the
   current map; or (b) use the cached alias immediately and let a failing turn
   surface the error with the hint "run `/mistral-bridge.models refresh`".
   Recommendation: (a). It adds latency only in the stale window and avoids a
   failed user turn.
3. **Vibe version in the key.** The startup check cannot know the vibe-acp
   version without spawning it, so it matches the path only and records the
   version for the doctor. Confirm this trade (no spawn to validate) or
   require a refresh whenever the version recorded in the file differs from a
   later `initialize`. Recommendation: path match only; the session-start
   refresh is the version check.
4. **Runtime capability observations.** `usage_update.size` context windows
   (`noteContextSize`) are in memory only today. Persist them with the cache,
   or leave them as is for 0.5.0? Recommendation: leave them in memory; the
   cache holds only what Vibe reports in the model option.
5. **Pi-native store (ADR-0032 option 3).** Evaluate in a spike after 0.5.0,
   not now. Recorded in the research note.

## Verified against

- Bridge commit `ce725e1` (main, after #87); `git status` clean at the time of
  writing.
- `vibe-acp` 3.2.3 (`vibe-acp --version`); `initialize` result observed in the
  bridge's own `model-discovery-*.jsonl` logs carries
  `agentInfo.version = "3.2.3"` (read 2026-12-14). The bridge does not read it
  yet (`grep agentInfo src` empty), which is change 3 above.
- Pi 1.10.0 (`pi --version`), `dist/core/model-runtime.js`,
  `dist/core/provider-composer.js`, `dist/core/models-store.js`, and
  `docs/extensions.md` / `docs/custom-provider.md` (details in the research
  note).
- Issue #88 (opened 2026-12-14 by an external reporter, 0 comments at the
  time of writing). Its reporter figures (3 s factory, 10 s timeout) are
  reproduced in shape by the bridge's logs, not re-measured by us; the
  prototype numbers in the issue (1 ms cached factory) are not verified here.
- Not verified: the cached-start figure on this machine (needs the
  integration run above), Pi's startup ordering for the native store (spike).
