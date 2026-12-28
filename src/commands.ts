/**
 * Slash commands for the bridge (pattern taken from pi-antigravity's
 * `/antigravity.doctor`): the bridge's failure modes — no models in the
 * picker, a failing discovery, a provider-name collision — otherwise only
 * reach the user as stderr lines that may never be seen inside the TUI.
 *
 * - `/mistral-bridge.doctor` renders one sanitized report: provider name,
 *   `vibe-acp` command, which config files exist, the effective knobs, the
 *   registered models with their Vibe aliases, the last discovery outcome and
 *   a remediation hint. No token, prompt or transcript content is included.
 * - `/mistral-bridge.models [refresh]` lists the registered models; `refresh`
 *   runs a fresh discovery first (the same code path the 30 min timer uses).
 *
 * Output channel: `ctx.ui.notify` when Pi has a UI, the process's standard
 * output otherwise (which Pi delivers on stderr, ADR-0037) — never the raw
 * terminal while the TUI renders (ADR-0013: no runtime stderr).
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { PROJECT_CONFIG_PATH_PARTS, type BridgeConfig } from './config.ts';
import { writeCommandOutput } from './command-output.ts';
import { safeDiagnosticText } from './diagnostic-text.ts';
import type { DiscoveryOutcome } from './models.ts';
import { bridgeLogDir, globalConfigPath } from './pi-paths.ts';

/** Command names (Pi resolves them as `/mistral-bridge.doctor` …). */
export const DOCTOR_COMMAND = 'mistral-bridge.doctor';
export const MODELS_COMMAND = 'mistral-bridge.models';

/** Models listed in the doctor report before the list is summarized. */
export const MAX_MODELS_IN_REPORT = 10;

/** The model fields the diagnostics read (structural, so tests can fake them). */
export interface DiagnosticsModel {
  id: string;
  name?: string | undefined;
}

/** Where the model list came from and what is known about the live side (ADR-0032). */
export interface ModelListState {
  source: 'none' | 'cache' | 'live';
  /** Epoch ms of the last successful live discovery of this process. */
  lastLiveAt: number | null;
  /** `agentInfo.version` of the last live discovery (the vibe-acp version). */
  agentVersion: string | undefined;
}

/** The catalog slice the commands use (structural, so tests can fake it). */
export interface CommandCatalog {
  readonly currentModels: readonly DiagnosticsModel[];
  readonly aliasMap: ReadonlyMap<string, string>;
  readonly lastDiscovery: DiscoveryOutcome | null;
  readonly isDisposed: boolean;
  /** Where the current list came from (ADR-0032); optional so a minimal fake still fits. */
  readonly source?: 'none' | 'cache' | 'live' | undefined;
  readonly lastLiveAt?: number | null | undefined;
  readonly agentVersion?: string | undefined;
  discover(): Promise<unknown>;
}

export interface DoctorReportInput {
  config: BridgeConfig;
  cwd: string;
  home: string;
  /** Environment for Pi's agent dir (`PI_CODING_AGENT_DIR`); defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  models: readonly DiagnosticsModel[];
  aliasByApiId: ReadonlyMap<string, string>;
  discovery: DiscoveryOutcome | null;
  /** Source of the model list (ADR-0032); omitted lines when absent. */
  modelList?: ModelListState | undefined;
  /** Set when nothing was registered (provider-name collision, AGENTS.md §6). */
  notRegisteredReason?: string | undefined;
  nodeVersion: string;
  /** Injectable clock for deterministic tests. */
  now?: number | undefined;
}

export interface RegisterBridgeCommandsOptions {
  config: BridgeConfig;
  cwd: string;
  home?: string | undefined;
  /** Null when the bridge registered nothing (provider-name collision). */
  catalog: CommandCatalog | null;
  notRegisteredReason?: string | undefined;
  /** Headless sink; defaults to the process's standard output. */
  write?: ((text: string) => void) | undefined;
  nodeVersion?: string | undefined;
}

/** "just now" / "12 s ago" / "3 min ago" / "2 h ago" from an age in milliseconds. */
export function formatAge(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 1) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

/** One line for the last discovery attempt. */
export function formatDiscovery(discovery: DiscoveryOutcome | null, now: number): string {
  if (discovery === null) return 'has not finished yet (startup discovery still running)';
  if (discovery.ok) {
    return `ok ${formatAge(now - discovery.at)} — ${discovery.modelCount} model(s) registered`;
  }
  return `failed ${formatAge(now - discovery.at)} — ${discovery.error ?? 'unknown error'}`;
}

/** The config files the bridge reads, in merge order, with existence state. */
export function configFileStates(
  home: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): Array<{ path: string; present: boolean }> {
  return [
    { path: globalConfigPath(home, env), present: false },
    { path: join(cwd, ...PROJECT_CONFIG_PATH_PARTS), present: false },
  ].map((entry) => ({ ...entry, present: existsSync(entry.path) }));
}

/** Remediation hint for the current state (empty when everything looks fine). */
function doctorHint(input: DoctorReportInput): string | null {
  if (input.notRegisteredReason !== undefined) return input.notRegisteredReason;
  if (input.discovery !== null && !input.discovery.ok) {
    return (
      'the last discovery failed — check `vibe-acp --setup` and the error above, then /reload' +
      (input.models.length > 0
        ? ' (the previously discovered models stay registered until a refresh succeeds)'
        : ' (no models are registered)')
    );
  }
  if (input.models.length > 0) return null;
  if (input.discovery === null) {
    return 'no models yet — if this persists run `vibe-acp --setup`, then /reload';
  }
  return 'discovery reported no models — check the Vibe account/plan and run /reload';
}

/** The model-list source lines: where the list came from, its age and the vibe-acp version. */
function modelListLines(state: ModelListState | undefined, now: number): string[] {
  if (state === undefined) return [];
  const source =
    state.source === 'cache'
      ? "stored snapshot from Pi's model store; no live discovery yet in this session"
      : state.source === 'live'
        ? `live discovery${state.lastLiveAt !== null ? ` ${formatAge(now - state.lastLiveAt)}` : ''}`
        : 'none yet';
  return [
    `model list: ${source}`,
    `vibe-acp version: ${state.agentVersion ?? 'unknown (no live discovery yet)'}`,
  ];
}

/**
 * The doctor's discovery line. With no catalog (provider-name collision) nothing
 * ran, so "not run" is said instead of "still running" (AGENTS.md §6).
 */
function discoveryLine(input: DoctorReportInput, now: number): string {
  if (input.discovery === null && input.notRegisteredReason !== undefined) {
    return 'not run — nothing was registered';
  }
  return formatDiscovery(input.discovery, now);
}

export function formatDoctorReport(input: DoctorReportInput): string {
  const now = input.now ?? Date.now();
  const { config } = input;
  const lines: string[] = [
    'pi-mistral-bridge doctor',
    `provider: ${config.providerName} (address models as ${config.providerName}/<id>)`,
    `vibe-acp: ${config.vibeAcpPath}`,
    `config: ${configFileStates(input.home, input.cwd, input.env)
      .map((file) => `${file.path} (${file.present ? 'present' : 'absent'})`)
      .join(', ')}`,
    `ask_vibe: ${
      config.askVibe.enabled
        ? `enabled (default mode ${config.askVibe.defaultMode}, autoApprove ${
            config.askVibe.autoApprove ? 'on' : 'off'
          })`
        : 'disabled'
    }`,
    `debug log: ${config.debug ? `on (${bridgeLogDir(input.home, input.env)}, Authorization values and tokens redacted on a best-effort basis; check a log before sharing it)` : 'off'}`,
    `timeouts: tool ${config.toolPreTimeoutMs} ms, abort ${config.abortWatchdogMs} ms, ` +
      `discovery ${config.discoveryTimeoutMs} ms, startup ${config.startupDiscoveryTimeoutMs} ms, ` +
      `idle ${config.processIdleTimeoutMs} ms, refresh ${config.modelRefreshIntervalMs} ms`,
    `node: ${input.nodeVersion}`,
    `model cache: ${config.modelCache ? "on (Pi's model store)" : 'off'}`,
    ...modelListLines(input.modelList, now),
    `discovery: ${discoveryLine(input, now)}`,
    `models: ${input.models.length} registered`,
  ];
  for (const model of input.models.slice(0, MAX_MODELS_IN_REPORT)) {
    const alias = input.aliasByApiId.get(model.id);
    const name = model.name !== undefined && model.name !== model.id ? ` (${model.name})` : '';
    lines.push(`  - ${model.id}${name}${alias !== undefined ? ` → alias ${alias}` : ''}`);
  }
  if (input.models.length > MAX_MODELS_IN_REPORT) {
    lines.push(`  … ${input.models.length - MAX_MODELS_IN_REPORT} more`);
  }
  const hint = doctorHint(input);
  if (hint !== null) lines.push(`hint: ${hint}`);
  return lines.join('\n');
}

/** The `/mistral-bridge.models` list. */
export function formatModelList(
  models: readonly DiagnosticsModel[],
  aliasByApiId: ReadonlyMap<string, string>
): string {
  if (models.length === 0) {
    return 'no models registered — run /mistral-bridge.doctor for the discovery state';
  }
  const lines = [`${models.length} model(s):`];
  for (const model of models) {
    const alias = aliasByApiId.get(model.id);
    const name = model.name !== undefined && model.name !== model.id ? ` (${model.name})` : '';
    lines.push(`  - ${model.id}${name}${alias !== undefined ? ` → alias ${alias}` : ''}`);
  }
  return lines.join('\n');
}

/** Severity of one command report shown through Pi's `ui.notify`. */
export type BridgeMessageType = 'info' | 'warning' | 'error';

/** Sends one command report on the channel Pi's mode provides. */
function emit(
  ctx: Pick<ExtensionCommandContext, 'hasUI' | 'ui'>,
  text: string,
  type: BridgeMessageType,
  write: (text: string) => void
): void {
  const safe = safeDiagnosticText(text);
  if (ctx.hasUI) {
    ctx.ui.notify(safe, type);
    return;
  }
  write(`${safe}\n`);
}

/**
 * Registers `/mistral-bridge.doctor` and `/mistral-bridge.models` on the Pi
 * extension API. Safe to call when nothing was registered: `catalog: null`
 * plus `notRegisteredReason` still explains the state.
 */
export function registerBridgeCommands(
  pi: ExtensionAPI,
  options: RegisterBridgeCommandsOptions
): void {
  const write = options.write ?? writeCommandOutput;
  const home = options.home ?? homedir();
  const nodeVersion = options.nodeVersion ?? process.version;

  pi.registerCommand(DOCTOR_COMMAND, {
    description: 'Show mistral-bridge diagnostics (config, discovery, registered models)',
    handler: (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
      const catalog = options.catalog;
      const report = formatDoctorReport({
        config: options.config,
        cwd: options.cwd,
        home,
        models: catalog?.currentModels ?? [],
        aliasByApiId: catalog?.aliasMap ?? new Map(),
        discovery: catalog?.lastDiscovery ?? null,
        modelList:
          catalog?.source === undefined
            ? undefined
            : {
                source: catalog.source,
                lastLiveAt: catalog.lastLiveAt ?? null,
                agentVersion: catalog.agentVersion,
              },
        notRegisteredReason: options.notRegisteredReason,
        nodeVersion,
      });
      emit(ctx, report, 'info', write);
      return Promise.resolve();
    },
  });

  pi.registerCommand(MODELS_COMMAND, {
    description: 'List mistral-bridge models; add "refresh" to run a new discovery',
    handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      const catalog = options.catalog;
      if (catalog === null) {
        emit(
          ctx,
          options.notRegisteredReason ??
            'no models registered — the bridge did not register a provider',
          'warning',
          write
        );
        return;
      }
      if (/(^|\s)(--?)?refresh\b/i.test(args)) {
        if (catalog.isDisposed) {
          emit(ctx, 'the model catalog is disposed (session shutting down)', 'warning', write);
          return;
        }
        try {
          await catalog.discover();
        } catch (error) {
          if (catalog.isDisposed) {
            emit(ctx, 'the model catalog is disposed (session shutting down)', 'warning', write);
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          emit(ctx, `model discovery failed: ${message}`, 'error', write);
          return;
        }
      }
      emit(ctx, formatModelList(catalog.currentModels, catalog.aliasMap), 'info', write);
    },
  });
}
