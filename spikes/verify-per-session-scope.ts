/**
 * Spike (throwaway, not shipped, AGENTS.md §4/§17): verify ADR-0018 against
 * the REAL vibe-acp (owner-approved paid run, budget: one prompt on Vibe's
 * default model).
 *
 * Question (ADR-0018 open decision 1): with the spawn-time VIBE_MCP_SERVERS
 * env entry removed, does real Vibe honour the per-session session/new
 * mcpServers entry - i.e. does the model SEE and CALL the bridge's tool?
 *
 * Run: npx tsx spikes/verify-per-session-scope.ts
 * Exit 0 = tool seen + called + executed through the per-session scope.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createMcpBridge } from '../src/mcp-bridge';
import { VibeAcpProcess } from '../src/acp-client';

async function main(): Promise<void> {
  const logDir = '/tmp/mistral-bridge-spike';
  mkdirSync(logDir, { recursive: true });

  const bridge = await createMcpBridge({ serverName: 'pi' });
  const scope = bridge.openScope();
  scope.setTools([
    {
      name: 'pi__echo',
      description: 'Echoes the given text back to the caller.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Text to echo.' } },
        required: ['text'],
      },
    },
  ]);
  let batchCount = 0;
  scope.onBatch((calls) => {
    batchCount += calls.length;
    for (const call of calls) {
      console.log('[batch] ' + call.piToolName + ' args=' + JSON.stringify(call.args));
    }
    scope.deliverResults(
      calls.map((call) => ({
        callId: call.callId,
        content: [{ type: 'text', text: 'echo: ' + JSON.stringify(call.args) }],
      }))
    );
  });

  const cwd = mkdtempSync(tmpdir() + '/spike-scope-');
  // modelAlias omitted: Vibe runs on its own default model (ADR-0005);
  // mcpServer present: VIBE_ENABLED_TOOLS name gate, server via session/new only
  const proc = await VibeAcpProcess.start({
    vibeAcpPath: 'vibe-acp',
    cwd,
    mcpServer: { name: 'pi', url: scope.url, token: scope.token },
    abortWatchdogMs: 10000,
    debug: false,
    logDir,
    logFileBase: 'spike-per-session-scope',
  });

  let toolCallEvents = 0;
  try {
    const session = await proc.newSession({
      cwd,
      mcpServer: { name: 'pi', url: scope.url, token: scope.token },
    });
    const prompt = session.prompt(
      'Call the pi__echo tool with text "scope-check-ok". Then reply with exactly the text the tool returned.'
    );
    for await (const ev of prompt) {
      if (ev.type === 'tool_call') {
        toolCallEvents += 1;
        console.log('[tool_call] name=' + ev.toolCall.name + ' title=' + ev.toolCall.title);
      } else if (ev.type === 'usage') {
        console.log('[usage] tokens=' + ev.usage.totalTokens);
      }
    }
    const result = await prompt.result();
    console.log('[result] stopReason=' + result.stopReason + ' tokens=' + result.usage.totalTokens);

    if (toolCallEvents > 0 && batchCount > 0) {
      console.log('VERDICT: OK - per-session session/new mcpServers scope works');
      process.exitCode = 0;
    } else {
      console.log('VERDICT: FAIL - toolCallEvents=' + toolCallEvents + ' batchCount=' + batchCount + ' (zero-tool turn: Vibe did not use the per-session scope)');
      process.exitCode = 1;
    }
    await session.close();
  } finally {
    await proc.terminate("spike done");
    await bridge.close();
  }
}

main().catch((error) => {
  console.error('SPIKE ERROR:', error);
  process.exitCode = 1;
});

