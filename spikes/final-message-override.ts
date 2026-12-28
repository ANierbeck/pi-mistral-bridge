// Spike (throw-away): which Pi consumers see a final AssistantMessage whose
// content differs from what was streamed in deltas?
// Findings: docs/research/2026-12-28-final-message-override.md
//
// Run from the repo root: npx tsx spikes/final-message-override.ts
//
// No network, no vibe-acp: the provider is an in-process fake. HOME and
// PI_CODING_AGENT_DIR point into a fresh temporary directory before Pi is
// imported, so nothing under the real ~/.pi is read or written.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';

const root = mkdtempSync(join(tmpdir(), 'final-message-spike-'));
const agentDir = join(root, 'agent');
const cwd = join(root, 'project');
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = '1';
let networkCalls = 0;
globalThis.fetch = () => {
  networkCalls += 1;
  return Promise.reject(new Error('network is disabled in this spike'));
};

const {
  AssistantMessageComponent,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} = await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
const { digestMessages, renderTranscript } = await import('../src/transcript.ts');
const { recordDeadBlocks } = await import('../src/request-diagnostics.ts');

if (homedir() !== root || getAgentDir() !== agentDir) throw new Error('isolation failed');

const STREAMED = ['STREAMED-A', 'STREAMED-B'] as const;
const NOTICE = 'NOTICE';

type Change = 'new-object' | 'in-place' | 'in-place-blank' | 'remove';
type Terminal = 'done' | 'error';
type Timing = 'before-terminal' | 'mid-stream' | 'mid-stream-burst';
interface Variant {
  name: string;
  terminal: Terminal;
  change: Change;
  timing: Timing;
}

/** Text blocks of an assistant message as one readable string. */
function texts(message: { content?: unknown } | undefined): string {
  const content = message?.content;
  if (!Array.isArray(content)) return String(content);
  return JSON.stringify(
    content.map((block: { type: string; text?: string }) =>
      block.type === 'text' ? block.text : `<${block.type}>`
    )
  );
}

function assistants(messages: readonly { role: string }[]): string[] {
  return messages.filter((m) => m.role === 'assistant').map((m) => texts(m as AssistantMessage));
}

/** Which of the marker strings occur in a serialized value. */
function markers(value: unknown): string {
  const serialized = JSON.stringify(value);
  const found = [...STREAMED, NOTICE].filter((marker) => serialized.includes(marker));
  return found.join('+') || 'none';
}

async function runVariant(variant: Variant): Promise<void> {
  const requests: Message[][] = [];
  const updates: { delta: string; extensionSaw: string }[] = [];
  const extensionEnds: string[] = [];
  const publicEnds: AssistantMessage[] = [];
  const publicUpdateSnapshots: AssistantMessage[] = [];
  let compacting = false;
  let compactionRequest = '';
  let digestAtStreamEnd = '';
  let turn = 0;

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 1 },
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        pi.on('message_update', (event) => {
          const inner = event.assistantMessageEvent;
          if (inner.type === 'text_delta') {
            updates.push({
              delta: inner.delta,
              extensionSaw: texts(event.message as AssistantMessage),
            });
          }
        });
        pi.on('message_end', (event) => {
          if (event.message.role === 'assistant') extensionEnds.push(texts(event.message));
        });
        pi.registerProvider('spike', {
          baseUrl: 'spike://in-process',
          apiKey: 'not-used',
          api: 'spike-api',
          models: [
            {
              id: 'spike-model',
              name: 'Spike model',
              reasoning: false,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4_096,
            },
          ],
          streamSimple: (model, context) => {
            const stream = createAssistantMessageEventStream();
            const message: AssistantMessage = {
              role: 'assistant',
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 10,
                output: 10,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 20,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'stop',
              timestamp: Date.now(),
            };
            if (compacting) {
              compactionRequest += JSON.stringify(context.messages);
              message.content.push({ type: 'text', text: 'summary' });
              queueMicrotask(() => {
                stream.push({ type: 'done', reason: 'stop', message });
                stream.end();
              });
              return stream;
            }
            requests.push(structuredClone(context.messages) as Message[]);
            turn += 1;
            const thisTurn = turn;
            const pace = async (): Promise<void> => {
              if (variant.timing !== 'mid-stream-burst') await sleep(5);
            };
            const replaceFirstBlock = (): void => {
              const first = message.content[0];
              if (first?.type === 'text') first.text = NOTICE;
            };
            void (async () => {
              stream.push({ type: 'start', partial: message });
              const blocks = thisTurn === 1 ? STREAMED : (['second answer'] as const);
              for (const [index, text] of blocks.entries()) {
                await pace();
                message.content.push({ type: 'text', text: '' });
                stream.push({ type: 'text_start', contentIndex: index, partial: message });
                const block = message.content[index];
                if (block?.type === 'text') block.text += text;
                stream.push({
                  type: 'text_delta',
                  contentIndex: index,
                  delta: text,
                  partial: message,
                });
                stream.push({
                  type: 'text_end',
                  contentIndex: index,
                  content: text,
                  partial: message,
                });
                if (thisTurn === 1 && index === 0 && variant.timing !== 'before-terminal') {
                  await pace();
                  replaceFirstBlock();
                }
              }
              await pace();
              let final = message;
              if (thisTurn === 1) {
                const notices = STREAMED.map(() => ({ type: 'text' as const, text: NOTICE }));
                if (variant.timing !== 'before-terminal') {
                  // already changed during the stream
                } else if (variant.change === 'new-object') {
                  final = { ...message, content: notices };
                } else if (variant.change === 'in-place-blank') {
                  // same block count: the notice once, the other text blocks empty
                  message.content.forEach((block, index) => {
                    if (block.type === 'text') block.text = index === 0 ? NOTICE : '';
                  });
                } else if (variant.change === 'in-place') {
                  for (const block of message.content) {
                    if (block.type === 'text') block.text = NOTICE;
                  }
                } else {
                  message.content.splice(0, message.content.length, {
                    type: 'text',
                    text: NOTICE,
                  });
                }
              }
              if (variant.terminal === 'error' && thisTurn === 1) {
                final.stopReason = 'error';
                final.errorMessage = 'spike failure';
                stream.push({ type: 'error', reason: 'error', error: final });
              } else {
                stream.push({ type: 'done', reason: 'stop', message: final });
              }
              stream.end();
              // what the bridge's recordSentPrefix does, at the same moment
              if (thisTurn === 1) {
                digestAtStreamEnd = digestMessages([...(context.messages as Message[]), final]);
              }
            })();
            return stream;
          },
        });
      },
    ],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const sessionDir = join(root, 'sessions', variant.name);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.create(cwd, sessionDir),
    noTools: 'all',
  });
  try {
    const model = modelRuntime.getModel('spike', 'spike-model');
    if (!model) throw new Error('spike model not registered');
    await session.setModel(model);
    session.subscribe((event) => {
      if (event.type === 'message_update' && event.message.role === 'assistant') {
        publicUpdateSnapshots.push(structuredClone(event.message));
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        publicEnds.push(structuredClone(event.message));
      }
    });

    await session.prompt('first question');
    const agentState = assistants(session.messages)[0];
    await session.prompt('second question');

    const sessionFile = session.sessionFile;
    if (!sessionFile) throw new Error('no session file');
    const fileText = readFileSync(sessionFile, 'utf8');
    const persisted = fileText
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; message?: AssistantMessage })
      .filter((entry) => entry.type === 'message' && entry.message?.role === 'assistant')
      .map((entry) => texts(entry.message));

    compacting = true;
    await session.compact();
    compacting = false;

    const request2 = requests[1] ?? [];
    const firstAssistantAt = request2.findIndex((m) => m.role === 'assistant');
    const digestOfNextPrefix = digestMessages(request2.slice(0, firstAssistantAt + 1));

    console.log(`\n=== ${variant.name} ===`);
    console.log(
      `streamed deltas (turn 1):        ${JSON.stringify(updates.slice(0, 2).map((u) => u.delta))}`
    );
    console.log(
      `extension message_update saw:    ${updates
        .slice(0, 2)
        .map((u) => u.extensionSaw)
        .join(' then ')}`
    );
    console.log(`1 agent state after turn 1:      ${agentState}`);
    console.log(`1 next request, assistant msg:   ${assistants(request2)[0] ?? 'absent'}`);
    console.log(`2 session file, assistant msg:   ${persisted[0]}`);
    console.log(`2 session file, all markers:     ${markers(fileText)}`);
    console.log(`3 compaction request markers:    ${markers(compactionRequest)}`);
    console.log(`5 extension message_end:         ${extensionEnds[0]}`);
    console.log(`  public subscribe message_end:  ${texts(publicEnds[0])}`);
    console.log(
      `6 digest at stream end == next request prefix: ${digestAtStreamEnd === digestOfNextPrefix}`
    );

    // 4: the TUI component alone, fed what the public subscribers received
    const streaming = publicUpdateSnapshots[publicUpdateSnapshots.length - 1];
    const finished = publicEnds[0];
    if (finished) {
      const component = new AssistantMessageComponent();
      let before = 'n/a';
      if (streaming && updates.length > 0) {
        const firstUpdate = publicUpdateSnapshots.find((m) => markers(m) !== 'none');
        if (firstUpdate) {
          component.updateContent(firstUpdate, true);
          before = markers(component.render(100));
        }
      }
      component.updateContent(finished, false);
      console.log(
        `4 TUI component: while streaming ${before}, after message_end ${markers(component.render(100))}`
      );
    }

    // 6: what a rebuild transcript does with a notice in a block recorded as dead
    if (variant.name === 'done / in-place') {
      const stored = structuredClone(session.sessionManager.getEntries())
        .flatMap((e) => (e.type === 'message' && e.message.role === 'assistant' ? [e.message] : []))
        .at(0);
      if (stored) {
        console.log(
          `6 renderTranscript, no dead record:      ${markers(renderTranscript([stored]))}`
        );
        recordDeadBlocks(stored, [0, 1]);
        console.log(
          `6 renderTranscript, blocks 0,1 recorded: ${markers(renderTranscript([stored]))}`
        );
      }
    }
  } finally {
    session.dispose();
  }
}

initTheme('dark');
const variants: Variant[] = [];
for (const terminal of ['done', 'error'] as const) {
  for (const change of ['new-object', 'in-place', 'in-place-blank', 'remove'] as const) {
    variants.push({
      name: `${terminal} / ${change}`,
      terminal,
      change,
      timing: 'before-terminal',
    });
  }
}
variants.push(
  {
    name: 'mid-stream mutation, paced',
    terminal: 'done',
    change: 'in-place',
    timing: 'mid-stream',
  },
  {
    name: 'mid-stream mutation, burst',
    terminal: 'done',
    change: 'in-place',
    timing: 'mid-stream-burst',
  }
);

try {
  for (const variant of variants) await runVariant(variant);
  console.log(`\nnetwork calls attempted: ${networkCalls}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
