import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bridgeLogDir,
  defaultPiAgentDir,
  globalConfigPath,
  PI_AGENT_DIR_ENV_KEY,
  resolvePiAgentDir,
} from '../src/pi-paths.ts';

const HOME = '/srv/fixture-home';

describe('resolvePiAgentDir (Pi: PI_CODING_AGENT_DIR, --agent-dir)', () => {
  it('names the env var Pi documents', () => {
    expect(PI_AGENT_DIR_ENV_KEY).toBe('PI_CODING_AGENT_DIR');
  });

  it('defaults to <home>/.pi/agent', () => {
    expect(defaultPiAgentDir(HOME)).toBe(join(HOME, '.pi', 'agent'));
    expect(resolvePiAgentDir(HOME, {})).toBe(join(HOME, '.pi', 'agent'));
  });

  it('treats an unset or empty value as unset', () => {
    expect(resolvePiAgentDir(HOME, { PI_CODING_AGENT_DIR: undefined })).toBe(
      defaultPiAgentDir(HOME)
    );
    expect(resolvePiAgentDir(HOME, { PI_CODING_AGENT_DIR: '' })).toBe(defaultPiAgentDir(HOME));
  });

  it('uses an absolute value as is', () => {
    expect(resolvePiAgentDir(HOME, { PI_CODING_AGENT_DIR: '/opt/pi-agent' })).toBe('/opt/pi-agent');
  });

  it('expands ~ and ~/ against the home directory', () => {
    expect(resolvePiAgentDir(HOME, { PI_CODING_AGENT_DIR: '~' })).toBe(HOME);
    expect(resolvePiAgentDir(HOME, { PI_CODING_AGENT_DIR: '~/profiles/work' })).toBe(
      join(HOME, 'profiles', 'work')
    );
  });

  it('makes a relative value absolute, so path prefix checks stay meaningful', () => {
    expect(resolvePiAgentDir(HOME, { PI_CODING_AGENT_DIR: 'rel/agent' })).toBe(
      resolve('rel/agent')
    );
  });

  it('defaults the home directory and the environment to the process', () => {
    const saved = process.env.PI_CODING_AGENT_DIR;
    delete process.env.PI_CODING_AGENT_DIR;
    try {
      expect(resolvePiAgentDir()).toBe(defaultPiAgentDir(homedir()));
      process.env.PI_CODING_AGENT_DIR = '/opt/from-process-env';
      expect(resolvePiAgentDir()).toBe('/opt/from-process-env');
    } finally {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
    }
  });
});

describe('paths derived from the Pi agent dir', () => {
  it('puts the global config and the bridge logs under the agent dir', () => {
    const env = { PI_CODING_AGENT_DIR: '/opt/pi-agent' };
    expect(globalConfigPath(HOME, env)).toBe('/opt/pi-agent/mistral-bridge.json');
    expect(bridgeLogDir(HOME, env)).toBe('/opt/pi-agent/logs/mistral-bridge');
    expect(globalConfigPath(HOME, {})).toBe(join(HOME, '.pi', 'agent', 'mistral-bridge.json'));
    expect(bridgeLogDir(HOME, {})).toBe(join(HOME, '.pi', 'agent', 'logs', 'mistral-bridge'));
  });
});
