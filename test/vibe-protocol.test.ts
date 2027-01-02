import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk';
import {
  ACP_CLIENT_NAME,
  acpClientInfo,
  APPROVAL_POLICY_ASK,
  buildAcpMcpServerEntry,
  buildEnabledToolsEnvValue,
  buildEnabledToolsGlobs,
  buildBridgeToolMetaPrefix,
  buildMcpDisplayNamePrefix,
  buildProviderProcessEnv,
  isCompactionToolCall,
  DISABLE_AUTO_APPROVE,
  EXT_NOTIFICATION_CONFIG_CHANGED,
  NEVER_SET_ENV_KEYS,
  sanitizeInheritedEnv,
  sessionMcpServerName,
  VIBE_ENV_PREFIX,
  VIBE_HOME_ENV_KEY,
  PERMISSION_OPTION_ALLOW_ONCE,
  PERMISSION_OPTION_ALLOW_ONCE_OUTSIDE_WORKSPACE,
  PERMISSION_OPTION_REJECT_ONCE,
  PI_TOOL_PREFIX,
  PROVIDER_ENABLED_BUILTIN_TOOLS,
  SESSION_NEW_META_WORKSPACE_TRUST,
  TOOL_CALL_META_EFFECT_KIND,
  TOOL_CALL_META_TOOL_NAME,
  TOOL_CALL_UPDATE_RAW_OUTPUT_APPROVAL,
  ASK_VIBE_MODE_IDS,
  MCP_DISPLAY_NAME_PREFIX,
  MODE_CONFIG_OPTION_ID,
  MODEL_CONFIG_OPTION_ID,
  PROMPT_RESPONSE_USAGE,
  UNIFIED_HARNESS_CODE_TOOL,
  UNIFIED_HARNESS_DISCOVERY_TOOL,
  modeStateFromConfigOptions,
  resolveEffectiveVibeModeId,
  vibeModeIdFor,
  USAGE_UPDATE_COST,
  USAGE_UPDATE_META,
  VIBE_ENV,
  VIBE_DEFAULT_PROVIDER,
  MODEL_OPTION_META_THINKING_LEVELS,
  VIBE_EVIDENCE_FILE,
  VIBE_RATE_LIMIT_ERROR_CODE,
  VIBE_VERSION_VERIFIED,
} from '../src/vibe-protocol.ts';

// The shipped bridge identifies itself honestly with its real package version
// (AGENTS.md §14); read the same package.json the implementation reads.
const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

const MCP_SERVER = { name: 'pi', url: 'http://127.0.0.1:4711/mcp', token: 'test-token' };

describe('VIBE_* env key names (pinned so a Vibe rename fails loudly)', () => {
  it('pins every env key the bridge sets, exactly', () => {
    expect(VIBE_ENV).toEqual({
      ACTIVE_MODEL: 'VIBE_ACTIVE_MODEL',
      DEFAULT_APPROVAL_POLICY: 'VIBE_DEFAULT_APPROVAL_POLICY',
      ENABLE_AUTO_APPROVE: 'VIBE_ENABLE_AUTO_APPROVE',
      ENABLED_TOOLS: 'VIBE_ENABLED_TOOLS',
      MODELS: 'VIBE_MODELS',
    });
  });

  it('pins VIBE_HOME as a key the bridge must never set', () => {
    expect(NEVER_SET_ENV_KEYS).toEqual(['VIBE_HOME']);
  });

  it('records the primary verification target and the base-surface evidence file', () => {
    expect(VIBE_VERSION_VERIFIED).toBe('3.2.10');
    expect(VIBE_EVIDENCE_FILE).toBe('docs/research/2026-11-24-vibe-acp-surface.md');
  });

  it('matches the primary verification target the README names (drift guard)', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const targets = [
      ...readme.matchAll(/`vibe-acp` \*\*([\d.]+)\*\* \(primary verification target/g),
    ].map((match) => match[1]);
    expect(targets).toEqual([VIBE_VERSION_VERIFIED]);
  });
});

describe('allowlist glob builder (VIBE_ENABLED_TOOLS)', () => {
  it('pins the Pi tool prefix', () => {
    expect(PI_TOOL_PREFIX).toBe('pi__');
  });

  it('pins read_file as the only enabled Vibe builtin (ADR-0011)', () => {
    expect(PROVIDER_ENABLED_BUILTIN_TOOLS).toEqual(['read_file']);
  });

  it('builds ["<family>_[0-9]*_pi__*", "read_file"] from the MCP server family: digits-only session suffix (ADR-0011, ADR-0019)', () => {
    expect(buildEnabledToolsGlobs('pi')).toEqual(['pi_[0-9]*_pi__*', 'read_file']);
    expect(buildEnabledToolsGlobs('bridge')).toEqual(['bridge_[0-9]*_pi__*', 'read_file']);
  });

  it('names each ACP session server <family>_<scope label> (ADR-0019)', () => {
    expect(sessionMcpServerName('pi', 3)).toBe('pi_3');
    expect(sessionMcpServerName('bridge', 12)).toBe('bridge_12');
  });

  it('survives Vibe display-name normalization: the glob matches the normalized tool name and the server name is unchanged (ADR-0019)', () => {
    // Mirrors vibe 3.1.4 `_mcp_naming.py::_normalize_identifier`: every char
    // outside [A-Za-z0-9_$] becomes `_`. Display names are normalize(`<server>_<tool>`).
    const normalize = (value: string): string => value.replace(/[^A-Za-z0-9_$]/g, '_');
    // minimal fnmatch: `*` = any run, `[0-9]` = a digit; everything else literal
    const fnmatch = (glob: string, name: string): boolean =>
      new RegExp(`^${glob.replace(/[.+?^${}()|\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(name);
    const [piToolGlob] = buildEnabledToolsGlobs('pi');
    for (const label of [1, 7, 42]) {
      const serverName = sessionMcpServerName('pi', label);
      expect(normalize(serverName)).toBe(serverName);
      expect(fnmatch(piToolGlob, normalize(`${serverName}_pi__echo`))).toBe(true);
    }
    // a user server that merely starts with the family does not match
    expect(fnmatch(piToolGlob, normalize('pi_notes_pi__echo'))).toBe(false);
  });

  it('normalizes the server name the same way Vibe normalizes display names', () => {
    // Vibe publishes `{normalized_server}_pi__<tool>` and matches the allowlist
    // against that display name; `normalizeMcpServerName` applies the 3.1.4 rule
    // `[^A-Za-z0-9_$] -> _` (a hyphen becomes `_` too). With a raw name the glob
    // matches nothing and every Pi tool is policy-denied without a permission request.
    expect(buildEnabledToolsGlobs('pi.bridge')).toEqual(['pi_bridge_[0-9]*_pi__*', 'read_file']);
    expect(buildEnabledToolsGlobs('pi bridge')).toEqual(['pi_bridge_[0-9]*_pi__*', 'read_file']);
    expect(buildEnabledToolsGlobs('pi-bridge')).toEqual(['pi_bridge_[0-9]*_pi__*', 'read_file']);
  });

  it('serializes the globs as a JSON array env value', () => {
    expect(buildEnabledToolsEnvValue('pi')).toBe('["pi_[0-9]*_pi__*","read_file"]');
    expect(JSON.parse(buildEnabledToolsEnvValue('pi'))).toEqual(['pi_[0-9]*_pi__*', 'read_file']);
  });
});

describe('MCP server wiring', () => {
  it('builds the ACP session/new mcpServers entry: http + bearer header', () => {
    expect(buildAcpMcpServerEntry(MCP_SERVER)).toEqual({
      type: 'http',
      name: 'pi',
      url: 'http://127.0.0.1:4711/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer test-token' }],
    });
  });
});

describe('provider-mode process env (ADR-0006 / ADR-0007)', () => {
  it('sets exactly the five VIBE_* vars with the verified values, and never VIBE_MCP_SERVERS (ADR-0018)', () => {
    const env = buildProviderProcessEnv({
      modelAlias: 'devstral-small',
      mcpServer: MCP_SERVER,
      thinking: { apiId: 'devstral-small-latest', level: 'high' },
    });
    expect(Object.keys(env).sort()).toEqual(Object.values(VIBE_ENV).sort() as unknown as string[]);
    expect(env[VIBE_ENV.ACTIVE_MODEL]).toBe('devstral-small');
    expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe('ask');
    expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe(APPROVAL_POLICY_ASK);
    expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe('false');
    expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe(DISABLE_AUTO_APPROVE);
    expect(env[VIBE_ENV.ENABLED_TOOLS]).toBe('["pi_[0-9]*_pi__*","read_file"]');
    // no spawn-time VIBE_MCP_SERVERS (ADR-0018): env-configured servers
    // override same-named ACP mcpServers entries whole, so the entry would
    // replace every per-session scope with the default (empty) one
    expect('VIBE_MCP_SERVERS' in env).toBe(false);
  });

  it('never contains a forbidden env key (VIBE_HOME)', () => {
    const env = buildProviderProcessEnv({ modelAlias: 'm', mcpServer: MCP_SERVER });
    for (const key of NEVER_SET_ENV_KEYS) {
      expect(key in env).toBe(false);
    }
  });

  it('omits VIBE_ACTIVE_MODEL / VIBE_ENABLED_TOOLS for a discovery-only process, and never sets VIBE_MCP_SERVERS (ADR-0005/0018)', () => {
    const env = buildProviderProcessEnv({});
    expect(env[VIBE_ENV.ACTIVE_MODEL]).toBeUndefined();
    expect(env[VIBE_ENV.ENABLED_TOOLS]).toBeUndefined();
    expect('VIBE_MCP_SERVERS' in env).toBe(false);
    // the permission policy stays provider-mode even without a bridge server
    expect(env[VIBE_ENV.DEFAULT_APPROVAL_POLICY]).toBe(APPROVAL_POLICY_ASK);
    expect(env[VIBE_ENV.ENABLE_AUTO_APPROVE]).toBe(DISABLE_AUTO_APPROVE);
    for (const key of NEVER_SET_ENV_KEYS) {
      expect(key in env).toBe(false);
    }
  });
});

describe('ACP clientInfo (honest identification, AGENTS.md §14)', () => {
  it('pins the client name exactly', () => {
    expect(ACP_CLIENT_NAME).toBe('pi-mistral-bridge');
  });

  it('sends the real package version', () => {
    expect(acpClientInfo()).toEqual({ name: 'pi-mistral-bridge', version: pkg.version });
  });
});

describe('Vibe-specific ACP _meta / extension surfaces (pinned literals)', () => {
  it('pins the session/new workspace_trust _meta key', () => {
    expect(SESSION_NEW_META_WORKSPACE_TRUST).toBe('workspace_trust');
  });

  it('pins the tool_call _meta keys used for permission mapping', () => {
    expect(TOOL_CALL_META_TOOL_NAME).toBe('tool_name');
    expect(TOOL_CALL_META_EFFECT_KIND).toBe('effect_kind');
  });

  it('pins the tool_call_update rawOutput approval _meta key', () => {
    expect(TOOL_CALL_UPDATE_RAW_OUTPUT_APPROVAL).toBe('approval');
  });

  it('pins the usage_update cost field and _meta token counters', () => {
    expect(USAGE_UPDATE_COST).toBe('cost');
    expect(USAGE_UPDATE_META).toEqual({
      promptTokens: 'promptTokens',
      completionTokens: 'completionTokens',
      cachedTokens: 'cachedTokens',
      totalTokens: 'totalTokens',
      steps: 'steps',
      lastTurnTotalTokens: 'lastTurnTotalTokens',
    });
  });

  it('pins the _config/changed extension notification method', () => {
    expect(EXT_NOTIFICATION_CONFIG_CHANGED).toBe('_config/changed');
  });

  it('pins the only permission options the bridge may answer', () => {
    expect(PERMISSION_OPTION_ALLOW_ONCE).toBe('allow_once');
    expect(PERMISSION_OPTION_REJECT_ONCE).toBe('reject_once');
    expect(PERMISSION_OPTION_ALLOW_ONCE_OUTSIDE_WORKSPACE).toBe('allow_once_outside_workspace');
  });

  it('pins the ACP error code Vibe answers a rate limit with (vibe/acp/exceptions.py RATE_LIMITED)', () => {
    expect(VIBE_RATE_LIMIT_ERROR_CODE).toBe(-31001);
  });

  it('pins the unified-harness pseudo-tools that are not Pi tools', () => {
    expect(UNIFIED_HARNESS_DISCOVERY_TOOL).toBe('search_tool_functions');
    expect(UNIFIED_HARNESS_CODE_TOOL).toBe('run_typescript');
  });

  it('pins the session config option id that carries the model list (T7 reads it)', () => {
    expect(MODEL_CONFIG_OPTION_ID).toBe('model');
  });

  it('pins the session/prompt response usage field (unstable ACP v1 field Vibe populates)', () => {
    expect(PROMPT_RESPONSE_USAGE).toBe('usage');
  });
});

describe('compaction tool_call (ADR-0035; vibe-acp 3.2.3)', () => {
  const toolCall = (meta?: Record<string, unknown>): acp.SessionUpdate => ({
    sessionUpdate: 'tool_call',
    toolCallId: 'checkpoint-1',
    title: 'Compacting conversation',
    status: 'in_progress',
    ...(meta ? { _meta: meta } : {}),
  });

  it('recognises a tool_call with _meta.checkpoint_kind "compaction"', () => {
    expect(isCompactionToolCall(toolCall({ checkpoint_kind: 'compaction' }))).toBe(true);
  });

  it('rejects other tool calls, other checkpoint kinds and the follow-up update', () => {
    expect(isCompactionToolCall(toolCall())).toBe(false);
    expect(isCompactionToolCall(toolCall({ checkpoint_kind: 'other' }))).toBe(false);
    expect(
      isCompactionToolCall({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'checkpoint-1',
        status: 'completed',
        _meta: { checkpoint_kind: 'compaction' },
      })
    ).toBe(false);
  });
});

describe('sanitizeInheritedEnv (AGENTS.md §15: no inherited VIBE_* reaches the child)', () => {
  it('pins the Vibe env-layer prefix and the VIBE_HOME exception', () => {
    expect(VIBE_ENV_PREFIX).toBe('VIBE_');
    expect(VIBE_HOME_ENV_KEY).toBe('VIBE_HOME');
    expect(NEVER_SET_ENV_KEYS).toEqual([VIBE_HOME_ENV_KEY]);
  });

  it('drops every inherited VIBE_* key except VIBE_HOME (e.g. VIBE_TOOLS auto-approve, auto-approve policy)', () => {
    const env = sanitizeInheritedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/var/test-home',
      VIBE_TOOLS: '{"x_pi__y":{"permission":"always"}}',
      VIBE_DEFAULT_APPROVAL_POLICY: 'auto',
      VIBE_ENABLE_AUTO_APPROVE: 'true',
      VIBE_ANYTHING_ELSE: '1',
      VIBE_HOME: '/custom/vibe-home',
      UNRELATED: 'keep',
    });
    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/var/test-home',
      VIBE_HOME: '/custom/vibe-home',
      UNRELATED: 'keep',
    });
  });

  it('passes an inherited VIBE_HOME through unchanged and drops undefined values', () => {
    const env = sanitizeInheritedEnv({ VIBE_HOME: '/opt/vibe', MAYBE: undefined });
    expect(env).toEqual({ VIBE_HOME: '/opt/vibe' });
    expect(sanitizeInheritedEnv({})).toEqual({});
  });

  it('keeps the buildProviderProcessEnv invariant: its output never contains VIBE_HOME', () => {
    const env = buildProviderProcessEnv({ modelAlias: 'm', mcpServer: MCP_SERVER });
    expect(env).not.toHaveProperty(VIBE_HOME_ENV_KEY);
    for (const key of NEVER_SET_ENV_KEYS) expect(env).not.toHaveProperty(key);
  });

  it('drops inherited VIBE_* keys in ANY casing (Vibe parses its env case-insensitively, vibe-acp 3.2.10)', () => {
    // vibe/core/config/layers/environment.py builds _VariablesSource with
    // case_sensitive=False and filters with name.upper().startswith("VIBE_");
    // _load_env_vars keys the result by name.lower() with later (sorted)
    // entries winning — so a lowercase inherited key overrides the bridge-set
    // uppercase one. Sanitization must match the prefix case-insensitively.
    const env = sanitizeInheritedEnv({
      PATH: '/usr/bin:/bin',
      vibe_enable_auto_approve: 'true',
      Vibe_Enabled_Tools: '*',
      vibe_default_approval_policy: 'auto',
      VIBE_enable_auto_approve: 'true',
      vIbE_AnYtHiNg: '1',
      UNRELATED: 'keep',
    });
    expect(env).toEqual({ PATH: '/usr/bin:/bin', UNRELATED: 'keep' });
  });

  it('passes VIBE_HOME through in any casing, unchanged (AGENTS.md §14: never hide the user VIBE_HOME)', () => {
    // The bridge never sets VIBE_HOME, so there is no bridge value to protect:
    // any casing of the user's own one passes through as-is.
    expect(sanitizeInheritedEnv({ VIBE_HOME: '/opt/vibe' })).toEqual({ VIBE_HOME: '/opt/vibe' });
    expect(sanitizeInheritedEnv({ vibe_home: '/opt/vibe' })).toEqual({ vibe_home: '/opt/vibe' });
    expect(sanitizeInheritedEnv({ Vibe_Home: '/opt/vibe' })).toEqual({ Vibe_Home: '/opt/vibe' });
  });

  it('merged child env (sanitize + buildProviderProcessEnv, as in VibeAcpProcess.start): no case variant conflicts with the bridge-set keys', () => {
    const hostile = {
      PATH: '/usr/bin:/bin',
      vibe_enable_auto_approve: 'true',
      Vibe_Enabled_Tools: '*',
      vibe_default_approval_policy: 'auto',
      VIBE_ACTIVE_MODEL: 'inherited-model',
      vibe_models: '{"inherited":{"thinking":"high"}}',
      VIBE_HOME: '/opt/vibe',
    };
    const sanitized = sanitizeInheritedEnv(hostile);
    // Among VIBE_* keys only VIBE_HOME casings may survive sanitization.
    for (const key of Object.keys(sanitized)) {
      const upper = key.toUpperCase();
      if (upper.startsWith(VIBE_ENV_PREFIX)) expect(upper).toBe(VIBE_HOME_ENV_KEY);
    }
    // Mirror VibeAcpProcess.start (src/acp-client.ts): bridge env layered on top.
    const env: Record<string, string> = { ...sanitized };
    const bridgeEnv = buildProviderProcessEnv({ modelAlias: 'm', mcpServer: MCP_SERVER });
    Object.assign(env, bridgeEnv);
    for (const key of Object.keys(bridgeEnv)) {
      expect(env[key]).toBe(bridgeEnv[key]);
      // No differently-cased twin of a bridge-set key may survive alongside it.
      expect(Object.keys(env).filter((k) => k.toUpperCase() === key.toUpperCase())).toEqual([key]);
    }
    expect(env[VIBE_HOME_ENV_KEY]).toBe('/opt/vibe');
  });
});

describe('bridge tool _meta.tool_name prefix (3.1.4 wire form)', () => {
  it('pins the unified-harness mcp_<server>. display-name prefix and the pi__ tool prefix', () => {
    expect(MCP_DISPLAY_NAME_PREFIX).toBe('mcp_');
    expect(PI_TOOL_PREFIX).toBe('pi__');
  });

  it('builds mcp_<server>.pi__ from the MCP server name, normalizing the name like Vibe', () => {
    // observed on the wire (spikes/out/*-acp-raw.jsonl): "tool_name":"mcp_pi.pi__echo"
    expect(buildBridgeToolMetaPrefix('pi')).toBe('mcp_pi.pi__');
    expect(buildBridgeToolMetaPrefix('pislow')).toBe('mcp_pislow.pi__');
    // Vibe normalizes the server name ([^A-Za-z0-9_$] → _) in display names
    expect(buildBridgeToolMetaPrefix('my server')).toBe('mcp_my_server.pi__');
    expect(buildMcpDisplayNamePrefix('pi')).toBe('mcp_pi.');
    expect(buildMcpDisplayNamePrefix('my server')).toBe('mcp_my_server.');
  });

  it('normalizes hyphens like Vibe 3.1.4 ([^A-Za-z0-9_$] → _): a hyphenated server name still predicts the published display name', () => {
    // run 6 (vibe-acp 3.1.4, `_mcp_naming.py::_normalize_identifier`): server
    // "pi-1" publishes the display name "pi_1_pi__echo_a" — a hyphen does not
    // survive, only [A-Za-z0-9_$] does
    expect(buildMcpDisplayNamePrefix('pi-1')).toBe('mcp_pi_1.');
    expect(buildBridgeToolMetaPrefix('pi-1')).toBe('mcp_pi_1.pi__');
  });

  it('predicts both prefixes from the normalized name and keeps session server names fixed points of it (ADR-0006/0019)', () => {
    const normalize = (value: string): string => value.replace(/[^A-Za-z0-9_$]/g, '_');
    for (const name of ['pi', 'pi-1', 'my server']) {
      expect(buildMcpDisplayNamePrefix(name)).toBe(`mcp_${normalize(name)}.`);
      expect(buildBridgeToolMetaPrefix(name)).toBe(`mcp_${normalize(name)}.pi__`);
    }
    // ADR-0019 session names must already be Vibe-normalized: Vibe rewrites
    // nothing, so the predicted prefix always matches the published name
    for (const label of [1, 2, 3]) {
      const name = sessionMcpServerName('pi', label);
      expect(normalize(name)).toBe(name);
    }
  });
});

describe('AskVibe mode ids (ADR-0004; Vibe 3.1.4 approval policies)', () => {
  it('pins the session config option id of the mode select', () => {
    expect(MODE_CONFIG_OPTION_ID).toBe('mode');
  });

  it('maps ask/plan/edit to Vibe’s ask/plan/accept-edits policy ids (edit → accept-edits)', () => {
    // 3.1.4: session/set_mode maps 1:1 to the approval policy
    // (research doc §a, vibe/acp/agent.py:1074-1083); the ids are Vibe's, pinned
    // here so a rename in a future Vibe fails loudly (AGENTS.md §16).
    expect(vibeModeIdFor('ask')).toBe('ask');
    expect(vibeModeIdFor('plan')).toBe('plan');
    expect(vibeModeIdFor('edit')).toBe('accept-edits');
    expect(Object.keys(ASK_VIBE_MODE_IDS).sort()).toEqual(['ask', 'edit', 'plan']);
  });

  it('resolveEffectiveVibeModeId: requested mode advertised → set verbatim, no note', () => {
    const modes = {
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'accept-edits', name: 'Accept edits' },
      ],
    };
    expect(resolveEffectiveVibeModeId('accept-edits', modes)).toEqual({
      modeId: 'accept-edits',
      set: true,
    });
  });

  it('resolveEffectiveVibeModeId: plan (removed in vibe-acp 3.0.0) falls back to ask; edit falls back accept-edits→ask; never to smart/auto-approve', () => {
    const askOnly = { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }] };
    const planRes = resolveEffectiveVibeModeId('plan', askOnly);
    expect(planRes.modeId).toBe('ask');
    expect(planRes.set).toBe(true);
    expect(planRes.note).toMatch(/plan/);
    const editRes = resolveEffectiveVibeModeId('accept-edits', askOnly);
    expect(editRes.modeId).toBe('ask');
    expect(editRes.set).toBe(true);
    // unsafe policies are NEVER a fallback (AGENTS.md §15)
    const unsafeOnly = {
      currentModeId: 'auto-approve',
      availableModes: [
        { id: 'smart-approve', name: 'Smart' },
        { id: 'auto-approve', name: 'Auto' },
      ],
    };
    const res = resolveEffectiveVibeModeId('plan', unsafeOnly);
    expect(res.set).toBe(false); // process default kept, not auto-approve
    expect(res.modeId).toBe('auto-approve'); // the session's currentModeId, reported as-is
    expect(res.note).toBeDefined();
  });

  it('resolveEffectiveVibeModeId: no modes advertised → process default, set=false, note', () => {
    expect(
      resolveEffectiveVibeModeId('plan', { currentModeId: 'ask', availableModes: [] })
    ).toEqual({
      modeId: 'ask',
      set: false,
      note: expect.stringMatching(/availableModes/) as unknown as string,
    });
    const none = resolveEffectiveVibeModeId('plan', undefined);
    expect(none.set).toBe(false);
    expect(none.modeId).toBe('plan'); // requested id as last resort, note explains
    expect(none.note).toBeDefined();
  });

  it('modeStateFromConfigOptions: builds the mode state from the session/new mode select option', () => {
    const configOptions = [
      {
        id: 'mode',
        category: 'mode',
        type: 'select',
        name: 'Mode',
        currentValue: 'ask',
        options: [
          { value: 'ask', name: 'Ask' },
          { value: 'accept-edits', name: 'Accept edits' },
        ],
      },
      {
        id: 'model',
        category: 'model',
        type: 'select',
        name: 'Model',
        currentValue: 'x',
        options: [],
      },
    ] as unknown as acp.SessionConfigOption[];
    expect(modeStateFromConfigOptions(configOptions)).toEqual({
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'accept-edits', name: 'Accept edits' },
      ],
    });
    expect(modeStateFromConfigOptions([])).toBeUndefined();
    expect(modeStateFromConfigOptions(null)).toBeUndefined();
    expect(
      modeStateFromConfigOptions([
        { id: 'thinking', category: 'x', type: 'boolean', name: 'T', currentValue: true },
      ] as unknown as acp.SessionConfigOption[])
    ).toBeUndefined();
  });
});

describe('thinking override env (ADR-0024)', () => {
  it('sets VIBE_MODELS to one full model entry carrying the thinking level for the active alias', () => {
    const env = buildProviderProcessEnv({
      modelAlias: 'zai-glm-5-3',
      mcpServer: MCP_SERVER,
      thinking: { apiId: 'zai-glm-5-3-api', level: 'max' },
    });
    expect(JSON.parse(env[VIBE_ENV.MODELS])).toEqual([
      {
        alias: 'zai-glm-5-3',
        name: 'zai-glm-5-3-api',
        provider: VIBE_DEFAULT_PROVIDER,
        thinking: 'max',
      },
    ]);
    expect(VIBE_DEFAULT_PROVIDER).toBe('mistral');
  });

  it('sets no VIBE_MODELS without a thinking override, nor without a model alias', () => {
    expect(
      buildProviderProcessEnv({ modelAlias: 'm', mcpServer: MCP_SERVER })[VIBE_ENV.MODELS]
    ).toBeUndefined();
    expect(
      buildProviderProcessEnv({ thinking: { apiId: 'm', level: 'high' } })[VIBE_ENV.MODELS]
    ).toBeUndefined();
  });

  it('names the model option _meta key that carries a model thinking levels', () => {
    expect(MODEL_OPTION_META_THINKING_LEVELS).toBe('thinking_levels');
  });
});
