/**
 * Bridge configuration.
 *
 * The bridge owns exactly one config file pair (AGENTS.md §6): a global
 * `~/.pi/agent/mistral-bridge.json` and an optional project override
 * `.pi/mistral-bridge.json` (relative to the Pi session cwd), merged
 * project-over-global. Security-sensitive keys are honoured only from the
 * global file (ADR-0020). Loading is strictly read-only: the bridge never
 * writes Pi-owned files (models.json, settings.json, ...) and never reads
 * anything under `~/.vibe/` — Vibe's authentication is Vibe's business
 * (AGENTS.md §14).
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultErrorSink, type ErrorSink } from './error-log.ts';
import { defaultPiAgentDir, globalConfigPath, resolvePiAgentDir } from './pi-paths.ts';
import { VIBE_HOME_ENV_KEY } from './vibe-protocol.ts';

/** Path parts of the project override, relative to the project cwd. */
export const PROJECT_CONFIG_PATH_PARTS = ['.pi', 'mistral-bridge.json'] as const;

export const DEFAULT_VIBE_ACP_PATH = 'vibe-acp';
/**
 * Default name of the Pi provider the bridge registers: chosen to signal
 * "bridge provider" (modelled on pi-claude-bridge), so models are addressed
 * as `mistral-bridge/<apiModelId>`; user-overridable via the `providerName`
 * config key.
 */
export const DEFAULT_PROVIDER_NAME = 'mistral-bridge';
/** ADR-0007: idle reaper for the per-model `vibe-acp` process pool — 10 min. */
export const DEFAULT_PROCESS_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * ADR-0006: Vibe 3.1.4 enforces a hard 60 s per-turn effect budget
 * (`max_elapsed_ms=60_000`, app_server/_runtime.py:2226, verified by the paid
 * run), so Pi tools are pre-emptively timed out at 55 s.
 */
export const DEFAULT_TOOL_PRE_TIMEOUT_MS = 55_000;
/** The hard per-turn budget on Vibe 3.1.4; a pre-timeout above it is a config error. */
export const VIBE_TURN_BUDGET_MS = 60_000;
/**
 * Default provider-stream heartbeat interval: while a Vibe tool call is
 * `in_progress` the ACP stream is legitimately silent (builtins like
 * self.wait run with no further session updates), and downstream
 * inactivity detectors (pi-model-router's 180 s default stall window)
 * abort healthy turns. One benign empty-delta event every 60 s keeps them
 * alive (docs/plans/2026-12-12-provider-stream-heartbeat.md). 0 disables.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
/**
 * Smallest accepted heartbeat interval: a sub-second keep-alive would flood
 * the provider stream with empty deltas without adding liveness information.
 */
export const MIN_HEARTBEAT_INTERVAL_MS = 1_000;
/**
 * T3 abort watchdog: after `session/cancel`, a pending prompt that does not
 * resolve within this time kills the `vibe-acp` child (a pending
 * `session/request_permission` makes `session/cancel` hang on Vibe 3.1.4 —
 * paid run prompt 3, ADR-0006) and marks the session dirty for rebuild
 * (ADR-0003).
 */
export const DEFAULT_ABORT_WATCHDOG_MS = 5_000;
/**
 * Model-discovery timeout (T5 slice C2): one short-lived `vibe-acp` process at
 * extension load reads the `model` config option (ADR-0005). A hang (e.g. a
 * wedged child) is killed after this time so the extension never blocks on
 * discovery; `dispose()` aborts it even earlier.
 */
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 30_000;
/**
 * ADR-0032: bounds the cache-phase wait of the FIRST model discovery — the
 * one a start without a stored snapshot runs inside Pi's own model setup. On
 * timeout a quiet warning is logged and startup continues; the discovery
 * itself is NOT aborted (it is still bounded by `discoveryTimeoutMs`) and
 * keeps running in the background. A cached start never waits (rule 3).
 */
export const DEFAULT_STARTUP_DISCOVERY_TIMEOUT_MS = 10_000;
/**
 * T7 background model-list refresh: the catalog re-runs the discovery against
 * `vibe-acp` on this interval and re-registers the provider when the list
 * changed (aliases are volatile, ADR-0007). 30 min default.
 */
export const DEFAULT_MODEL_REFRESH_INTERVAL_MS = 30 * 60 * 1_000;

/** AskVibe modes per ADR-0004 (design: `ask` / `plan` / `edit`, default `ask`). */
export const ASK_VIBE_MODES = ['ask', 'plan', 'edit'] as const;
export type AskVibeMode = (typeof ASK_VIBE_MODES)[number];

export interface AskVibeConfig {
  enabled: boolean;
  defaultMode: AskVibeMode;
  autoApprove: boolean;
}

export interface BridgeConfig {
  vibeAcpPath: string;
  providerName: string;
  askVibe: AskVibeConfig;
  debug: boolean;
  processIdleTimeoutMs: number;
  toolPreTimeoutMs: number;
  abortWatchdogMs: number;
  discoveryTimeoutMs: number;
  startupDiscoveryTimeoutMs: number;
  modelRefreshIntervalMs: number;
  heartbeatIntervalMs: number;
  /**
   * ADR-0032: persist the discovered model list in Pi's own model store and
   * serve it at startup (default true). `false` ignores the stored snapshot,
   * persists nothing and discovers on every start.
   */
  modelCache: boolean;
  /**
   * ADR-0014: absolute path prefixes a provider-mode read (a `read_file`
   * builtin call, ADR-0016) may touch. Global-file only (ADR-0020); an
   * empty array disables the read exception.
   */
  providerAllowedReadPaths: readonly string[];
  /**
   * ADR-0014 fixed deny list (not user-configurable): these prefixes are
   * never allowed, even when `providerAllowedReadPaths` also lists them.
   */
  providerDeniedReadPaths: readonly string[];
}

export interface LoadConfigOptions {
  /** Test injection: home directory. Defaults to `os.homedir()`. */
  home?: string;
  /** Test injection: sink for unknown-key warnings. Defaults to the error log (ADR-0013). */
  onWarn?: ErrorSink;
  /** Test injection: environment for the deny list (`VIBE_HOME`). Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** Type guard for AskVibe mode strings (also used to validate tool params at runtime). */
export function isAskVibeMode(value: unknown): value is AskVibeMode {
  return typeof value === 'string' && (ASK_VIBE_MODES as readonly string[]).includes(value);
}

/** Reads and JSON-parses one config file; `undefined` when it does not exist. */
function readConfigFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    throw new Error(`mistral-bridge.json at ${path} is not valid JSON: ${String(error)}`, {
      cause: error,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `mistral-bridge.json at ${path} must contain a JSON object, got ${typeName(parsed)}`
    );
  }
  return parsed;
}

/** Mutable accumulation of the two config layers before defaults are applied. */
interface ConfigDraft {
  vibeAcpPath?: string;
  providerName?: string;
  debug?: boolean;
  processIdleTimeoutMs?: number;
  toolPreTimeoutMs?: number;
  abortWatchdogMs?: number;
  discoveryTimeoutMs?: number;
  startupDiscoveryTimeoutMs?: number;
  modelRefreshIntervalMs?: number;
  heartbeatIntervalMs?: number;
  modelCache?: boolean;
  providerAllowedReadPaths?: string[];
  askVibe?: Partial<AskVibeConfig>;
}

/**
 * Largest delay Node's timers accept. Past it the delay overflows a 32-bit
 * signed integer and Node silently uses 1 ms instead
 * (`TimeoutOverflowWarning`), which would turn the pool idle reaper or the
 * refresh interval into a hot loop — so config values above it are rejected
 * instead of being handed to `setTimeout`/`setInterval`.
 */
export const MAX_TIMER_MS = 2_147_483_647;

/** A config value as it is shown in an error: the literal for primitives, the type otherwise. */
function describeValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') return String(value);
  return typeName(value);
}

function fail(path: string, key: string, expectation: string, actual: unknown): never {
  throw new Error(
    `mistral-bridge.json at ${path}: "${key}" must be ${expectation}, got ${describeValue(actual)}`
  );
}

/**
 * A heartbeat interval: `0` disables the heartbeat, otherwise it must be at
 * least {@link MIN_HEARTBEAT_INTERVAL_MS} (a shorter keep-alive floods the
 * provider stream with empty deltas) and never above the timer maximum.
 */
function requireHeartbeatIntervalMs(path: string, key: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(path, key, 'a non-negative integer of milliseconds (0 disables the heartbeat)', value);
  }
  if (value === 0) return 0;
  if (value < MIN_HEARTBEAT_INTERVAL_MS) {
    fail(
      path,
      key,
      `at least ${MIN_HEARTBEAT_INTERVAL_MS} ms or 0 (disabled) — a shorter keep-alive floods the stream`,
      value
    );
  }
  return requirePositiveMs(path, key, value);
}

function requirePositiveMs(path: string, key: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(path, key, 'a positive number (ms)', value);
  }
  if (value > MAX_TIMER_MS) {
    throw new Error(
      `mistral-bridge.json at ${path}: "${key}" must not exceed ${MAX_TIMER_MS} ms — ` +
        `Node clamps larger timer delays to 1 ms (TimeoutOverflowWarning), got ${value}`
    );
  }
  return value;
}

/**
 * Expands `~` / `~/...` against `home` and passes absolute paths through;
 * returns `undefined` for anything else (relative paths).
 */
function expandHomePath(entry: string, home: string): string | undefined {
  if (entry === '~') return home;
  if (entry.startsWith('~/')) return join(home, entry.slice(2));
  if (entry.startsWith('/')) return entry;
  return undefined;
}

/**
 * Resolves one `providerAllowedReadPaths` entry (ADR-0014): `~` / `~/...`
 * expands against the home directory, absolute paths pass through; anything
 * else is a config error naming file and key.
 */
function resolveAllowedReadPath(entry: unknown, path: string, key: string, home: string): string {
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(
      `mistral-bridge.json at ${path}: "${key}" entries must be non-empty strings, got ${typeName(entry)}`
    );
  }
  const expanded = expandHomePath(entry, home);
  if (expanded !== undefined) return expanded;
  throw new Error(
    `mistral-bridge.json at ${path}: "${key}" entries must be absolute or ~-relative paths, got ${JSON.stringify(entry)}`
  );
}

/** Entries of Pi's agent dir that provider-mode reads never reach (ADR-0014, ADR-0015). */
const PI_AGENT_DIR_DENIED_ENTRIES = [
  'logs',
  'sessions',
  'mcp.json',
  'auth.json',
  'settings.json',
  'models.json',
] as const;

/**
 * ADR-0014 fixed deny list resolved from `home`: never allowed for
 * provider-mode reads, even when `providerAllowedReadPaths` also lists them.
 * ADR-0015 adds Pi's `models.json` and the inherited `VIBE_HOME` (the user's
 * relocated Vibe installation, passed to the child unchanged) when it is set
 * and absolute or `~`-relative; `~/.vibe` stays denied either way. Every casing
 * of `VIBE_HOME` is denied, because every casing reaches the child
 * ({@link sanitizeInheritedEnv}): fail closed, whichever one Vibe reads.
 */
export function providerDeniedReadPaths(
  home: string,
  env: Readonly<Record<string, string | undefined>>
): string[] {
  // The agent dir Pi really uses (PI_CODING_AGENT_DIR, ADR-0029) and, when it
  // was moved, also the default one: files left behind there stay sensitive.
  const agentDirs = [...new Set([resolvePiAgentDir(home, env), defaultPiAgentDir(home)])];
  const denied = [
    ...agentDirs.flatMap((dir) => PI_AGENT_DIR_DENIED_ENTRIES.map((entry) => join(dir, entry))),
    join(home, '.vibe'),
  ];
  for (const [key, vibeHome] of Object.entries(env)) {
    if (key.toUpperCase() !== VIBE_HOME_ENV_KEY || !vibeHome) continue;
    const expandedVibeHome = expandHomePath(vibeHome, home);
    if (expandedVibeHome !== undefined) denied.push(expandedVibeHome);
  }
  return [...new Set(denied)];
}

/** ADR-0014 default allowed read prefixes: Pi's skills and npm agent dirs. */
function defaultProviderAllowedReadPaths(
  home: string,
  env: Readonly<Record<string, string | undefined>>
): string[] {
  const piAgentDir = resolvePiAgentDir(home, env);
  return [join(piAgentDir, 'skills'), join(piAgentDir, 'npm')];
}

/**
 * Validates one parsed config file onto the draft. Wrong types and invalid
 * values throw a clear error naming file, key and expectation; unknown keys
 * only warn (forward compatibility) and are ignored. In the project layer
 * (ADR-0020), security-sensitive keys are ignored before validation and
 * warn once each, naming the key and the file path but never the value.
 */
function applyLayer(
  draft: ConfigDraft,
  raw: Record<string, unknown>,
  path: string,
  warn: ErrorSink,
  home: string,
  layer: ConfigLayer
): void {
  for (const [key, value] of Object.entries(raw)) {
    if (layer === 'project' && PROJECT_SENSITIVE_KEYS.has(key)) {
      warnProjectKeyIgnored(warn, path, key);
      continue;
    }
    switch (key) {
      case 'vibeAcpPath':
      case 'providerName': {
        if (typeof value !== 'string' || value.length === 0) {
          fail(path, key, 'a non-empty string', value);
        }
        if (key === 'vibeAcpPath') draft.vibeAcpPath = value;
        else draft.providerName = value;
        break;
      }
      case 'debug': {
        if (typeof value !== 'boolean') fail(path, key, 'a boolean', value);
        draft.debug = value;
        break;
      }
      case 'modelCache': {
        if (typeof value !== 'boolean') fail(path, key, 'a boolean', value);
        draft.modelCache = value;
        break;
      }
      case 'processIdleTimeoutMs': {
        draft.processIdleTimeoutMs = requirePositiveMs(path, key, value);
        break;
      }
      case 'abortWatchdogMs': {
        draft.abortWatchdogMs = requirePositiveMs(path, key, value);
        break;
      }
      case 'discoveryTimeoutMs': {
        draft.discoveryTimeoutMs = requirePositiveMs(path, key, value);
        break;
      }
      case 'startupDiscoveryTimeoutMs': {
        draft.startupDiscoveryTimeoutMs = requirePositiveMs(path, key, value);
        break;
      }
      case 'modelRefreshIntervalMs': {
        draft.modelRefreshIntervalMs = requirePositiveMs(path, key, value);
        break;
      }
      case 'toolPreTimeoutMs': {
        const ms = requirePositiveMs(path, key, value);
        if (ms > VIBE_TURN_BUDGET_MS) {
          throw new Error(
            `mistral-bridge.json at ${path}: "toolPreTimeoutMs" must not exceed ` +
              `${VIBE_TURN_BUDGET_MS} ms — Vibe enforces a hard 60 s per-turn budget ` +
              `(observed on vibe-acp 3.1.4; ADR-0006), got ${ms}`
          );
        }
        draft.toolPreTimeoutMs = ms;
        break;
      }
      case 'heartbeatIntervalMs': {
        draft.heartbeatIntervalMs = requireHeartbeatIntervalMs(path, key, value);
        break;
      }
      case 'providerAllowedReadPaths': {
        if (!Array.isArray(value)) fail(path, key, 'an array of path strings', value);
        draft.providerAllowedReadPaths = (value as unknown[]).map((entry) =>
          resolveAllowedReadPath(entry, path, key, home)
        );
        break;
      }
      case 'askVibe': {
        if (!isPlainObject(value)) fail(path, key, 'an object', value);
        const ask = (draft.askVibe ??= {});
        for (const [subKey, subValue] of Object.entries(value)) {
          if (layer === 'project' && subKey === 'autoApprove') {
            warnProjectKeyIgnored(warn, path, `askVibe.${subKey}`);
            continue;
          }
          switch (subKey) {
            case 'enabled':
            case 'autoApprove': {
              if (typeof subValue !== 'boolean')
                fail(path, `askVibe.${subKey}`, 'a boolean', subValue);
              if (subKey === 'enabled') ask.enabled = subValue;
              else ask.autoApprove = subValue;
              break;
            }
            case 'defaultMode': {
              if (typeof subValue !== 'string' || !isAskVibeMode(subValue)) {
                throw new Error(
                  `mistral-bridge.json at ${path}: "askVibe.defaultMode" must be one of ` +
                    `${ASK_VIBE_MODES.join(' | ')}, got ${JSON.stringify(subValue)}`
                );
              }
              // ADR-0022: the project file may only tighten the default mode
              if (
                layer === 'project' &&
                ASK_VIBE_MODE_STRICTNESS[subValue] <
                  ASK_VIBE_MODE_STRICTNESS[ask.defaultMode ?? 'ask']
              ) {
                warnProjectKeyIgnored(warn, path, `askVibe.${subKey}`, PROJECT_TIGHTEN_ONLY);
                continue;
              }
              ask.defaultMode = subValue;
              break;
            }
            default:
              warnUnknownKey(warn, `askVibe.${subKey}`);
          }
        }
        break;
      }
      default:
        warnUnknownKey(warn, key);
    }
  }
}

/** Longest unknown-key name an error record carries (ADR-0013: content-free). */
const MAX_REPORTED_KEY_LENGTH = 40;

/** Which config layer a file is read from (ADR-0020: the project layer ignores sensitive keys). */
type ConfigLayer = 'global' | 'project';

/**
 * ADR-0020 / ADR-0021: security-sensitive keys, honoured only from the global
 * config file. Each can execute code (`vibeAcpPath` is spawned), widen
 * provider-mode file reads (`providerAllowedReadPaths`), persist prompts and
 * tool I/O under the user's home (`debug`), or relax permission gating
 * (`askVibe.autoApprove`, handled as a subkey in {@link applyLayer}).
 */
const PROJECT_SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'vibeAcpPath',
  'providerAllowedReadPaths',
  'debug',
]);

/**
 * Strictness of an AskVibe mode, higher is stricter (ADR-0022): `edit` maps
 * to Vibe's accept-edits policy, which auto-approves edit effects; `ask` asks
 * for every effect; `plan` is read-only (a `plan` request falls back to `ask`
 * on vibe-acp >= 3.0, `resolveEffectiveVibeModeId`).
 */
const ASK_VIBE_MODE_STRICTNESS: Readonly<Record<AskVibeMode, number>> = {
  edit: 0,
  ask: 1,
  plan: 2,
};

/** Reason text of the ignore warning for keys the project file may only tighten (ADR-0022). */
const PROJECT_TIGHTEN_ONLY = 'project may only tighten, ADR-0022';

/** Reason text of the ignore warning for global-only keys (ADR-0020). */
const PROJECT_GLOBAL_ONLY = 'global-only, ADR-0020';

/**
 * Warns that a security-sensitive key in the project file is ignored
 * (ADR-0020): the key and the project file path, never the value. The key
 * comes first and the path last because the error log truncates messages
 * (`MAX_ERROR_MESSAGE_LENGTH`): a long project path must cut the path, not
 * the key.
 */
function warnProjectKeyIgnored(
  warn: ErrorSink,
  path: string,
  key: string,
  reason: string = PROJECT_GLOBAL_ONLY
): void {
  warn({
    severity: 'warning',
    category: 'config-project-key-ignored',
    message: `project config key "${key}" ignored (${reason}): ${path}`,
  });
}

/**
 * Unknown keys are reported content-free (ADR-0013): the key reduced to
 * `[A-Za-z0-9._-]` and at most {@link MAX_REPORTED_KEY_LENGTH} characters,
 * and no file path (a path names the user's workspace).
 */
function warnUnknownKey(warn: ErrorSink, key: string): void {
  const reported = key.replace(/[^A-Za-z0-9._-]/g, '').slice(0, MAX_REPORTED_KEY_LENGTH);
  warn({
    severity: 'warning',
    category: 'config-unknown-key',
    message: `mistral-bridge.json: unknown key "${reported}" (ignored)`,
  });
}

function deepFreeze<T>(value: T): T {
  if (isPlainObject(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return Object.freeze(value);
}

/**
 * Loads the bridge config: global `<Pi agent dir>/mistral-bridge.json` (default
 * `~/.pi/agent`, or where `PI_CODING_AGENT_DIR` points, ADR-0029), then
 * the project override `<cwd>/.pi/mistral-bridge.json` merged over it, with
 * defaults for everything unset. Security-sensitive keys are honoured only
 * from the global file; the project layer ignores them and warns once each
 * (ADR-0020). The result is deeply frozen. Read-only: no file is ever created
 * or modified, and nothing under `~/.vibe/` is read.
 */
export function loadConfig(cwd: string, options: LoadConfigOptions = {}): BridgeConfig {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const warn = options.onWarn ?? defaultErrorSink;
  const draft: ConfigDraft = {};

  const globalPath = globalConfigPath(home, env);
  const globalRaw = readConfigFile(globalPath);
  if (globalRaw !== undefined) applyLayer(draft, globalRaw, globalPath, warn, home, 'global');

  const projectPath = join(cwd, ...PROJECT_CONFIG_PATH_PARTS);
  const projectRaw = readConfigFile(projectPath);
  if (projectRaw !== undefined) applyLayer(draft, projectRaw, projectPath, warn, home, 'project');

  const config: BridgeConfig = {
    vibeAcpPath: draft.vibeAcpPath ?? DEFAULT_VIBE_ACP_PATH,
    providerName: draft.providerName ?? DEFAULT_PROVIDER_NAME,
    askVibe: {
      enabled: draft.askVibe?.enabled ?? true,
      defaultMode: draft.askVibe?.defaultMode ?? 'ask',
      autoApprove: draft.askVibe?.autoApprove ?? false,
    },
    debug: draft.debug ?? false,
    processIdleTimeoutMs: draft.processIdleTimeoutMs ?? DEFAULT_PROCESS_IDLE_TIMEOUT_MS,
    toolPreTimeoutMs: draft.toolPreTimeoutMs ?? DEFAULT_TOOL_PRE_TIMEOUT_MS,
    heartbeatIntervalMs: draft.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    modelCache: draft.modelCache ?? true,
    abortWatchdogMs: draft.abortWatchdogMs ?? DEFAULT_ABORT_WATCHDOG_MS,
    discoveryTimeoutMs: draft.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
    startupDiscoveryTimeoutMs:
      draft.startupDiscoveryTimeoutMs ?? DEFAULT_STARTUP_DISCOVERY_TIMEOUT_MS,
    modelRefreshIntervalMs: draft.modelRefreshIntervalMs ?? DEFAULT_MODEL_REFRESH_INTERVAL_MS,
    providerAllowedReadPaths:
      draft.providerAllowedReadPaths ?? defaultProviderAllowedReadPaths(home, env),
    providerDeniedReadPaths: providerDeniedReadPaths(home, env),
  };
  return deepFreeze(config);
}
