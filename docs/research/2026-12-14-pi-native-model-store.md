# Research: Pi 1.10 native model store and `refreshModels`

Date: 2026-12-14
Related: [issue #88](https://github.com/ANierbeck/pi-mistral-bridge/issues/88),
[ADR-0032](../adr/0032-persisted-model-catalog-cache.md) (Option 3 there).

## Question

Issue #88 asks for a bridge-owned model cache. Pi 1.10.0 offers a persisted
catalog mechanism of its own (`refreshModels` with `context.stored` and
`context.publish({ persist })`). Could the bridge use that instead of its own
file?

## Verified against

- Pi `@earendil-works/pi-coding-agent` 1.10.0, `dist/core/model-runtime.js`,
  `dist/core/provider-composer.js`, `dist/core/models-store.js`
- `@earendil-works/pi-ai` (bridge's installed copy), `dist/models.d.ts`
  (`RefreshModelsContext`, `ModelsPublication`, `ModelsStoreEntry`)
- Pi docs: `docs/extensions.md` (`registerProvider`, `refreshModels`),
  `docs/custom-provider.md` ("Supply and refresh models")
- Bridge commit `ce725e1`, `package.json` peer range `"*"`

## Findings

1. **Legacy `refreshModels` exists in the `registerProvider` config.** It is
   called by Pi's refresh (`provider-composer.js`, the `refreshModels` closure),
   and its returned list replaces the extension-provided models.
2. **Persistence is Pi-owned.** `FileModelsStore` writes
   `models-store.json` in Pi's agent directory, keyed by provider id. The
   extension never writes the file itself; it calls
   `context.publish({ persist: entry })`, and `persist: null` deletes it.
3. **Stored data is `ModelsStoreEntry`:** `models: AnyModel[]` (pi-ai model
   objects) plus `lastModified`, `checkedAt`, `etag`.
4. **Offline switch.** The runtime refreshes on create with
   `allowNetwork: process.env.PI_OFFLINE === undefined` (model-runtime.js
   around line 101). `context.allowNetwork` is passed to the extension, so
   `PI_OFFLINE` can be honoured without our own env check.
5. **Startup ordering is not verified.** Whether Pi calls the legacy
   `refreshModels` before the queued factory registration is flushed, and
   whether the list it returns is visible on frame 1, is not established by
   the docs. It needs a spike before this path can be chosen.

## Gaps for the bridge (why this is not the 0.5.0 default)

- **The alias is not a Pi model field.** Routing needs the volatile Vibe alias
  per API id (ADR-0007). A stored `AnyModel` carries no such field. Whether an
  extra property survives the store round trip is unverified; if it does not,
  the alias has to live in a second, bridge-owned place, which defeats the
  point.
- **Version keying.** The bridge wants to key the cache by the vibe-acp
  version and the configured path. Pi's store is keyed by provider id only.
- **Peer range `"*"`.** `refreshModels` exists in Pi 1.10. An older Pi would
  silently never refresh, and the bridge would not notice.

## Conclusion

Option 2 of ADR-0032 (bridge-owned cache file) is the 0.5.0 path: it keeps the
alias and version keying under our control and works on any Pi version. Pi's
store stays a candidate for a later revision, once a spike has answered
finding 5 and the alias question. The spike is not run yet; this note is
research, not a measurement of the live bridge.
