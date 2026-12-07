/**
 * Spike (throwaway, not shipped, AGENTS.md §4/§17): verify turns on the REAL
 * vibe-acp 3.2.x. Budget: EXACTLY 3 prompts on ONE cheap model, no retries.
 *   Process 1 (default thinking): turn 1 plain, turn 2 asks for one MCP tool call.
 *   Process 2 (first reported thinking level): turn 3 plain.
 * Logs per step: usage fields (ADR-0026), contextUsed, thinking-delta presence.
 * Output is content-free: names, counts, token numbers, stop reasons.
 * Run only with owner approval. Run: npx tsx spikes/verify-vibe-3-2-turns.ts
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createMcpBridge } from '../src/mcp-bridge.ts';
import { VibeAcpProcess } from '../src/acp-client.ts';
import { loadConfig } from '../src/config.ts';
import { discoverModels } from '../src/models.ts';

const ALIAS = process.env.SPIKE_ALIAS ?? 'devstral-small';
const timer = setTimeout(() => {
  console.error('GLOBAL TIMEOUT');
  process.exit(1);
}, 240_000);
timer.unref();

async function main(): Promise<void> {
  const logDir = '/tmp/mistral-bridge-spike';
  mkdirSync(logDir, { recursive: true });
  const cwd = mkdtempSync(tmpdir() + '/spike-3-2-');
  const config = loadConfig(cwd);

  // free: session/new only
  const models = await discoverModels({ config, cwd, logDir });
  const model = models.find((m) => m.alias === ALIAS);
  if (!model) throw new Error('alias not discovered: ' + ALIAS);
  const levels = model.thinkingLevels ?? [];
  console.log('[discovery] alias=' + ALIAS + ' levels=' + JSON.stringify(levels));
  const level = levels[0];

  const bridge = await createMcpBridge({ serverName: 'pi', logger: () => undefined });
  const scope = await bridge.openScope();
  const received: string[] = [];
  scope.setTools([
    {
      name: 'echo_a',
      description: 'Echoes the given text back to the caller.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
  ]);
  scope.onBatch((calls) => {
    for (const c of calls) received.push(c.piToolName);
    scope.deliverResults(
      calls.map((c) => ({ callId: c.callId, content: [{ type: 'text' as const, text: 'echo: ok' }] }))
    );
  });

  const procs: VibeAcpProcess[] = [];
  const sessions: { close(): Promise<unknown> }[] = [];
  let turn = 0;
  const runTurn = async (
    session: Awaited<ReturnType<VibeAcpProcess['newSession']>>,
    text: string
  ): Promise<string> => {
    turn += 1;
    const prompt = session.prompt(text);
    let toolCalls = 0;
    let thinkingDeltas = 0;
    let textDeltas = 0;
    let step = 0;
    for await (const ev of prompt) {
      if (ev.type === 'tool_call') toolCalls += 1;
      else if (ev.type === 'thinking_delta') thinkingDeltas += 1;
      else if (ev.type === 'text_delta') textDeltas += 1;
      else if (ev.type === 'usage') {
        step += 1;
        const u = ev.usage;
        console.log(
          `[turn ${turn} step ${step}] input=${u.input} cacheRead=${u.cacheRead} output=${u.output} totalTokens=${u.totalTokens} contextUsed=${ev.contextUsed} contextSize=${ev.contextSize}`
        );
      }
    }
    const r = await prompt.result();
    const u = r.usage;
    console.log(
      `[turn ${turn}] stopReason=${String(r.stopReason)} toolCalls=${toolCalls} thinkingDeltas=${thinkingDeltas} textDeltas=${textDeltas} usage={input:${u.input},cacheRead:${u.cacheRead},output:${u.output},totalTokens:${u.totalTokens}}`
    );
    return String(r.stopReason);
  };

  try {
    const p1 = await VibeAcpProcess.start({
      vibeAcpPath: 'vibe-acp',
      cwd,
      modelAlias: ALIAS,
      mcpServer: { name: 'pi', url: scope.url, token: scope.token },
      abortWatchdogMs: 10000,
      debug: false,
      logDir,
      logFileBase: 'spike-3-2-p1',
    });
    procs.push(p1);
    const s1 = await p1.newSession({
      cwd,
      mcpServer: { name: 'pi_1', url: scope.url, token: scope.token },
    });
    sessions.push(s1);
    const stops: string[] = [];
    stops.push(await runTurn(s1, 'Reply with the single word: ok'));
    stops.push(await runTurn(s1, 'Call the echo_a tool with text "a-ok". Then answer in one short sentence.'));

    if (level) {
      const p2 = await VibeAcpProcess.start({
        vibeAcpPath: 'vibe-acp',
        cwd,
        modelAlias: ALIAS,
        thinking: { apiId: model.apiId, level },
        mcpServer: { name: 'pi', url: scope.url, token: scope.token },
        abortWatchdogMs: 10000,
        debug: false,
        logDir,
        logFileBase: 'spike-3-2-p2',
      });
      procs.push(p2);
      const s2 = await p2.newSession({
        cwd,
        mcpServer: { name: 'pi_2', url: scope.url, token: scope.token },
      });
      sessions.push(s2);
      console.log('[thinking] level=' + level);
      stops.push(await runTurn(s2, 'Reply with the single word: ok'));
    } else {
      console.log('[thinking] model reports no levels - turn 3 skipped');
    }
    console.log('[summary] stops=' + JSON.stringify(stops) + ' echo_a calls=' + received.filter((n) => n === 'echo_a').length);
    const ok = stops.every((s) => s === 'end_turn') && received.filter((n) => n === 'echo_a').length === 1;
    console.log(ok ? 'VERDICT: PASS' : 'VERDICT: FAIL');
    process.exitCode = ok ? 0 : 1;
  } finally {
    for (const s of sessions) await s.close().catch(() => undefined);
    await scope.close();
    for (const p of procs) await p.terminate('spike done');
    await bridge.close();
  }
}

main().catch((e: unknown) => {
  console.error('SPIKE ERROR:', e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
