/**
 * pi-mistral-bridge extension entry point (implementation plan T5 slice C2:
 * provider registration + model discovery + lifecycle).
 *
 * The default export loads the bridge config and calls
 * {@link registerMistralProvider}, which:
 *
 * - discovers the model list via the {@link ModelCatalog} (src/models.ts,
 *   T7): one short-lived `vibe-acp` process on Vibe's default model reads the
 *   ACP `model` config option (ADR-0005/0007 — no hardcoded model ids,
 *   AGENTS.md §9); the provider is registered with the custom `streamSimple`
 *   of {@link MistralProvider} (src/provider.ts, ADR-0002) and a
 *   `refreshModels` callback that serves those models, cost 0 (see below);
 *   the catalog refreshes the list in the background and registers the same
 *   config again on change;
 * - wires `session_start` / `session_shutdown` to the provider's per-Pi-session
 *   resources so no `vibe-acp` child or bridge socket is orphaned (AGENTS.md
 *   §15);
 * - refuses a `providerName` that collides with Pi's builtin providers or
 *   `mistral` (the builtin catalog is resolved at runtime from pi-ai's public
 *   `@earendil-works/pi-ai/providers/all` — see {@link reservedProviderNames})
 *   and registers nothing in that case, because `registerProvider` REPLACES a
 *   provider's model list and would shadow it (AGENTS.md §6). A name already
 *   used by `models.json` or another extension is not detected.
 *
 * When `config.askVibe.enabled` (default true), {@link wireExtension} also
 * registers the AskVibe tool (src/ask-vibe.ts, ADR-0004) — Pi's extension API
 * has no agent-mode registration, so AskVibe is a custom `ask_vibe` tool.
 *
 * Registration and startup (ADR-0032): the provider is registered ONCE, at
 * load, with a `refreshModels` callback and no static model list, and the
 * factory returns at once — it never waits for a `vibe-acp` discovery. Pi
 * runs the callback in two phases: the cache phase (awaited before the initial
 * model is picked) serves the list Pi persisted in its own model store, so a
 * cached start spawns nothing; when no snapshot exists it does ONE discovery
 * bounded by `startupDiscoveryTimeoutMs` (a quiet warning on timeout; the
 * discovery keeps running and the list lands as soon as it finishes). The
 * network phase runs a live discovery and hands Pi the list to persist
 * (`context.publish({ persist })`). The Vibe alias is volatile (ADR-0007) and
 * never persisted: the first turn after a cached start waits for a live
 * discovery (src/provider.ts `awaitLiveModels`). A list change outside a
 * callback (timer refresh, a learned context window) registers the SAME
 * config again, which makes Pi run its own cache-phase refresh. If discovery
 * fails, nothing is served and a clear message is logged (the user runs
 * `vibe-acp --setup` if Vibe is not signed in — the bridge never asks for or
 * stores a key, AGENTS.md §14).
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  ProviderConfig,
  ProviderModelConfig,
} from '@earendil-works/pi-coding-agent';
import type { RefreshModelsContext } from '@earendil-works/pi-ai';
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { DEFAULT_PROVIDER_NAME, loadConfig, type BridgeConfig } from './config.ts';
import type { SpawnChildFn } from './acp-client.ts';
import { registerBridgeCommands } from './commands.ts';
import { MistralProvider } from './provider.ts';
import { registerAskVibeTool, type AskVibeManager, type RegisterAskVibeDeps } from './ask-vibe.ts';
import { ModelCatalog, modelsToStored, PI_BUILTIN_MISTRAL_PROVIDER } from './models.ts';
import {
  createFileErrorSink,
  errorNameOf,
  sanitiseMessage,
  type ErrorCategory,
  type ErrorSeverity,
  type ErrorSink,
} from './error-log.ts';
// The capability fallbacks and the reserved builtin provider name live in
// src/models.ts (T7) next to the catalog that uses them; re-exported here so
// the entry-point module keeps its stable public surface.
export {
  FALLBACK_CONTEXT_WINDOW,
  FALLBACK_MAX_TOKENS,
  PI_BUILTIN_MISTRAL_PROVIDER,
} from './models.ts';

// ------------------------------------------------------------- registration

/**
 * The custom API id of the registered provider. `streamSimple` is ours, so no
 * built-in API implementation ever runs; the id only labels the models.
 */
export const BRIDGE_API = 'pi-mistral-bridge-acp';

/**
 * Placeholder `baseUrl`/`apiKey` for the legacy `pi.registerProvider(name,
 * config)` form, which requires them when `models` are given (same approach as
 * the reference pi-claude-bridge). Neither is ever used: requests go through
 * `vibe-acp` over ACP, and authentication is Vibe's own (`vibe-acp --setup`,
 * ADR-0005, AGENTS.md §14) — the bridge never asks for or stores a key.
 */
export const BRIDGE_BASE_URL = 'vibe-acp';
export const BRIDGE_API_KEY = 'not-used';

/**
 * Conservative capability defaults for a discovered model live in
 * src/models.ts ({@link FALLBACK_CONTEXT_WINDOW} / {@link FALLBACK_MAX_TOKENS},
 * ADR-0005); the catalog enriches them from the option's extra fields,
 * `usage_update.size` or Pi's own registry before the provider is registered.
 */

/**
 * Provider names the bridge must never register (AGENTS.md §6):
 * `pi.registerProvider` REPLACES the named provider's model list, so
 * registering an already-registered name would shadow it. The ExtensionAPI
 * has no provider-listing method, so the reserved set is resolved at RUNTIME
 * from pi-ai's public builtin catalog (`@earendil-works/pi-ai/providers/all`,
 * a documented package subpath — no private reach-through), plus `mistral`
 * explicitly in case the catalog ever changes. Only these names are checked: a
 * name used by `models.json` or another extension is not detected.
 */
export function reservedProviderNames(): ReadonlySet<string> {
  return new Set<string>([...getBuiltinProviders(), PI_BUILTIN_MISTRAL_PROVIDER]);
}

/** Test/deps injection for {@link registerMistralProvider}. */
export interface RegisterMistralProviderDeps {
  /** Pi session cwd; defaults to `process.cwd()`. */
  cwd?: string | undefined;
  /** Test injection: child spawn. */
  spawnChild?: SpawnChildFn | undefined;
  /** Error sink for anomalies; defaults to the extension's {@link ExtensionErrorSink}. */
  onAnomaly?: ErrorSink | undefined;
  /** Error sink for discovery/startup reports; defaults to the extension's {@link ExtensionErrorSink}. */
  onWarn?: ErrorSink | undefined;
  /** Debug and error log dir; defaults to `~/.pi/agent/logs/mistral-bridge/`. */
  logDir?: string | undefined;
  /** Home directory for the doctor report's config paths; defaults to `os.homedir()`. */
  home?: string | undefined;
  /** Headless sink for command output (print/json mode); defaults to the process's standard output. */
  commandWrite?: ((text: string) => void) | undefined;
}

/**
 * The extension's ONE error sink per load (ADR-0013): every record goes to
 * `errors-<pid>.jsonl`; errors are also shown via `ctx.ui.notify` while a
 * session with a UI is running ({@link setUi} from `session_start`, cleared
 * on `session_shutdown`). Errors raised before any UI is known (Pi awaits the
 * factory before `session_start`) are held, latest per category, and shown
 * when a UI arrives. Without a UI (print mode, subagents) only the file is
 * written.
 */
export interface ExtensionErrorSink {
  sink: ErrorSink;
  setUi(ui: ExtensionUIContext | undefined): void;
}

/** Creates the {@link ExtensionErrorSink}; `dir` defaults to the bridge log dir. */
export function createExtensionErrorSink(dir?: string): ExtensionErrorSink {
  let currentUi: ExtensionUIContext | undefined;
  // Errors raised while no UI is known (Pi awaits the factory before
  // session_start): the latest message per category, shown once a UI arrives.
  const pending = new Map<ErrorCategory, string>();
  const show = (ui: ExtensionUIContext, message: string, level: ErrorSeverity): void => {
    ui.notify(`pi-mistral-bridge: ${message}`, level);
  };
  const sink = createFileErrorSink({
    dir,
    notify: (message, level) => {
      if (!currentUi) return false;
      show(currentUi, message, level);
      return true;
    },
  });
  return {
    sink: (event): void => {
      sink(event);
      if (event.severity === 'error' && !currentUi) {
        pending.set(event.category, sanitiseMessage(String(event.message ?? '')));
      }
    },
    setUi: (ui): void => {
      currentUi = ui;
      if (!ui) return;
      const flushed = [...pending.values()];
      pending.clear();
      for (const message of flushed) {
        try {
          show(ui, message, 'error');
        } catch {
          // a UI failure never breaks the session start
        }
      }
    },
  };
}

function uiOf(ctx: ExtensionContext | undefined): ExtensionUIContext | undefined {
  return ctx?.hasUI ? ctx.ui : undefined;
}

/** The result of {@link registerProviderWithStartup}: the registered provider. */
export interface RegisteredBridge {
  /** The registered provider (callers/tests drive `streamSimple` and dispose through it). */
  provider: MistralProvider;
}

/**
 * Bounded await of the first model discovery: the cache-phase callback of a
 * start WITHOUT a stored snapshot (ADR-0032) races `firstDiscovery` against
 * `config.startupDiscoveryTimeoutMs`.
 * The discovery itself is NOT aborted on timeout — only the wait is bounded —
 * so the models still land via the background discovery/refresh. Never
 * rejects; the timeout path logs a quiet warning (not an error).
 */
async function awaitFirstDiscovery(
  firstDiscovery: Promise<void>,
  config: BridgeConfig,
  warn: ErrorSink
): Promise<void> {
  let timedOut = false;
  const timeout = new Promise<'timeout'>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      resolve('timeout');
    }, config.startupDiscoveryTimeoutMs);
    timer.unref();
  });
  await Promise.race([
    firstDiscovery.then(
      () => 'discovery' as const,
      () => 'discovery' as const
    ),
    timeout,
  ]);
  if (timedOut) {
    warn({
      severity: 'warning',
      category: 'discovery-slow',
      message:
        `startup model discovery still in progress after ${config.startupDiscoveryTimeoutMs} ms — ` +
        `continuing startup; the "${config.providerName}" models appear as soon as the discovery ` +
        `finishes`,
    });
  }
}

/**
 * Wires the bridge provider into Pi: creates the {@link MistralProvider} and
 * the {@link ModelCatalog}, registers the provider ONCE with its
 * `refreshModels` callback and no static model list (ADR-0032), hooks
 * `session_start` / `session_shutdown` (the background refresh starts with
 * the session, ADR-0032 rule 8), and returns the provider. The factory
 * resolves at once — the list is served through the callback.
 */
function registerProviderWithStartup(
  pi: ExtensionAPI,
  config: BridgeConfig,
  deps: RegisterMistralProviderDeps,
  errors: ExtensionErrorSink
): RegisteredBridge {
  const cwd = deps.cwd ?? process.cwd();
  const warn = deps.onWarn ?? errors.sink;
  const onAnomaly = deps.onAnomaly ?? errors.sink;

  // AGENTS.md §6: the bridge registers only its OWN provider; it must never
  // shadow a provider it does not own (registerProvider REPLACES the model
  // list of the named provider). Only Pi's builtin provider names are checked,
  // resolved at runtime (see reservedProviderNames).
  if (reservedProviderNames().has(config.providerName)) {
    warn({
      severity: 'error',
      category: 'provider-name-collision',
      message:
        `mistral-bridge.json: "providerName" "${config.providerName}" collides with a Pi builtin ` +
        `provider name; nothing was registered (AGENTS.md §6). Choose a unique name (default ` +
        `"${DEFAULT_PROVIDER_NAME}").`,
    });
    // Register NOTHING (AGENTS.md §6). The returned provider is an inert
    // placeholder so the caller's lifecycle hooks have a valid object: no
    // discovery spawn, no bridge/pool, no registerProvider call.
    const provider = new MistralProvider({
      config,
      cwd,
      spawnChild: deps.spawnChild,
      onAnomaly,
      logDir: deps.logDir,
    });
    // The doctor still explains the state, and the models command points at it.
    registerBridgeCommands(pi, {
      config,
      cwd,
      home: deps.home,
      catalog: null,
      notRegisteredReason:
        `"providerName" is "${config.providerName}", which collides with a Pi builtin provider ` +
        `name — nothing was registered (AGENTS.md §6); pick a unique name (default ` +
        `"${DEFAULT_PROVIDER_NAME}") in mistral-bridge.json, then /reload`,
      write: deps.commandWrite,
    });
    pi.on('session_start', (_event, ctx) => {
      errors.setUi(uiOf(ctx));
      void provider.openSession();
    });
    pi.on('session_shutdown', () => {
      errors.setUi(undefined);
      void provider.dispose();
    });
    return { provider };
  }

  // The catalog is created below; the provider reports runtime
  // `usage_update.size` observations to it (T7 capability cache, per API id).
  const catalogRef: { current: ModelCatalog | null } = { current: null };
  const provider = new MistralProvider({
    config,
    cwd,
    spawnChild: deps.spawnChild,
    onAnomaly,
    logDir: deps.logDir,
    onUsageContextSize: (apiId, contextSize): void =>
      catalogRef.current?.noteContextSize(apiId, contextSize),
    registryContextWindow: (apiId): number | undefined =>
      catalogRef.current?.registryContextWindowFor(apiId),
    // a cached start has no Vibe alias: the first turn waits for a live discovery (ADR-0032)
    awaitLiveModels: (): Promise<void> | null => catalogRef.current?.ensureLive() ?? null,
  });

  // The ModelCatalog (src/models.ts, T7, ADR-0005/0007) owns the model list.
  // The list reaches Pi through ONE registration whose `refreshModels`
  // callback (ADR-0032) serves it: from Pi's persisted snapshot in the cache
  // phase (no spawn), from a live discovery in the network phase, and from one
  // bounded discovery when no snapshot exists yet. Whenever the list changes
  // outside such a callback (timer refresh, a learned context window, a late
  // first discovery) the SAME config is registered again, which makes Pi run
  // its own cache-phase refresh; the callback then serves and persists the
  // current list. The bridge keeps no Pi context object.
  let refreshing = 0;
  const providerConfig: ProviderConfig = {
    name: config.providerName,
    baseUrl: BRIDGE_BASE_URL,
    apiKey: BRIDGE_API_KEY,
    api: BRIDGE_API,
    streamSimple: (model, context, options) => provider.streamSimple(model, context, options),
    refreshModels: (context): Promise<ProviderModelConfig[]> => refreshModels(context),
  };
  const catalog = new ModelCatalog({
    config,
    cwd,
    spawnChild: deps.spawnChild,
    onAnomaly,
    logDir: deps.logDir,
    onModels: (_models, aliasByApiId): void => {
      if (provider.isDisposed) return; // disposed during discovery: register nothing
      // cache: API id → alias for the provider's model routing (ADR-0007)
      provider.setAliasByApiId(aliasByApiId);
      // inside a refreshModels callback Pi gets the list from its return value
      if (refreshing > 0) return;
      pi.registerProvider(config.providerName, providerConfig);
    },
  });
  catalogRef.current = catalog;
  provider.onDispose(() => catalog.dispose());

  // The first discovery of a start WITHOUT a snapshot (ADR-0005): one run,
  // shared by every cache-phase callback, whose wait is bounded by
  // `startupDiscoveryTimeoutMs` (see awaitFirstDiscovery). A dispose() during
  // the in-flight discovery (session_shutdown) aborts it intentionally — the
  // abort hook killed the discovery child (AGENTS.md §15). That is a quiet
  // shutdown, not a discovery failure: no warning (commit 828f223).
  let firstDiscovery: Promise<void> | null = null;
  // Pi may run the cache phase again while that discovery is still pending (a
  // newer refresh supersedes the waiting one). Every callback keeps its own
  // bounded wait, but the one slow discovery is reported only once.
  let discoverySlowWarned = false;
  const warnDiscoverySlowOnce: ErrorSink = (event) => {
    if (discoverySlowWarned) return;
    discoverySlowWarned = true;
    warn(event);
  };
  const startFirstDiscovery = (): Promise<void> => {
    firstDiscovery ??= (async (): Promise<void> => {
      try {
        await catalog.discover();
      } catch (error) {
        if (!catalog.isDisposed) {
          // register NOTHING on failure (an empty models list would replace the
          // provider's list with nothing); the message tells the user what to do
          warn({
            severity: 'error',
            category: 'discovery-failed',
            message:
              `model discovery failed — no "${config.providerName}" models registered; if Vibe is not ` +
              `signed in run \`vibe-acp --setup\`, then /reload. (${errorNameOf(error)})`,
          });
        }
      }
    })();
    return firstDiscovery;
  };

  /** Hands Pi's model store the list when it differs from what the store holds (ADR-0032). */
  const persistIfChanged = async (context: RefreshModelsContext): Promise<void> => {
    if (!config.modelCache || catalog.isDisposed) return;
    const pending = catalog.persistable();
    if (pending === null) return;
    const stored = modelsToStored(pending.models, {
      api: BRIDGE_API,
      provider: config.providerName,
      baseUrl: BRIDGE_BASE_URL,
    });
    // `ModelsStoreEntry` is not exported by name; the entry is typed through `publish`
    if (await context.publish({ persist: { models: stored, checkedAt: Date.now() } })) {
      catalog.markPersisted(pending.fingerprint);
    }
  };

  async function refreshModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
    if (catalog.isDisposed) return [...catalog.currentModels];
    refreshing++;
    try {
      if (context.allowNetwork) {
        // live discovery; a failure keeps the previous list and logs an anomaly
        await catalog.refresh();
      } else if (catalog.currentModels.length === 0) {
        const restored = config.modelCache && catalog.applyStored(context.stored?.models ?? []);
        if (!restored) {
          await awaitFirstDiscovery(startFirstDiscovery(), config, warnDiscoverySlowOnce);
        }
      }
      await persistIfChanged(context);
      // read the list in the same tick the counter drops: a change landing
      // later registers the config again instead of being lost
      return [...catalog.currentModels];
    } finally {
      refreshing--;
    }
  }

  pi.registerProvider(config.providerName, providerConfig);
  // Diagnostics inside Pi (`/mistral-bridge.doctor`, `/mistral-bridge.models`).
  registerBridgeCommands(pi, {
    config,
    cwd,
    home: deps.home,
    catalog,
    write: deps.commandWrite,
  });

  pi.on('session_start', (_event, ctx) => {
    errors.setUi(uiOf(ctx));
    // ADR-0032 rule 8: the background refresh belongs to the Pi session,
    // not to the factory — no timer runs before the first session starts.
    catalog.startRefresh();
    void provider.openSession();
  });
  pi.on('session_shutdown', () => {
    errors.setUi(undefined);
    void provider.dispose();
  });
  return { provider };
}

/**
 * Wires the bridge provider into Pi (see {@link registerProviderWithStartup})
 * and returns the provider — tests use it to drive `streamSimple` and to
 * dispose. The factory returns at once (ADR-0032); there is no startup wait
 * to await — the model list reaches Pi through `refreshModels`.
 */
export function registerMistralProvider(
  pi: ExtensionAPI,
  config: BridgeConfig,
  deps: RegisterMistralProviderDeps = {}
): MistralProvider {
  return registerProviderWithStartup(pi, config, deps, createExtensionErrorSink(deps.logDir))
    .provider;
}

// ------------------------------------------------------------- entry point

/** Test/deps injection for {@link wireExtension} (provider + AskVibe). */
export interface WireExtensionDeps extends RegisterMistralProviderDeps, RegisterAskVibeDeps {}

/** The wired extension: provider + AskVibe. */
export interface WiredExtension {
  provider: MistralProvider;
  askVibe: AskVibeManager | null;
}

/**
 * Wires the whole bridge into Pi: the provider mode
 * ({@link registerProviderWithStartup}) and — when `config.askVibe.enabled` —
 * the AskVibe tool ({@link registerAskVibeTool}, ADR-0004). Returns both
 * runtimes so callers/tests can dispose them; the factory returns at once
 * (ADR-0032), there is no startup wait to await.
 */
export function wireExtension(
  pi: ExtensionAPI,
  config: BridgeConfig,
  deps: WireExtensionDeps = {},
  errors: ExtensionErrorSink = createExtensionErrorSink(deps.logDir)
): WiredExtension {
  const { provider } = registerProviderWithStartup(pi, config, deps, errors);
  const askVibe = config.askVibe.enabled
    ? registerAskVibeTool(pi, config, { ...deps, onAnomaly: deps.onAnomaly ?? errors.sink })
    : null;
  return { provider, askVibe };
}

/**
 * Factory core (the default export delegates here): wires provider + AskVibe.
 * The factory no longer waits for a model discovery (ADR-0032): the model list
 * reaches Pi through the provider's `refreshModels` callback — from Pi's
 * persisted snapshot when one exists, otherwise from one bounded discovery
 * inside Pi's own cache phase. Returns the wired runtimes so callers/tests can
 * dispose them.
 */
export function bridgeExtension(
  pi: ExtensionAPI,
  config: BridgeConfig,
  deps: WireExtensionDeps = {},
  errors: ExtensionErrorSink = createExtensionErrorSink(deps.logDir)
): Promise<WiredExtension> {
  return Promise.resolve(wireExtension(pi, config, deps, errors));
}

/**
 * Extension factory: load the config and wire provider + AskVibe. It returns
 * at once; the model list is served by `refreshModels` (see the module doc).
 */
export default async function (pi: ExtensionAPI): Promise<void> {
  const errors = createExtensionErrorSink();
  await bridgeExtension(pi, loadConfig(process.cwd(), { onWarn: errors.sink }), {}, errors);
}
