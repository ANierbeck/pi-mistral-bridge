import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BridgeConfig } from '../src/config.ts';
import type { ErrorEvent } from '../src/error-log.ts';
import { MAX_ERROR_MESSAGE_LENGTH, sanitiseMessage } from '../src/error-log.ts';
import {
  DEFAULT_ABORT_WATCHDOG_MS,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_MODEL_REFRESH_INTERVAL_MS,
  DEFAULT_PROCESS_IDLE_TIMEOUT_MS,
  DEFAULT_PROVIDER_NAME,
  DEFAULT_STARTUP_DISCOVERY_TIMEOUT_MS,
  DEFAULT_TOOL_PRE_TIMEOUT_MS,
  DEFAULT_VIBE_ACP_PATH,
  loadConfig,
  providerDeniedReadPaths,
  VIBE_TURN_BUDGET_MS,
} from '../src/config.ts';

function makeSandbox(): { root: string; home: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-config-'));
  const home = join(root, 'home');
  const cwd = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { root, home, cwd };
}

function writeGlobal(home: string, content: string): void {
  const dir = join(home, '.pi', 'agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mistral-bridge.json'), content);
}

function writeProject(cwd: string, content: string): void {
  const dir = join(cwd, '.pi');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mistral-bridge.json'), content);
}

function load(cwd: string, home: string, warnings: string[] = []): BridgeConfig {
  // env: {} keeps the deny list independent of the developer's VIBE_HOME
  return loadConfig(cwd, { home, env: {}, onWarn: (event) => warnings.push(event.message) });
}

/** Returns the thrown error message, failing the test when loadConfig does not throw. */
function loadError(cwd: string, home: string): string {
  try {
    load(cwd, home);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected loadConfig to throw, but it returned');
}

describe('config defaults', () => {
  it('exports the documented default constants', () => {
    expect(DEFAULT_VIBE_ACP_PATH).toBe('vibe-acp');
    expect(DEFAULT_PROVIDER_NAME).toBe('mistral-bridge');
    expect(DEFAULT_PROCESS_IDLE_TIMEOUT_MS).toBe(10 * 60 * 1000); // ADR-0007 pool reaper: 10 min
    expect(DEFAULT_TOOL_PRE_TIMEOUT_MS).toBe(55_000); // ADR-0006: pre-empt the hard 60 s budget
    expect(VIBE_TURN_BUDGET_MS).toBe(60_000); // Vibe 3.1.4 hardcoded per-turn budget
    expect(DEFAULT_ABORT_WATCHDOG_MS).toBe(5_000); // T3: kill a hung vibe-acp after session/cancel
    expect(DEFAULT_DISCOVERY_TIMEOUT_MS).toBe(30_000); // T5 C2: kill a hung discovery vibe-acp
    expect(DEFAULT_STARTUP_DISCOVERY_TIMEOUT_MS).toBe(10_000); // startup race fix: bounded await of the first discovery
    expect(DEFAULT_MODEL_REFRESH_INTERVAL_MS).toBe(30 * 60 * 1000); // T7: background model-list refresh
  });

  it('returns the documented defaults when no config file exists', () => {
    const { home, cwd } = makeSandbox();
    expect(load(cwd, home)).toEqual({
      vibeAcpPath: 'vibe-acp',
      providerName: 'mistral-bridge',
      askVibe: { enabled: true, defaultMode: 'ask', autoApprove: false },
      debug: false,
      processIdleTimeoutMs: 600_000,
      toolPreTimeoutMs: 55_000,
      abortWatchdogMs: 5_000,
      discoveryTimeoutMs: 30_000,
      startupDiscoveryTimeoutMs: 10_000,
      modelRefreshIntervalMs: 1_800_000,
      heartbeatIntervalMs: 60_000,
      modelCache: true,
      providerAllowedReadPaths: [
        join(home, '.pi', 'agent', 'skills'),
        join(home, '.pi', 'agent', 'npm'),
      ],
      providerDeniedReadPaths: [
        join(home, '.pi', 'agent', 'logs'),
        join(home, '.pi', 'agent', 'sessions'),
        join(home, '.pi', 'agent', 'mcp.json'),
        join(home, '.pi', 'agent', 'auth.json'),
        join(home, '.pi', 'agent', 'settings.json'),
        join(home, '.pi', 'agent', 'models.json'),
        join(home, '.vibe'),
      ],
    });
  });

  it('returns a deeply frozen object', () => {
    const { home, cwd } = makeSandbox();
    const config = load(cwd, home);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.askVibe)).toBe(true);
    expect(() => {
      (config as unknown as Record<string, unknown>).debug = true;
    }).toThrow(TypeError);
    expect(() => {
      (config.askVibe as unknown as Record<string, unknown>).enabled = false;
    }).toThrow(TypeError);
  });

  it('never writes any file (read-only load)', () => {
    const { root } = makeSandbox();
    const home = join(root, 'no-such-home');
    const cwd = join(root, 'no-such-project');
    expect(load(cwd, home)).toBeDefined();
    expect(existsSync(join(home, '.pi'))).toBe(false);
    expect(existsSync(join(cwd, '.pi'))).toBe(false);
  });

  it('defaults home to os.homedir() (HOME) when not injected', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-mistral-bridge-home-'));
    vi.stubEnv('HOME', root);
    try {
      writeGlobal(root, JSON.stringify({ providerName: 'from-home-env' }));
      const warnings: string[] = [];
      const config = loadConfig(join(root, 'project'), {
        onWarn: (event) => warnings.push(event.message),
      });
      expect(config.providerName).toBe('from-home-env');
      expect(warnings).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('config loading and merge', () => {
  it('applies the global ~/.pi/agent/mistral-bridge.json', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ debug: true, providerName: 'global-name' }));
    const config = load(cwd, home);
    expect(config.debug).toBe(true);
    expect(config.providerName).toBe('global-name');
    expect(config.vibeAcpPath).toBe('vibe-acp'); // untouched keys keep defaults
  });

  it('merges the project .pi/mistral-bridge.json over the global file, deep-merging askVibe', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(
      home,
      JSON.stringify({
        debug: true,
        providerName: 'global-name',
        askVibe: { enabled: false, autoApprove: true },
      })
    );
    writeProject(
      cwd,
      JSON.stringify({ providerName: 'project-name', askVibe: { defaultMode: 'plan' } })
    );
    const config = load(cwd, home);
    expect(config.providerName).toBe('project-name'); // project wins
    expect(config.debug).toBe(true); // global key survives
    expect(config.askVibe).toEqual({ enabled: false, autoApprove: true, defaultMode: 'plan' });
  });

  it('works with only a project file and no global file', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ toolPreTimeoutMs: 30_000 }));
    const config = load(cwd, home);
    expect(config.toolPreTimeoutMs).toBe(30_000);
    expect(config.debug).toBe(false);
  });
});

describe('config validation', () => {
  it('throws a clear error on a wrong-typed top-level key, naming file and key', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ vibeAcpPath: 42 }));
    const message = loadError(cwd, home);
    expect(message).toContain('mistral-bridge.json');
    expect(message).toContain('"vibeAcpPath"');
    expect(message).toContain('string');
  });

  it('throws on a wrong-typed nested askVibe key', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ askVibe: { enabled: 1 } }));
    const message = loadError(cwd, home);
    expect(message).toContain('askVibe.enabled');
    expect(message).toContain('boolean');
  });

  it('throws on an empty-string providerName', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ providerName: '' }));
    expect(loadError(cwd, home)).toContain('non-empty string');
  });

  it('throws on malformed JSON', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, '{ nope');
    expect(loadError(cwd, home)).toContain('not valid JSON');
  });

  it('throws when the file is not a JSON object', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, '["vibe-acp"]');
    expect(loadError(cwd, home)).toContain('must contain a JSON object');
  });

  it('throws on an unknown askVibe.defaultMode value', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ askVibe: { defaultMode: 'sometimes' } }));
    const message = loadError(cwd, home);
    expect(message).toContain('askVibe.defaultMode');
    expect(message).toContain('ask');
  });

  it('accepts all documented askVibe modes', () => {
    for (const defaultMode of ['ask', 'plan', 'edit'] as const) {
      const { home, cwd } = makeSandbox();
      // global file: a project 'edit' is ignored (ADR-0022, tested below)
      writeGlobal(home, JSON.stringify({ askVibe: { defaultMode } }));
      expect(load(cwd, home).askVibe.defaultMode).toBe(defaultMode);
    }
  });

  it('rejects toolPreTimeoutMs above the 60 s Vibe budget (ADR-0006) but accepts the boundary', () => {
    const above = makeSandbox();
    writeGlobal(above.home, JSON.stringify({ toolPreTimeoutMs: VIBE_TURN_BUDGET_MS + 1 }));
    const message = loadError(above.cwd, above.home);
    expect(message).toContain('toolPreTimeoutMs');
    expect(message).toContain(String(VIBE_TURN_BUDGET_MS));

    const atBoundary = makeSandbox();
    writeGlobal(atBoundary.home, JSON.stringify({ toolPreTimeoutMs: VIBE_TURN_BUDGET_MS }));
    expect(load(atBoundary.cwd, atBoundary.home).toolPreTimeoutMs).toBe(60_000);
  });

  it('names the version the 60 s budget was observed on, not the verification target', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ toolPreTimeoutMs: VIBE_TURN_BUDGET_MS + 1 }));
    // measured on 3.1.4 only (research doc "Vibe 3.1.4 paid run"); no later run
    // held a tool call that long
    expect(loadError(cwd, home)).toContain(
      'Vibe enforces a hard 60 s per-turn budget (observed on vibe-acp 3.1.4; ADR-0006)'
    );
  });

  it('rejects non-positive timeout values', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ toolPreTimeoutMs: 0 }));
    expect(loadError(cwd, home)).toContain('positive number');

    const other = makeSandbox();
    writeProject(other.cwd, JSON.stringify({ processIdleTimeoutMs: -5 }));
    expect(loadError(other.cwd, other.home)).toContain('processIdleTimeoutMs');

    const watchdog = makeSandbox();
    writeProject(watchdog.cwd, JSON.stringify({ abortWatchdogMs: 0 }));
    expect(loadError(watchdog.cwd, watchdog.home)).toContain('abortWatchdogMs');
  });

  it('modelCache (ADR-0032) defaults to true, accepts false from either layer and rejects non-booleans', () => {
    const off = makeSandbox();
    writeGlobal(off.home, JSON.stringify({ modelCache: false }));
    expect(load(off.cwd, off.home).modelCache).toBe(false);

    const project = makeSandbox();
    writeProject(project.cwd, JSON.stringify({ modelCache: false }));
    expect(load(project.cwd, project.home).modelCache).toBe(false);

    const bad = makeSandbox();
    writeGlobal(bad.home, JSON.stringify({ modelCache: 'no' }));
    expect(loadError(bad.cwd, bad.home)).toContain('modelCache');
  });

  it('accepts heartbeatIntervalMs 0 (disabled) and rejects negative values', () => {
    const zero = makeSandbox();
    writeGlobal(zero.home, JSON.stringify({ heartbeatIntervalMs: 0 }));
    expect(load(zero.cwd, zero.home).heartbeatIntervalMs).toBe(0);

    const negative = makeSandbox();
    writeGlobal(negative.home, JSON.stringify({ heartbeatIntervalMs: -1 }));
    expect(loadError(negative.cwd, negative.home)).toContain('heartbeatIntervalMs');
  });

  it('bounds heartbeatIntervalMs: 0 or at least 1000 ms, never above the Node timer maximum', () => {
    // a sub-second interval floods the provider stream with empty deltas
    const tooSmall = makeSandbox();
    writeGlobal(tooSmall.home, JSON.stringify({ heartbeatIntervalMs: 500 }));
    expect(loadError(tooSmall.cwd, tooSmall.home)).toContain('heartbeatIntervalMs');

    const atMinimum = makeSandbox();
    writeGlobal(atMinimum.home, JSON.stringify({ heartbeatIntervalMs: 1_000 }));
    expect(load(atMinimum.cwd, atMinimum.home).heartbeatIntervalMs).toBe(1_000);

    // Node clamps a larger setTimeout delay to ~1 ms, which would flood too
    const tooLarge = makeSandbox();
    writeGlobal(tooLarge.home, JSON.stringify({ heartbeatIntervalMs: 2_147_483_648 }));
    expect(loadError(tooLarge.cwd, tooLarge.home)).toContain('heartbeatIntervalMs');

    const atMaximum = makeSandbox();
    writeGlobal(atMaximum.home, JSON.stringify({ heartbeatIntervalMs: 2_147_483_647 }));
    expect(load(atMaximum.cwd, atMaximum.home).heartbeatIntervalMs).toBe(2_147_483_647);
  });

  it('names the offending value when a timeout is numeric but out of range', () => {
    const zero = makeSandbox();
    writeGlobal(zero.home, JSON.stringify({ abortWatchdogMs: 0 }));
    expect(loadError(zero.cwd, zero.home)).toContain('got 0');

    const negative = makeSandbox();
    writeGlobal(negative.home, JSON.stringify({ processIdleTimeoutMs: -5 }));
    expect(loadError(negative.cwd, negative.home)).toContain('got -5');
  });

  it('rejects timer values above the 32-bit limit Node clamps to 1 ms', () => {
    // Node's timers overflow above 2^31-1 ms: the delay is silently set to
    // 1 ms (TimeoutOverflowWarning), so an idle reaper/refresh interval would
    // fire in a loop. Every duration key must be bounded.
    const keys = [
      'processIdleTimeoutMs',
      'abortWatchdogMs',
      'discoveryTimeoutMs',
      'startupDiscoveryTimeoutMs',
      'modelRefreshIntervalMs',
    ] as const;
    for (const key of keys) {
      const { home, cwd } = makeSandbox();
      writeGlobal(home, JSON.stringify({ [key]: 2_147_483_648 }));
      const message = loadError(cwd, home);
      expect(message).toContain(key);
      expect(message).toContain('2147483647');
    }

    const boundary = makeSandbox();
    writeGlobal(boundary.home, JSON.stringify({ processIdleTimeoutMs: 2_147_483_647 }));
    expect(load(boundary.cwd, boundary.home).processIdleTimeoutMs).toBe(2_147_483_647);
  });

  it('accepts a custom abortWatchdogMs from the project file', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ abortWatchdogMs: 1_500 }));
    expect(load(cwd, home).abortWatchdogMs).toBe(1_500);
  });

  it('accepts a custom discoveryTimeoutMs from the project file and rejects a non-positive one', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ discoveryTimeoutMs: 2_500 }));
    expect(load(cwd, home).discoveryTimeoutMs).toBe(2_500);
    writeProject(cwd, JSON.stringify({ discoveryTimeoutMs: 0 }));
    expect(loadError(cwd, home)).toContain('discoveryTimeoutMs');
  });

  it('accepts a custom startupDiscoveryTimeoutMs from the project file and rejects a non-positive one', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ startupDiscoveryTimeoutMs: 2_500 }));
    expect(load(cwd, home).startupDiscoveryTimeoutMs).toBe(2_500);
    writeProject(cwd, JSON.stringify({ startupDiscoveryTimeoutMs: 0 }));
    expect(loadError(cwd, home)).toContain('startupDiscoveryTimeoutMs');
    writeProject(cwd, JSON.stringify({ startupDiscoveryTimeoutMs: 'soon' }));
    expect(loadError(cwd, home)).toContain('positive number');
  });

  it('accepts a custom modelRefreshIntervalMs from the project file and rejects a non-positive one', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ modelRefreshIntervalMs: 60_000 }));
    expect(load(cwd, home).modelRefreshIntervalMs).toBe(60_000);
    writeProject(cwd, JSON.stringify({ modelRefreshIntervalMs: -1 }));
    expect(loadError(cwd, home)).toContain('modelRefreshIntervalMs');
  });

  it('warns (does not crash) on unknown top-level keys and still loads', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ futureThing: true, debug: true }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.debug).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('futureThing');
    expect(warnings[0]).toContain('mistral-bridge.json');
  });

  it('warns on unknown nested askVibe keys', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ askVibe: { futureSub: 1, enabled: false } }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.askVibe.enabled).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('askVibe.futureSub');
  });

  it('reports unknown keys as content-free warnings: key reduced to [A-Za-z0-9._-] (max 40), no file path (ADR-0013)', () => {
    const { home, cwd } = makeSandbox();
    const longKey = 'k'.repeat(60);
    writeGlobal(home, JSON.stringify({ '../evil\u001b key\n/x': 1, [longKey]: 2 }));
    const events: ErrorEvent[] = [];
    loadConfig(cwd, { home, onWarn: (event) => events.push(event) });
    expect(events.map((e) => [e.severity, e.category])).toEqual([
      ['warning', 'config-unknown-key'],
      ['warning', 'config-unknown-key'],
    ]);
    expect(events[0].message).toContain('"..evilkeyx"');
    expect(events[1].message).toContain(`"${'k'.repeat(40)}"`);
    expect(events[1].message).not.toContain('k'.repeat(41));
    for (const event of events) {
      expect(event.message).toContain('mistral-bridge.json');
      expect(event.message).not.toContain(home);
    }
  });
});

describe('provider read allowlist (ADR-0014)', () => {
  it('defaults to <piAgentDir>/skills and <piAgentDir>/npm with the fixed deny list', () => {
    const { home, cwd } = makeSandbox();
    const config = load(cwd, home);
    const piAgentDir = join(home, '.pi', 'agent');
    expect(config.providerAllowedReadPaths).toEqual([
      join(piAgentDir, 'skills'),
      join(piAgentDir, 'npm'),
    ]);
    // the deny list is fixed (ADR-0014, ADR-0015): <piAgentDir>/logs,
    // /sessions, mcp.json, auth.json, settings.json, models.json, and all of
    // ~/.vibe
    expect(config.providerDeniedReadPaths).toEqual([
      join(piAgentDir, 'logs'),
      join(piAgentDir, 'sessions'),
      join(piAgentDir, 'mcp.json'),
      join(piAgentDir, 'auth.json'),
      join(piAgentDir, 'settings.json'),
      join(piAgentDir, 'models.json'),
      join(home, '.vibe'),
    ]);
  });

  it('denies <piAgentDir>/models.json (ADR-0015)', () => {
    const home = '/srv/fixture-home';
    expect(providerDeniedReadPaths(home, {})).toContain(join(home, '.pi', 'agent', 'models.json'));
  });

  it('denies an absolute inherited VIBE_HOME (ADR-0015)', () => {
    const denied = providerDeniedReadPaths('/srv/fixture-home', { VIBE_HOME: '/opt/vibe-home' });
    expect(denied).toContain('/opt/vibe-home');
    expect(denied).toContain(join('/srv/fixture-home', '.vibe'));
  });

  it('denies a ~-relative inherited VIBE_HOME expanded against home (ADR-0015)', () => {
    expect(providerDeniedReadPaths('/srv/fixture-home', { VIBE_HOME: '~/custom-vibe' })).toContain(
      join('/srv/fixture-home', 'custom-vibe')
    );
    expect(providerDeniedReadPaths('/srv/fixture-home', { VIBE_HOME: '~' })).toContain(
      '/srv/fixture-home'
    );
  });

  it('denies the directory of every casing of an inherited VIBE_HOME (fail closed, ADR-0015)', () => {
    // sanitizeInheritedEnv passes any casing on to the child, so each is denied.
    const denied = providerDeniedReadPaths('/srv/fixture-home', {
      VIBE_HOME: '/opt/vibe-upper',
      vibe_home: '/opt/vibe-lower',
      Vibe_Home: '~/vibe-mixed',
    });
    expect(denied).toEqual([
      ...providerDeniedReadPaths('/srv/fixture-home', {}),
      '/opt/vibe-upper',
      '/opt/vibe-lower',
      join('/srv/fixture-home', 'vibe-mixed'),
    ]);
    expect(denied).toContain(join('/srv/fixture-home', '.vibe'));
  });

  it('lists a path named by several casings of VIBE_HOME only once (ADR-0015)', () => {
    const denied = providerDeniedReadPaths('/srv/fixture-home', {
      VIBE_HOME: '/opt/vibe',
      vibe_home: '/opt/vibe',
      Vibe_Home: '/opt/vibe-other',
    });
    expect(denied).toEqual([
      ...providerDeniedReadPaths('/srv/fixture-home', {}),
      '/opt/vibe',
      '/opt/vibe-other',
    ]);
  });

  it('adds nothing for a missing, empty or relative VIBE_HOME (ADR-0015)', () => {
    const baseline = providerDeniedReadPaths('/srv/fixture-home', {});
    expect(providerDeniedReadPaths('/srv/fixture-home', { VIBE_HOME: '' })).toEqual(baseline);
    expect(providerDeniedReadPaths('/srv/fixture-home', { VIBE_HOME: undefined })).toEqual(
      baseline
    );
    expect(providerDeniedReadPaths('/srv/fixture-home', { VIBE_HOME: 'relative/vibe' })).toEqual(
      baseline
    );
  });

  it('wires the injected env into the loaded deny list (ADR-0015)', () => {
    const { home, cwd } = makeSandbox();
    const config = loadConfig(cwd, { home, env: { VIBE_HOME: '/opt/vibe-home' } });
    expect(config.providerDeniedReadPaths).toContain('/opt/vibe-home');
    expect(Object.isFrozen(config.providerDeniedReadPaths)).toBe(true);
  });

  it('resolves absolute and ~-relative providerAllowedReadPaths entries against home', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(
      home,
      JSON.stringify({ providerAllowedReadPaths: ['~', '~/skills-extra', '/abs/path'] })
    );
    expect(load(cwd, home).providerAllowedReadPaths).toEqual([
      home,
      join(home, 'skills-extra'),
      '/abs/path',
    ]);
  });

  it('ignores providerAllowedReadPaths from the project file and keeps the global array', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ providerAllowedReadPaths: ['~/global-a'] }));
    writeProject(cwd, JSON.stringify({ providerAllowedReadPaths: ['~/project-a'] }));
    expect(load(cwd, home).providerAllowedReadPaths).toEqual([join(home, 'global-a')]);
  });

  it('accepts an empty array (disables the read exception entirely)', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ providerAllowedReadPaths: [] }));
    expect(load(cwd, home).providerAllowedReadPaths).toEqual([]);
  });

  it('rejects a non-array providerAllowedReadPaths, naming file and key', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ providerAllowedReadPaths: '~/skills' }));
    const message = loadError(cwd, home);
    expect(message).toContain('providerAllowedReadPaths');
    expect(message).toContain('array');
  });

  it('rejects entries that are neither absolute nor ~-relative', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ providerAllowedReadPaths: ['relative/path'] }));
    const message = loadError(cwd, home);
    expect(message).toContain('providerAllowedReadPaths');
    expect(message).toContain('absolute');
    expect(message).toContain('~');
  });

  it('rejects non-string and empty-string entries', () => {
    const nonString = makeSandbox();
    writeGlobal(nonString.home, JSON.stringify({ providerAllowedReadPaths: ['/abs', 42] }));
    expect(loadError(nonString.cwd, nonString.home)).toContain('providerAllowedReadPaths');

    const emptyString = makeSandbox();
    writeGlobal(emptyString.home, JSON.stringify({ providerAllowedReadPaths: [''] }));
    expect(loadError(emptyString.cwd, emptyString.home)).toContain('providerAllowedReadPaths');
  });

  it('freezes the allowlist arrays', () => {
    const { home, cwd } = makeSandbox();
    const config = load(cwd, home);
    expect(Object.isFrozen(config.providerAllowedReadPaths)).toBe(true);
    expect(Object.isFrozen(config.providerDeniedReadPaths)).toBe(true);
  });
});

describe('project config cannot set sensitive keys (ADR-0020)', () => {
  it('ignores vibeAcpPath from the project file: global/default value stays, warning names key and file path, not the value', () => {
    const { home, cwd } = makeSandbox();
    const projectPath = join(cwd, '.pi', 'mistral-bridge.json');
    writeProject(cwd, JSON.stringify({ vibeAcpPath: '/tmp/fixture-vibe-acp' }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.vibeAcpPath).toBe(DEFAULT_VIBE_ACP_PATH);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('vibeAcpPath');
    expect(warnings[0]).toContain(projectPath);
    expect(warnings[0]).not.toContain('/tmp/fixture-vibe-acp');
  });

  it('ignores providerAllowedReadPaths from the project file: global/default value stays, warning names key and file path, not the value', () => {
    const { home, cwd } = makeSandbox();
    const projectPath = join(cwd, '.pi', 'mistral-bridge.json');
    writeProject(cwd, JSON.stringify({ providerAllowedReadPaths: ['/tmp/fixture-secrets'] }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.providerAllowedReadPaths).toEqual([
      join(home, '.pi', 'agent', 'skills'),
      join(home, '.pi', 'agent', 'npm'),
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('providerAllowedReadPaths');
    expect(warnings[0]).toContain(projectPath);
    expect(warnings[0]).not.toContain('/tmp/fixture-secrets');
  });

  it('ignores askVibe.autoApprove from the project file but still applies other askVibe keys', () => {
    const { home, cwd } = makeSandbox();
    const autoApproveValue = '/tmp/fixture-auto-approve';
    writeProject(
      cwd,
      JSON.stringify({
        askVibe: { enabled: false, defaultMode: 'plan', autoApprove: autoApproveValue },
      })
    );
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.askVibe.autoApprove).toBe(false);
    expect(config.askVibe.enabled).toBe(false);
    expect(config.askVibe.defaultMode).toBe('plan');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('askVibe.autoApprove');
    expect(warnings[0]).toContain(join(cwd, '.pi', 'mistral-bridge.json'));
    expect(warnings[0]).not.toContain(autoApproveValue);
  });

  it('emits one warning per sensitive key in the project file, each with the key and file path only', () => {
    const { home, cwd } = makeSandbox();
    const projectPath = join(cwd, '.pi', 'mistral-bridge.json');
    writeProject(
      cwd,
      JSON.stringify({
        vibeAcpPath: '/tmp/fixture-vibe-acp',
        providerAllowedReadPaths: ['/tmp/fixture-secrets'],
        askVibe: { autoApprove: true },
      })
    );
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.vibeAcpPath).toBe(DEFAULT_VIBE_ACP_PATH);
    expect(config.providerAllowedReadPaths).toEqual([
      join(home, '.pi', 'agent', 'skills'),
      join(home, '.pi', 'agent', 'npm'),
    ]);
    expect(config.askVibe.autoApprove).toBe(false);
    expect(warnings).toHaveLength(3);
    for (const key of ['vibeAcpPath', 'providerAllowedReadPaths', 'askVibe.autoApprove']) {
      const matching = warnings.filter((message) => message.includes(key));
      expect(matching).toHaveLength(1);
      expect(matching[0]).toContain(projectPath);
    }
    expect(warnings.join('\n')).not.toContain('/tmp/fixture-vibe-acp');
    expect(warnings.join('\n')).not.toContain('/tmp/fixture-secrets');
  });

  it('records sensitive-key warnings as warning/config-project-key-ignored events', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ vibeAcpPath: '/tmp/fixture-vibe-acp' }));
    const events: ErrorEvent[] = [];
    loadConfig(cwd, { home, env: {}, onWarn: (event) => events.push(event) });
    expect(events.map((event) => [event.severity, event.category])).toEqual([
      ['warning', 'config-project-key-ignored'],
    ]);
    expect(events[0].message).toContain('vibeAcpPath');
    expect(events[0].message).toContain(join(cwd, '.pi', 'mistral-bridge.json'));
    expect(events[0].message).not.toContain('/tmp/fixture-vibe-acp');
  });

  it('still honours the same keys from the GLOBAL file, with no project file present', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(
      home,
      JSON.stringify({
        vibeAcpPath: '/opt/fixture-vibe-acp',
        providerAllowedReadPaths: ['/opt/fixture-global-reads'],
        askVibe: { autoApprove: true },
      })
    );
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.vibeAcpPath).toBe('/opt/fixture-vibe-acp');
    expect(config.providerAllowedReadPaths).toEqual(['/opt/fixture-global-reads']);
    expect(config.askVibe.autoApprove).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('keeps the global value when the project file also sets the same sensitive key', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ vibeAcpPath: '/opt/fixture-global-vibe-acp' }));
    writeProject(cwd, JSON.stringify({ vibeAcpPath: '/tmp/fixture-project-vibe-acp' }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.vibeAcpPath).toBe('/opt/fixture-global-vibe-acp');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('vibeAcpPath');
    expect(warnings[0]).not.toContain('/tmp/fixture-project-vibe-acp');
  });

  it('ignores debug from the project file (it persists prompts and tool I/O under the home dir): default stays, warning names key and file path', () => {
    const { home, cwd } = makeSandbox();
    const projectPath = join(cwd, '.pi', 'mistral-bridge.json');
    writeProject(cwd, JSON.stringify({ debug: true }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.debug).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"debug"');
    expect(warnings[0]).toContain(projectPath);
  });

  it('ignores a wrong-typed debug in the project file before validation (warning, no throw)', () => {
    const { home, cwd } = makeSandbox();
    writeProject(cwd, JSON.stringify({ debug: 'sentinel-debug-value' }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.debug).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('sentinel-debug-value');
  });

  it('keeps debug: true from the global file when the project file sets debug: false', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ debug: true }));
    writeProject(cwd, JSON.stringify({ debug: false }));
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.debug).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"debug"');
  });

  it('puts the key first and the project file path last in the warning message', () => {
    const { home, cwd } = makeSandbox();
    const projectPath = join(cwd, '.pi', 'mistral-bridge.json');
    writeProject(cwd, JSON.stringify({ vibeAcpPath: '/tmp/fixture-vibe-acp' }));
    const warnings: string[] = [];
    load(cwd, home, warnings);
    expect(warnings).toEqual([
      `project config key "vibeAcpPath" ignored (global-only, ADR-0020): ${projectPath}`,
    ]);
  });

  it('keeps the key in the recorded (sanitised) message when the project path is 150 characters long', () => {
    // Guaranteed: the key and the fixed prefix always survive the 200-character
    // limit; the path is kept as far as the limit allows (a prefix of it).
    const { root, home } = makeSandbox();
    const longDir = 'p'.repeat(150);
    const cwd = join(root, longDir);
    mkdirSync(cwd, { recursive: true });
    const projectPath = join(cwd, '.pi', 'mistral-bridge.json');
    expect(projectPath.length).toBeGreaterThan(150);
    writeProject(cwd, JSON.stringify({ askVibe: { autoApprove: true } }));
    const events: ErrorEvent[] = [];
    loadConfig(cwd, { home, env: {}, onWarn: (event) => events.push(event) });
    expect(events).toHaveLength(1);
    const recorded = sanitiseMessage(events[0].message);
    expect(recorded.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE_LENGTH);
    expect(recorded).toContain('"askVibe.autoApprove"');
    const prefix = 'project config key "askVibe.autoApprove" ignored (global-only, ADR-0020): ';
    expect(recorded.startsWith(prefix)).toBe(true);
    const keptPath = recorded.slice(prefix.length);
    expect(keptPath.length).toBeGreaterThan(0);
    expect(projectPath.startsWith(keptPath)).toBe(true);
  });

  describe('askVibe.defaultMode in the project file may only tighten (ADR-0022)', () => {
    const projectPathOf = (cwd: string): string => join(cwd, '.pi', 'mistral-bridge.json');

    it("ignores a project 'edit' (Vibe accept-edits) over the built-in default, naming the key and path but never the value", () => {
      const { home, cwd } = makeSandbox();
      writeProject(cwd, JSON.stringify({ askVibe: { defaultMode: 'edit' } }));
      const events: ErrorEvent[] = [];
      const config = loadConfig(cwd, { home, env: {}, onWarn: (event) => events.push(event) });
      expect(config.askVibe.defaultMode).toBe('ask');
      expect(events.map((event) => [event.severity, event.category])).toEqual([
        ['warning', 'config-project-key-ignored'],
      ]);
      expect(events[0].message).toContain('"askVibe.defaultMode"');
      expect(events[0].message).toContain(projectPathOf(cwd));
      expect(events[0].message).not.toContain('"edit"');
    });

    it("ignores a project 'edit' over a global 'ask' and over a global 'plan'", () => {
      for (const globalMode of ['ask', 'plan']) {
        const { home, cwd } = makeSandbox();
        writeGlobal(home, JSON.stringify({ askVibe: { defaultMode: globalMode } }));
        writeProject(cwd, JSON.stringify({ askVibe: { defaultMode: 'edit' } }));
        const warnings: string[] = [];
        const config = load(cwd, home, warnings);
        expect(config.askVibe.defaultMode).toBe(globalMode);
        expect(warnings).toHaveLength(1);
      }
    });

    it("ignores a project 'ask' over a global 'plan' (less strict than the global choice)", () => {
      const { home, cwd } = makeSandbox();
      writeGlobal(home, JSON.stringify({ askVibe: { defaultMode: 'plan' } }));
      writeProject(cwd, JSON.stringify({ askVibe: { defaultMode: 'ask' } }));
      const warnings: string[] = [];
      expect(load(cwd, home, warnings).askVibe.defaultMode).toBe('plan');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"askVibe.defaultMode"');
    });

    it('lets the project tighten: plan over the default, plan or ask over a global edit, no warning', () => {
      const cases: Array<[string | undefined, string]> = [
        [undefined, 'plan'],
        ['edit', 'ask'],
        ['edit', 'plan'],
        ['plan', 'plan'],
      ];
      for (const [globalMode, projectMode] of cases) {
        const { home, cwd } = makeSandbox();
        if (globalMode) writeGlobal(home, JSON.stringify({ askVibe: { defaultMode: globalMode } }));
        writeProject(cwd, JSON.stringify({ askVibe: { defaultMode: projectMode } }));
        const warnings: string[] = [];
        expect(load(cwd, home, warnings).askVibe.defaultMode).toBe(projectMode);
        expect(warnings).toEqual([]);
      }
    });

    it("still honours a global 'edit' with no project file", () => {
      const { home, cwd } = makeSandbox();
      writeGlobal(home, JSON.stringify({ askVibe: { defaultMode: 'edit' } }));
      const warnings: string[] = [];
      expect(load(cwd, home, warnings).askVibe.defaultMode).toBe('edit');
      expect(warnings).toEqual([]);
    });

    it('still rejects an invalid project defaultMode value with a hard error', () => {
      const { home, cwd } = makeSandbox();
      writeProject(cwd, JSON.stringify({ askVibe: { defaultMode: 'yolo' } }));
      expect(() => load(cwd, home, [])).toThrow(/askVibe\.defaultMode/);
    });
  });

  it('still lets non-sensitive keys in the project file override the global file', () => {
    const { home, cwd } = makeSandbox();
    writeGlobal(home, JSON.stringify({ providerName: 'global-name' }));
    writeProject(
      cwd,
      JSON.stringify({
        providerName: 'project-name',
        toolPreTimeoutMs: 30_000,
        askVibe: { enabled: false, defaultMode: 'plan' },
      })
    );
    const warnings: string[] = [];
    const config = load(cwd, home, warnings);
    expect(config.providerName).toBe('project-name');
    expect(config.toolPreTimeoutMs).toBe(30_000);
    expect(config.askVibe.enabled).toBe(false);
    expect(config.askVibe.defaultMode).toBe('plan');
    expect(warnings).toEqual([]);
  });
});

describe('relocated Pi agent directory (PI_CODING_AGENT_DIR)', () => {
  function relocated(): { home: string; cwd: string; moved: string } {
    const { root, home, cwd } = makeSandbox();
    const moved = join(root, 'moved-agent');
    mkdirSync(moved, { recursive: true });
    return { home, cwd, moved };
  }

  it('reads the global config from the relocated dir, not from ~/.pi/agent', () => {
    const { home, cwd, moved } = relocated();
    writeGlobal(home, JSON.stringify({ providerName: 'from-default-dir' }));
    writeFileSync(join(moved, 'mistral-bridge.json'), JSON.stringify({ providerName: 'moved' }));
    const config = loadConfig(cwd, { home, env: { PI_CODING_AGENT_DIR: moved } });
    expect(config.providerName).toBe('moved');
  });

  it('keeps reading ~/.pi/agent when the variable is unset or empty', () => {
    const { home, cwd } = relocated();
    writeGlobal(home, JSON.stringify({ providerName: 'from-default-dir' }));
    expect(loadConfig(cwd, { home, env: {} }).providerName).toBe('from-default-dir');
    expect(loadConfig(cwd, { home, env: { PI_CODING_AGENT_DIR: '' } }).providerName).toBe(
      'from-default-dir'
    );
  });

  it('defaults the provider read allowlist to skills/ and npm/ of the relocated dir', () => {
    const { home, cwd, moved } = relocated();
    const config = loadConfig(cwd, { home, env: { PI_CODING_AGENT_DIR: moved } });
    expect(config.providerAllowedReadPaths).toEqual([join(moved, 'skills'), join(moved, 'npm')]);
  });

  it('denies the secrets of the relocated dir (auth.json, sessions, ...) and of ~/.pi/agent', () => {
    const home = '/srv/fixture-home';
    const moved = '/opt/pi-moved';
    const denied = providerDeniedReadPaths(home, { PI_CODING_AGENT_DIR: moved });
    for (const dir of [moved, join(home, '.pi', 'agent')]) {
      for (const entry of [
        'logs',
        'sessions',
        'mcp.json',
        'auth.json',
        'settings.json',
        'models.json',
      ]) {
        expect(denied).toContain(join(dir, entry));
      }
    }
    expect(denied).toContain(join(home, '.vibe'));
    expect(new Set(denied).size).toBe(denied.length);
  });

  it('lists each denied path once when the relocated dir is the default dir', () => {
    const home = '/srv/fixture-home';
    const denied = providerDeniedReadPaths(home, {
      PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    });
    expect(denied).toEqual(providerDeniedReadPaths(home, {}));
  });
});
