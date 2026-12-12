/**
 * Where Pi keeps its per-user files, and which of them the bridge uses
 * (ADR-0029). Pi lets the user move its agent directory away from
 * `~/.pi/agent` with the `PI_CODING_AGENT_DIR` environment variable or the
 * `--agent-dir` flag, which sets the same variable at startup. The bridge
 * follows that choice for its global config, its logs and the paths it
 * protects or allows for provider-mode reads (ADR-0014).
 *
 * The rules mirror Pi's own `getAgentDir()`; they are re-implemented here
 * instead of imported so that they work on every Pi the peer range admits and
 * can be tested with an injected home directory and environment.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The environment variable Pi reads to relocate its agent directory. */
export const PI_AGENT_DIR_ENV_KEY = 'PI_CODING_AGENT_DIR';

/** Pi's default agent directory: `<home>/.pi/agent`. */
export function defaultPiAgentDir(home: string): string {
  return join(home, '.pi', 'agent');
}

/**
 * The agent directory Pi uses in this process. An unset or empty variable
 * means the default. `~` and `~/...` expand against `home`; a relative value
 * becomes absolute (Pi resolves it against its working directory), so prefix
 * checks on the result stay meaningful. Read at call time, never cached: Pi
 * applies `--agent-dir` after its modules have loaded.
 */
export function resolvePiAgentDir(
  home: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const value = env[PI_AGENT_DIR_ENV_KEY];
  if (value === undefined || value.length === 0) return defaultPiAgentDir(home);
  if (value === '~') return home;
  if (value.startsWith('~/')) return join(home, value.slice(2));
  return resolve(value);
}

/** The bridge's global config file: `<agent dir>/mistral-bridge.json`. */
export function globalConfigPath(
  home: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  return join(resolvePiAgentDir(home, env), 'mistral-bridge.json');
}

/** The bridge's log dir, shared by debug logs and error log: `<agent dir>/logs/mistral-bridge`. */
export function bridgeLogDir(
  home: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  return join(resolvePiAgentDir(home, env), 'logs', 'mistral-bridge');
}
