/**
 * Spike (throwaway, not shipped, AGENTS.md §4/§17): live heartbeat pin for
 * the 0.4.0 release run against the REAL vibe-acp 3.2.3, driven through
 * MistralProvider. Budget: EXACTLY 1 prompt on ONE cheap model
 * (devstral-small), no retries. Owner-approved 2026-12-12 (release 0.4.0,
 * "integration run before release", 5-prompt ceiling).
 *
 * Reproduces the ORIGINAL stall scenario the heartbeat was built for
 * (docs/research/2026-12-12-stream-stall-aborts.md): the model speaks one
 * word, then runs the `self.wait` builtin for ~5 s (a silent in-progress
 * phase with the Pi stream and a text block open).
 *  - If the builtin EXECUTES: heartbeats (empty text deltas) MUST fire at
 *    heartbeatIntervalMs=1000 — the live pin.
 *  - If the request is REJECTED (ADR-0006 anomaly): the stall scenario is
 *    unreachable in provider mode on 3.2.3 — a decisive negative result,
 *    reported as such (no overclaiming).
 * Output is content-free: counts, stop reasons, timings.
 * Run only with owner approval (and only with MISTRAL_BRIDGE_IT=1, AGENTS.md §4).
 * Run: MISTRAL_BRIDGE_IT=1 npx tsx spikes/verify-release-0-4-heartbeat.ts
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai';
import { MistralProvider } from '../src/provider.ts';
import { loadConfig } from '../src/config.ts';
import { ModelCatalog } from '../src/models.ts';

const ALIAS = process.env.SPIKE_ALIAS ?? 'devstral-small';
const HEARTBEAT_MS = 1_000;
const timer = setTimeout(() => {
  console.error('GLOBAL TIMEOUT');
  process.exit(1);
}, 240_000);
timer.unref();

function user(content: UserMessage['content']): UserMessage {
  return { role: 'user', content, timestamp: Math.floor(Date.now() / 1000) };
}

async function collect(
  stream: ReturnType<MistralProvider['streamSimple']>
): Promise<{ types: string[]; emptyTextDeltas: number; nonEmptyTextDeltas: number; toolActivity: number; message: AssistantMessage }> {
  const types: string[] = [];
  let emptyTextDeltas = 0;
  let nonEmptyTextDeltas = 0;
  let toolActivity = 0;
  for await (const ev of stream) {
    types.push(ev.type);
    if (ev.type === 'text_delta') {
      if (ev.delta === '') emptyTextDeltas += 1;
      else nonEmptyTextDeltas += 1;
    } else if (ev.type === 'tool_activity' || ev.type === 'toolCallStart' || ev.type === 'toolcall_start') {
      toolActivity += 1;
    }
  }
  const message = await stream.result();
  return { types, emptyTextDeltas, nonEmptyTextDeltas, toolActivity, message };
}

async function main(): Promise<void> {
  if (process.env.MISTRAL_BRIDGE_IT !== '1') {
    throw new Error('refusing to run: paid integration spikes need MISTRAL_BRIDGE_IT=1 (AGENTS.md §4)');
  }
  // per-run isolated log dir: no shared /tmp path, no evidence mixing
  const logDir = mkdtempSync(tmpdir() + '/spike-hb-logs-');
  const cwd = mkdtempSync(tmpdir() + '/spike-hb-');
  const baseConfig = loadConfig(cwd);
  const config = { ...baseConfig, heartbeatIntervalMs: HEARTBEAT_MS, debug: true };

  const catalog = new ModelCatalog({ config, cwd, logDir });
  const models = await catalog.discover();
  const model = models.find((m) => catalog.aliasMap.get(m.id) === ALIAS);
  if (!model) throw new Error('alias not discovered: ' + ALIAS);

  const anomalies: string[] = [];
  const provider = new MistralProvider({
    config,
    cwd,
    aliasByApiId: catalog.aliasMap,
    logDir,
    onAnomaly: (event) => anomalies.push(event.message),
  });

  try {
    const t0 = Date.now();
    const turn = await collect(
      provider.streamSimple(
        model,
        normalizeContext({
          systemPrompt: 'You are a helpful assistant.',
          messages: [
            user(
              'First say the single word "reading". Then use the self.wait builtin tool to wait for 5 seconds. After the wait completes, say the single word "done".'
            ),
          ],
          tools: [],
        }) as never,
        { sessionId: 'spike-hb' } as never
      )
    );
    const elapsedS = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(
      `[turn] stop=${String(turn.message.stopReason)} elapsed=${elapsedS}s nonEmptyDeltas=${turn.nonEmptyTextDeltas} emptyDeltas(heartbeats)=${turn.emptyTextDeltas} toolActivity=${turn.toolActivity} anomalies=${anomalies.length} types=${JSON.stringify([...new Set(turn.types)])}`
    );
    for (const a of anomalies) console.log('[anomaly] ' + a.slice(0, 100));
    // a missing heartbeat is INCONCLUSIVE: an anomaly alone does not identify
    // the attempted tool (an unrelated rejection must not read as scenario
    // evidence) — the anomalies are printed for the reader to judge
    console.log(
      turn.emptyTextDeltas >= 1
        ? 'VERDICT: HEARTBEAT-LIVE-PASS'
        : 'VERDICT: INCONCLUSIVE'
    );
  } finally {
    await provider.dispose();
    await catalog.dispose();
  }
  await sleep(50);
}

main().catch((e: unknown) => {
  console.error('SPIKE ERROR:', e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
