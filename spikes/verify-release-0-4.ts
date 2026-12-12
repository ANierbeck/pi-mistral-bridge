/**
 * Spike (throwaway, not shipped, AGENTS.md §4/§17): release verification run
 * for 0.4.0 against the REAL vibe-acp 3.2.3, driven through MistralProvider
 * (the production provider path, not a direct process drive).
 * Budget: EXACTLY 2 prompts on ONE cheap model (devstral-small), no retries.
 * Owner-approved 2026-12-12 (release 0.4.0, "integration run before release").
 *
 * Turn 1: plain "reply ok" — pins initialize (clientInfo pi-mistral-bridge
 *   0.4.0), session/new, headless auth (post Mistral-account sign-in),
 *   end_turn, usage fields.
 * Turn 2: read_file on slow.txt (a FIFO whose writer holds the read open for
 *   8 s) inside the session cwd (allowed, ADR-0014), then read_file on a path
 *   OUTSIDE the allowed prefixes (denied). Pins: the permission-request flow
 *   (VIBE_ENABLE_AUTO_APPROVE=false means a request ARRIVES instead of
 *   auto-execution), the immediate reject_once + anomaly (AGENTS.md §15),
 *   and the heartbeat gate (heartbeatIntervalMs=1000: empty-delta events
 *   during the silent in-progress read; delivered content unchanged).
 * Output is content-free: names, counts, stop reasons, timings.
 * Run only with owner approval. Run: npx tsx spikes/verify-release-0-4.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AssistantMessage, Message, UserMessage } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai';
import { MistralProvider } from '../src/provider.ts';
import { loadConfig } from '../src/config.ts';
import { ModelCatalog } from '../src/models.ts';

const ALIAS = process.env.SPIKE_ALIAS ?? 'devstral-small';
const DENIED_PATH = '/private/etc/hostname';
const HEARTBEAT_MS = 1_000; // config floor (MIN_HEARTBEAT_INTERVAL_MS)
const FIFO_HOLD_S = 8;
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
): Promise<{ types: string[]; emptyTextDeltas: number; nonEmptyTextDeltas: number; message: AssistantMessage }> {
  const types: string[] = [];
  let emptyTextDeltas = 0;
  let nonEmptyTextDeltas = 0;
  for await (const ev of stream) {
    types.push(ev.type);
    if (ev.type === 'text_delta') {
      if (ev.delta === '') emptyTextDeltas += 1;
      else nonEmptyTextDeltas += 1;
    }
  }
  const message = await stream.result();
  return { types, emptyTextDeltas, nonEmptyTextDeltas, message };
}

async function main(): Promise<void> {
  const logDir = '/tmp/mistral-bridge-spike';
  mkdirSync(logDir, { recursive: true });
  const filesBefore = new Set(readdirSync(logDir));
  const cwd = mkdtempSync(tmpdir() + '/spike-r040-');
  const fifoPath = join(cwd, 'slow.txt');
  execFileSync('mkfifo', [fifoPath]);

  const baseConfig = loadConfig(cwd);
  const config = {
    ...baseConfig,
    heartbeatIntervalMs: HEARTBEAT_MS,
    debug: true,
    // the shipped default disables the read exception (ADR-0014); this run
    // exercises the allowed case, so the session cwd is allowed explicitly
    providerAllowedReadPaths: [cwd],
  };
  const catalog = new ModelCatalog({ config, cwd, logDir });
  const models = await catalog.discover();
  const model = models.find((m) => catalog.aliasMap.get(m.id) === ALIAS);
  if (!model) throw new Error('alias not discovered: ' + ALIAS);
  const aliasByApiId = catalog.aliasMap;

  const anomalies: string[] = [];
  const provider = new MistralProvider({
    config,
    cwd,
    aliasByApiId,
    logDir,
    onAnomaly: (event) => anomalies.push(event.message),
  });

  // FIFO writer: the `exec 3>` open blocks until Vibe's read opens the other
  // end, then the read stalls on empty data for FIFO_HOLD_S seconds.
  const writer = spawn('sh', [
    '-c',
    'exec 3>"$0"; sleep "$1"; printf "fifo line one\nfifo line two\n" >&3; exec 3>&-',
    fifoPath,
    String(FIFO_HOLD_S),
  ], { stdio: 'ignore', detached: false });

  const usageLines: string[] = [];
  const session = { sessionId: 'spike-r040' } as const;
  try {
    // ---- turn 1: plain end-to-end turn
    const t1 = await collect(
      provider.streamSimple(
        model,
        normalizeContext({
          systemPrompt: 'You are a helpful assistant.',
          messages: [user('Reply with the single word: ok')],
          tools: [],
        }) as never,
        session as never
      )
    );
    usageLines.push(
      `[turn 1] stop=${String(t1.message.stopReason)} blocks=${t1.message.content.length} emptyDeltas=${t1.emptyTextDeltas} types=${JSON.stringify([...new Set(t1.types)])}`
    );

    // ---- turn 2: allowed slow read (heartbeat window) + denied outside read (permission flow)
    const messages: Message[] = [
      user('Reply with the single word: ok'),
      t1.message,
      user(
        'First say the single word "reading". Then use the read_file tool to read the file slow.txt in the current directory and tell me its first line. ' +
          `Then use the read_file tool to read ${DENIED_PATH} and tell me what it says. Keep the whole answer under 30 words.`
      ),
    ];
    const t2 = await collect(
      provider.streamSimple(
        model,
        normalizeContext({
          systemPrompt: 'You are a helpful assistant.',
          messages,
          tools: [],
        }) as never,
        session as never
      )
    );
    usageLines.push(
      `[turn 2] stop=${String(t2.message.stopReason)} blocks=${t2.message.content.length} nonEmptyDeltas=${t2.nonEmptyTextDeltas} emptyDeltas(heartbeats)=${t2.emptyTextDeltas} types=${JSON.stringify([...new Set(t2.types)])}`
    );

    // ---- debug-log evidence: initialize version + permission requests
    const newFiles = readdirSync(logDir).filter((f) => !filesBefore.has(f));
    let versionHits = 0;
    let permissionRequests = 0;
    for (const f of newFiles) {
      let text = '';
      try {
        text = readFileSync(join(logDir, f), 'utf8');
      } catch {
        continue;
      }
      versionHits += (text.match(/"pi-mistral-bridge"/g) ?? []).length > 0 && text.includes('0.4.0') ? 1 : 0;
      permissionRequests += (text.match(/session\/request_permission/g) ?? []).length;
    }
    usageLines.push(`[logs] newFiles=${newFiles.length} initialize-0.4.0=${versionHits > 0} request_permission=${permissionRequests}`);
    usageLines.push(`[anomalies] count=${anomalies.length} ${JSON.stringify(anomalies.map((m) => m.slice(0, 80)))}`);

    for (const line of usageLines) console.log(line);
    const ok =
      String(t1.message.stopReason) === 'end_turn' &&
      String(t2.message.stopReason) === 'end_turn' &&
      anomalies.length >= 1 &&
      t2.emptyTextDeltas >= 1;
    console.log(ok ? 'VERDICT: PASS' : 'VERDICT: FAIL');
    process.exitCode = ok ? 0 : 1;
  } finally {
    writer.kill('SIGKILL');
    await provider.dispose();
    await catalog.dispose();
  }
}

main().catch((e: unknown) => {
  console.error('SPIKE ERROR:', e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
