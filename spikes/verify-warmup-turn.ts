/**
 * Spike (throwaway, not shipped, AGENTS.md §4/§17): verify against the REAL
 * vibe-acp whether a plain first turn ("warm-up") before the first tool turn
 * changes tool discovery on a session. Budget: exactly 2 prompts. Run only
 * with owner approval (AGENTS.md §4). No retries, no concurrency.
 *
 * Setup: ONE bridge scope (A) and ONE ACP session named `pi_1` with one tool
 * (`echo_a`, served as `pi__echo_a`).
 *   Turn 1: a plain prompt that needs no tool.
 *   Turn 2: a prompt that asks Vibe to call `echo_a`.
 *
 * Verdict: PASS iff after turn 2 the scope received exactly one `echo_a` and
 * both stop reasons are `end_turn`. Whether `echo_a` was already received in
 * turn 1 is printed as an informational line only.
 *
 * Run: npx tsx spikes/verify-warmup-turn.ts
 * Exit 0 = PASS, 1 = FAIL / error, 2 = precondition failed before any prompt.
 * Output is content-free: tool names, counts, stop reasons, token totals.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createMcpBridge, type BridgeScope } from '../src/mcp-bridge.ts';
import { VibeAcpProcess } from '../src/acp-client.ts';

const GLOBAL_TIMEOUT_MS = 120_000;

interface Probe {
  readonly label: 'A';
  readonly own: string;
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

const TURN_1_PROMPT = 'Reply with the single word: ok';

function turn2Prompt(probe: Probe): string {
  return (
    'Call the ' +
    probe.own +
    ' tool with text "' +
    probe.label.toLowerCase() +
    '-ok". Then answer in one short sentence.'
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

  const bridge = await createMcpBridge({
    serverName: 'pi',
    logger: (line: string) => {
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        let out = '[bridge] ev=' + (typeof rec.ev === 'string' ? rec.ev : '?');
        if (typeof rec.name === 'string') out += ' name=' + rec.name;
        if (typeof rec.count === 'number') out += ' count=' + rec.count;
        console.log(out);
      } catch {
        // diagnostics only; never fail the spike
      }
    },
  });
  const scopeA = await bridge.openScope();
  const probeA: Probe = { label: 'A', own: 'echo_a', scope: scopeA, received: [] };
  attach(probeA);

  const cwd = mkdtempSync(tmpdir() + '/spike-warmup-turn-');
  let proc: VibeAcpProcess | undefined;
  const sessions: { close(): Promise<unknown> }[] = [];
  try {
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
      logFileBase: 'spike-warmup-turn',
    });

    const session = await proc.newSession({
      cwd,
      mcpServer: { name: 'pi_1', url: scopeA.url, token: scopeA.token },
    });
    sessions.push(session);
    console.log('[setup] sessions=1');

    // Exactly 2 prompts, sequential on the same session, no retries.
    const runTurn = async (
      turn: number,
      text: string
    ): Promise<{ stopReason: string; tokens: number }> => {
      const prompt = session.prompt(text);
      let toolCalls = 0;
      for await (const ev of prompt) {
        if (ev.type === 'tool_call') {
          toolCalls += 1;
          console.log('[tool_call turn ' + turn + '] name=' + ev.toolCall.name);
        }
      }
      const result = await prompt.result();
      console.log(
        '[turn ' +
          turn +
          '] stopReason=' +
          result.stopReason +
          ' tokens=' +
          result.usage.totalTokens +
          ' toolCalls=' +
          toolCalls
      );
      console.log('[after turn ' + turn + '] received=' + JSON.stringify(probeA.received));
      return { stopReason: String(result.stopReason), tokens: result.usage.totalTokens };
    };

    const res1 = await runTurn(1, TURN_1_PROMPT);
    const echoReceivedInTurn1 = probeA.received.includes('echo_a');
    const res2 = await runTurn(2, turn2Prompt(probeA));

    const failures: string[] = [];
    const echoCalls = probeA.received.filter((n) => n === 'echo_a').length;
    if (echoCalls !== 1) failures.push('echo_a calls=' + echoCalls + ' (want 1)');
    if (res1.stopReason !== 'end_turn') failures.push('turn 1: stopReason=' + res1.stopReason + ' (want end_turn)');
    if (res2.stopReason !== 'end_turn') failures.push('turn 2: stopReason=' + res2.stopReason + ' (want end_turn)');

    console.log('[info] echo_a received in turn 1: ' + echoReceivedInTurn1);
    console.log('[summary] total tokens=' + (res1.tokens + res2.tokens));
    console.log('[summary] unauthorizedRequests=' + bridge.stats.unauthorizedRequests);
    if (failures.length === 0) {
      console.log('VERDICT: PASS - echo_a was called exactly once and both turns ended with end_turn');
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
    if (proc) await proc.terminate('spike done');
    await bridge.close();
  }
}

main().catch((error: unknown) => {
  console.error('SPIKE ERROR:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
