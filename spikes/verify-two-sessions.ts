/**
 * Spike (throwaway, not shipped, AGENTS.md §4/§17): verify ADR-0018 against
 * the REAL vibe-acp (needs an owner-approved paid run; hard budget: exactly
 * 2 prompts on Vibe's default model, no retries).
 *
 * Variant (ADR-0019): unique MCP server name per session, as
 * `sessionMcpServerName('pi', label)` yields them (pi-1 / pi-2), and the
 * shipped gating glob `pi-[0-9]*_pi__*` (start() name = family 'pi');
 * hypothesis: Vibe keys MCP auth state by server name, so identical names
 * collapse onto one session's server.
 *
 * Question: with two CONCURRENT ACP sessions in ONE vibe-acp process, each
 * bound to its own bridge scope listener (`await bridge.openScope()`), does
 * each session see and call only its own tool?
 *
 * Run: npx tsx spikes/verify-two-sessions.ts
 * Exit 0 = PASS, 1 = FAIL / error, 2 = precondition failed before any prompt.
 * Output is content-free: tool names, counts, stop reasons, token totals.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createMcpBridge, type BridgeScope } from '../src/mcp-bridge.ts';
import { VibeAcpProcess } from '../src/acp-client.ts';

const GLOBAL_TIMEOUT_MS = 120_000;

interface Probe {
  readonly label: 'A' | 'B';
  readonly own: string;
  readonly other: string;
  readonly scope: BridgeScope;
  /** piToolName of every call this scope's batch handler received. */
  readonly received: string[];
}

function echoTool(name: string) {
  return {
    name, // the bridge serves it as `pi__<name>`
    description: 'Echoes the given text back to the caller.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo.' } },
      required: ['text'],
    },
  };
}

function attach(probe: Probe): void {
  probe.scope.setTools([echoTool(probe.own)]);
  probe.scope.onBatch((calls) => {
    for (const call of calls) {
      probe.received.push(call.piToolName);
      console.log('[batch ' + probe.label + '] tool=' + call.piToolName);
    }
    probe.scope.deliverResults(
      calls.map((call) => ({
        callId: call.callId,
        content: [{ type: 'text' as const, text: 'echo: ok' }],
      }))
    );
  });
}

function promptFor(probe: Probe): string {
  return (
    'Call the ' +
    probe.own +
    ' tool with text "' +
    probe.label.toLowerCase() +
    '-ok". Then answer in one short sentence: did you also have a tool named ' +
    probe.other +
    ' available (yes or no)?'
  );
}

async function main(): Promise<void> {
  const timer = setTimeout(() => {
    console.error('GLOBAL TIMEOUT after ' + GLOBAL_TIMEOUT_MS + ' ms - terminating');
    process.exit(1);
  }, GLOBAL_TIMEOUT_MS);
  timer.unref();

  const logDir = '/tmp/mistral-bridge-spike';
  mkdirSync(logDir, { recursive: true });

  const portLabels = new Map<string, string>();
  const bridge = await createMcpBridge({
    serverName: 'pi',
    logger: (line: string) => {
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        let out = '[bridge] ev=' + (typeof rec.ev === 'string' ? rec.ev : '?');
        if (typeof rec.name === 'string') out += ' name=' + rec.name;
        if (typeof rec.count === 'number') out += ' count=' + rec.count;
        if (rec.ev === 'unauthorized' && typeof rec.url === 'string') {
          const port = new URL(rec.url, 'http://127.0.0.1').port;
          out += ' port=' + (portLabels.get(port) ?? 'other');
        }
        console.log(out);
      } catch {
        // diagnostics only; never fail the spike
      }
    },
  });
  const scopeA = await bridge.openScope();
  const scopeB = await bridge.openScope();
  const probeA: Probe = { label: 'A', own: 'echo_a', other: 'echo_b', scope: scopeA, received: [] };
  const probeB: Probe = { label: 'B', own: 'echo_b', other: 'echo_a', scope: scopeB, received: [] };
  attach(probeA);
  attach(probeB);

  const cwd = mkdtempSync(tmpdir() + '/spike-two-sessions-');
  let proc: VibeAcpProcess | undefined;
  const sessions: { close(): Promise<unknown> }[] = [];
  try {
    // Precondition (before any prompt): two distinct listeners.
    const portA = new URL(scopeA.url).port;
    const portB = new URL(scopeB.url).port;
    if (!portA || !portB || portA === portB) {
      console.error('PRECONDITION FAILED: scope ports are not two distinct ports');
      process.exitCode = 2;
      return;
    }
    console.log('[setup] scope ports distinct: true');
    portLabels.set(portA, 'A');
    portLabels.set(portB, 'B');

    // modelAlias omitted: Vibe runs on its own default model (ADR-0005);
    // mcpServer names the server for the VIBE_ENABLED_TOOLS gate only,
    // no VIBE_MCP_SERVERS env; servers come via session/new.
    proc = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd,
      mcpServer: { name: 'pi', url: scopeA.url, token: scopeA.token },
      abortWatchdogMs: 10000,
      debug: false,
      logDir,
      logFileBase: 'spike-two-sessions',
    });

    const sessionA = await proc.newSession({
      cwd,
      mcpServer: { name: 'pi-1', url: scopeA.url, token: scopeA.token },
    });
    sessions.push(sessionA);
    const sessionB = await proc.newSession({
      cwd,
      mcpServer: { name: 'pi-2', url: scopeB.url, token: scopeB.token },
    });
    sessions.push(sessionB);

    if (sessions.length !== 2 || sessionA === sessionB) {
      console.error('PRECONDITION FAILED: not exactly 2 distinct sessions');
      process.exitCode = 2;
      return;
    }
    console.log('[setup] sessions=2');

    // Exactly 2 prompts, concurrent, no retries.
    const runTurn = async (
      probe: Probe,
      session: typeof sessionA
    ): Promise<{ stopReason: string; tokens: number }> => {
      const prompt = session.prompt(promptFor(probe));
      for await (const ev of prompt) {
        if (ev.type === 'tool_call') {
          console.log('[tool_call ' + probe.label + '] name=' + ev.toolCall.name);
        }
      }
      const result = await prompt.result();
      console.log(
        '[result ' + probe.label + '] stopReason=' + result.stopReason + ' tokens=' + result.usage.totalTokens
      );
      return { stopReason: String(result.stopReason), tokens: result.usage.totalTokens };
    };
    const [resA, resB] = await Promise.all([runTurn(probeA, sessionA), runTurn(probeB, sessionB)]);

    const failures: string[] = [];
    const count = (probe: Probe, name: string): number =>
      probe.received.filter((n) => n === name).length;
    if (count(probeA, 'echo_a') !== 1) failures.push('A: echo_a calls=' + count(probeA, 'echo_a') + ' (want 1)');
    if (count(probeA, 'echo_b') !== 0) failures.push('A: echo_b calls=' + count(probeA, 'echo_b') + ' (want 0)');
    if (count(probeB, 'echo_b') !== 1) failures.push('B: echo_b calls=' + count(probeB, 'echo_b') + ' (want 1)');
    if (count(probeB, 'echo_a') !== 0) failures.push('B: echo_a calls=' + count(probeB, 'echo_a') + ' (want 0)');
    if (resA.stopReason !== 'end_turn') failures.push('A: stopReason=' + resA.stopReason + ' (want end_turn)');
    if (resB.stopReason !== 'end_turn') failures.push('B: stopReason=' + resB.stopReason + ' (want end_turn)');

    console.log('[summary] A received=' + JSON.stringify(probeA.received) + ' B received=' + JSON.stringify(probeB.received));
    console.log('[summary] total tokens=' + (resA.tokens + resB.tokens));
    console.log('[summary] unauthorizedRequests=' + bridge.stats.unauthorizedRequests);
    if (failures.length === 0) {
      console.log('VERDICT: PASS - each session saw and called only its own tool');
      process.exitCode = 0;
    } else {
      console.log('VERDICT: FAIL - ' + failures.join('; '));
      process.exitCode = 1;
    }
  } finally {
    for (const session of sessions) {
      await session.close().catch(() => undefined);
    }
    await scopeA.close();
    await scopeB.close();
    if (proc) await proc.terminate('spike done');
    await bridge.close();
  }
}

main().catch((error: unknown) => {
  console.error('SPIKE ERROR:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
