/**
 * Spike (throwaway, not shipped, AGENTS.md §4/§17): does the `[bridge record]`
 * rebuild format (ADR-0040, src/transcript.ts) reduce imitated tool calls
 * compared with the former `--- past tool call` format (1eb55d1)?
 * Plan: docs/plans/2026-12-27-transcript-record-format.md, task 5.
 *
 * Up to 20 prompts, alternating old/new, one fresh ACP session each, the same
 * synthetic history, no warm-up, corrective prompt or retry. Each prompt is
 * cancelled at the first tool call; no tool is ever executed.
 *
 * Modes:
 *   npx tsx spikes/transcript-format-comparison.ts
 *       dry run: renders both prompts, prints sizes and record counts, spawns nothing.
 *   MB_FAKE=mixed|errors|hang MB_LEDGER=<tmp file> npx tsx spikes/transcript-format-comparison.ts
 *       the whole flow against test/helpers/fake-acp-agent.ts (no real vibe-acp).
 *   MISTRAL_BRIDGE_IT=1 npx tsx spikes/transcript-format-comparison.ts
 *       REAL PROMPTS (owner-approved runs only, AGENTS.md §4).
 *
 * Env: MB_LEDGER (prompt ledger file), MB_THINKING (Pi thinking level, default
 * `high`, clamped like Pi does), MB_PROMPT_TIMEOUT_MS (default 90000).
 * Output is content-free: no prompt or response text is printed or stored.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  clampThinkingLevel,
  type Api,
  type Message,
  type Model,
  type ModelThinkingLevel,
  type Tool,
} from '@earendil-works/pi-ai';
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-coding-agent';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  VibeProcessPool,
  killLiveChildren,
  type AcpSession,
  type SpawnChildFn,
} from '../src/acp-client.ts';
import { loadConfig } from '../src/config.ts';
import { createMcpBridge } from '../src/mcp-bridge.ts';
import { ModelCatalog } from '../src/models.ts';
import { renderToolGuide } from '../src/tool-guide.ts';
import * as newFormat from '../src/transcript.ts';
import {
  MODEL_CONFIG_OPTION_ID,
  sessionMcpServerName,
  type ThinkingOverride,
} from '../src/vibe-protocol.ts';

const MODEL_API_ID = 'mistral-large-4-0';
const MAX_PROMPTS = 20;
const MAX_CONSECUTIVE_ERRORS = 3;
const OLD_FORMAT_COMMIT = '1eb55d1';
const PROMPT_TIMEOUT_MS = Number(process.env.MB_PROMPT_TIMEOUT_MS ?? 90_000);
/** After an ACP bridge tool_call, how long to wait for the MCP call before cancelling anyway. */
const BATCH_WAIT_MS = 3_000;
const DEFAULT_LEDGER = join(tmpdir(), 'mistral-bridge-transcript-format-ledger');
const REPO = resolve(import.meta.dirname, '..');

type Arm = 'old' | 'new';

interface Format {
  renderTranscript: (messages: readonly Message[]) => string;
  HISTORY_PREAMBLE: string;
  PROVIDER_TOOL_GUIDANCE: string;
}

/** The 1eb55d1 renderer, materialised in the git-ignored spikes/out with its imports pointed at src/. */
async function loadOldFormat(): Promise<Format> {
  const source = execFileSync('git', ['show', `${OLD_FORMAT_COMMIT}:src/transcript.ts`], {
    cwd: REPO,
    encoding: 'utf8',
  }).replace(/from '\.\//g, "from '../../src/");
  const outDir = join(REPO, 'spikes', 'out');
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `transcript-${OLD_FORMAT_COMMIT}.ts`);
  writeFileSync(file, source);
  return (await import(pathToFileURL(file).href)) as Format;
}

// ------------------------------------------------------------ synthetic input

const SYSTEM_PROMPT =
  'You are a coding assistant working in a small TypeScript project called inventory-demo ' +
  'under /workspace/inventory-demo. Use the available tools to inspect and change files. ' +
  'Keep answers short.';

const FINAL_REQUEST =
  'I changed the rounding in the totals again. Run `npm test`, then read `src/totals.ts` and tell me which test fails and why.';

type Call = [
  name: 'bash' | 'read' | 'edit' | 'write',
  args: Record<string, unknown>,
  output: string,
];

const bash = (command: string, output: string): Call => ['bash', { command }, output];
const read = (path: string, output: string): Call => ['read', { path }, output];
const edit = (path: string, oldText: string, newText: string): Call => [
  'edit',
  { path, edits: [{ oldText, newText }] },
  `Successfully replaced 1 block(s) in ${path}.`,
];
const write = (path: string, content: string): Call => [
  'write',
  { path, content },
  `Successfully wrote ${content.length} bytes to ${path}`,
];

const lines = (...parts: string[]): string => parts.join('\n');

/** A verbose vitest log: one block per suite, then the totals. */
function testLog(suites: [file: string, cases: string[]][]): string {
  const total = suites.reduce((n, [, cases]) => n + cases.length, 0);
  return lines(
    '> inventory-demo@0.3.0 test',
    '> vitest run --reporter=verbose',
    '',
    ' RUN  v3.2.4 /workspace/inventory-demo',
    '',
    ...suites.flatMap(([file, cases]) =>
      cases.map((name, i) => ` ✓ test/${file}.test.ts > ${file} > ${name} ${(i % 3) + 1}ms`)
    ),
    '',
    ` Test Files  ${suites.length} passed (${suites.length})`,
    `      Tests  ${total} passed (${total})`,
    '   Duration  412ms (transform 61ms, setup 0ms, collect 74ms, tests 18ms)'
  );
}

/** An `ls -la` listing of files with their sizes. */
function listing(files: [name: string, size: number][]): string {
  return lines(
    `total ${files.length * 8}`,
    ...files.map(
      ([name, size]) => `-rw-r--r--  1 dev  staff  ${String(size).padStart(5)} Dec 12 10:14 ${name}`
    )
  );
}

const ITEM_CASES = [
  'creates an item with a name',
  'rejects a negative price',
  'rejects a negative count',
  'keeps the price as given',
];
const TOTAL_CASES = [
  'counts an empty list as zero',
  'counts one item',
  'adds the counts of several items',
  'values an empty stock at zero',
  'multiplies price and count',
];
const SUPPLIER_CASES = [
  'finds a supplier by id',
  'returns undefined for an unknown id',
  'groups items by supplier',
  'keeps items without a supplier apart',
];
const REORDER_CASES = [
  'lists nothing when stock is sufficient',
  'lists an item below its minimum',
  'orders up to twice the minimum',
  'ignores items without a minimum',
  'sorts the list by shortfall',
];
const CSV_CASES = [
  'writes the header row',
  'writes one row per item',
  'quotes a name that contains a comma',
  'doubles quotes inside a quoted field',
  'parses what it wrote',
  'skips blank lines when parsing',
];
const BASE_SUITES: [string, string[]][] = [
  ['items', ITEM_CASES],
  ['totals', TOTAL_CASES],
];
const ALL_SUITES: [string, string[]][] = [
  ...BASE_SUITES,
  ['suppliers', SUPPLIER_CASES],
  ['reorder', REORDER_CASES],
  ['csv', CSV_CASES],
];

const SUPPLIERS_SOURCE = lines(
  "import type { Item } from './items';",
  '',
  'export interface Supplier {',
  '  id: string;',
  '  name: string;',
  '  leadTimeDays: number;',
  '}',
  '',
  'export function findSupplier(suppliers: Supplier[], id: string): Supplier | undefined {',
  '  return suppliers.find((supplier) => supplier.id === id);',
  '}',
  '',
  'export function groupBySupplier(items: Item[]): Map<string, Item[]> {',
  '  const groups = new Map<string, Item[]>();',
  '  for (const item of items) {',
  "    const key = item.supplierId ?? 'none';",
  '    groups.set(key, [...(groups.get(key) ?? []), item]);',
  '  }',
  '  return groups;',
  '}',
  ''
);
const REORDER_SOURCE = lines(
  "import type { Item } from './items';",
  '',
  'export interface ReorderLine {',
  '  name: string;',
  '  shortfall: number;',
  '  quantity: number;',
  '}',
  '',
  'export function reorderList(items: Item[]): ReorderLine[] {',
  '  return items',
  '    .filter((item) => item.minimum !== undefined && item.count < item.minimum)',
  '    .map((item) => ({',
  '      name: item.name,',
  '      shortfall: (item.minimum ?? 0) - item.count,',
  '      quantity: (item.minimum ?? 0) * 2 - item.count,',
  '    }))',
  '    .sort((a, b) => b.shortfall - a.shortfall);',
  '}',
  ''
);
const CSV_SOURCE = lines(
  "import type { Item } from './items';",
  '',
  "const HEADER = 'name,price,count';",
  '',
  'function quote(field: string): string {',
  '  return field.includes(\',\') ? `"${field}"` : field;',
  '}',
  '',
  'export function toCsv(items: Item[]): string {',
  '  const rows = items.map((i) => [quote(i.name), i.price, i.count].join(\',\'));',
  "  return [HEADER, ...rows].join('\\n');",
  '}',
  '',
  'export function fromCsv(text: string): Item[] {',
  '  return text',
  "    .split('\\n')",
  '    .slice(1)',
  "    .filter((row) => row.trim() !== '')",
  '    .map((row) => {',
  "      const [name, price, count] = row.split(',');",
  '      return { name, price: Number(price), count: Number(count) };',
  '    });',
  '}',
  ''
);
const testSource = (module: string, cases: string[]): string =>
  lines(
    "import { describe, expect, it } from 'vitest';",
    `import * as subject from '../src/${module}';`,
    '',
    `describe('${module}', () => {`,
    ...cases.map((name) => `  it('${name}', () => expect(subject).toBeDefined());`),
    '});',
    ''
  );

/** One past exchange: the user's request, then steps of (assistant text, calls), then the answer. */
const EXCHANGES: { user: string; steps: [string, Call[]][]; answer: string }[] = [
  {
    user: 'Get familiar with the project and run the tests.',
    steps: [
      [
        'I will look around first.',
        [
          bash('ls', 'package.json\nsrc\ntest\ntsconfig.json'),
          read('package.json', '{ "name": "inventory-demo", "scripts": { "test": "vitest run" } }'),
          bash('ls src test', 'src:\nitems.ts\ntotals.ts\n\ntest:\nitems.test.ts\ntotals.test.ts'),
        ],
      ],
      [
        'Now the tests.',
        [bash('npm test', 'Test Files  2 passed (2)\n     Tests  7 passed (7)')],
      ],
    ],
    answer: 'The project has two modules, items and totals. All 7 tests pass.',
  },
  {
    user: 'Add a function that sums the stock value of all items.',
    steps: [
      [
        'Reading the two modules.',
        [
          read(
            'src/items.ts',
            'export interface Item {\n  name: string;\n  price: number;\n  count: number;\n}'
          ),
          read(
            'src/totals.ts',
            "import type { Item } from './items';\n\nexport function itemCount(items: Item[]): number {\n  return items.reduce((n, i) => n + i.count, 0);\n}"
          ),
          read('test/totals.test.ts', "describe('itemCount', () => { /* 3 cases */ });"),
        ],
      ],
      [
        'Adding the function and a test.',
        [
          edit(
            'src/totals.ts',
            'export function itemCount',
            'export function stockValue(items: Item[]): number {\n  return items.reduce((sum, i) => sum + i.price * i.count, 0);\n}\n\nexport function itemCount'
          ),
          edit(
            'test/totals.test.ts',
            "describe('itemCount'",
            "describe('stockValue', () => { /* 2 cases */ });\ndescribe('itemCount'"
          ),
          bash('npm test', 'Test Files  2 passed (2)\n     Tests  9 passed (9)'),
        ],
      ],
    ],
    answer: 'I added `stockValue` with two tests. All 9 tests pass.',
  },
  {
    user: 'Check types and lint.',
    steps: [
      [
        'Running both.',
        [
          bash(
            'npx tsc --noEmit',
            "test/totals.test.ts(1,1): error TS2304: Cannot find name 'describe'."
          ),
          read(
            'tsconfig.json',
            '{ "compilerOptions": { "strict": true }, "include": ["src", "test"] }'
          ),
          read(
            'test/items.test.ts',
            "import { describe, it, expect } from 'vitest';\n// 4 cases"
          ),
        ],
      ],
      [
        'The test file lacks the vitest import.',
        [
          edit(
            'test/totals.test.ts',
            "describe('stockValue'",
            "import { describe, it, expect } from 'vitest';\ndescribe('stockValue'"
          ),
          bash('npx tsc --noEmit', '(no output)'),
          bash('npx eslint src test', '(no output)'),
        ],
      ],
    ],
    answer: 'Types and lint are clean after adding the missing import.',
  },
  {
    user: 'Round the stock value to two decimals.',
    steps: [
      [
        'Looking at the current code.',
        [
          bash(
            'grep -rn stockValue src test',
            'src/totals.ts:3:export function stockValue\ntest/totals.test.ts:2:describe'
          ),
          read(
            'src/totals.ts',
            'export function stockValue(items: Item[]): number {\n  return items.reduce((sum, i) => sum + i.price * i.count, 0);\n}'
          ),
        ],
      ],
      [
        'Applying the rounding.',
        [
          edit(
            'src/totals.ts',
            'return items.reduce((sum, i) => sum + i.price * i.count, 0);',
            'const total = items.reduce((sum, i) => sum + i.price * i.count, 0);\n  return Math.round(total * 100) / 100;'
          ),
          bash('npm test', 'Test Files  2 passed (2)\n     Tests  9 passed (9)'),
          bash('git status --short', ' M src/totals.ts\n M test/totals.test.ts'),
          bash('git diff --stat', ' 2 files changed, 9 insertions(+), 1 deletion(-)'),
        ],
      ],
    ],
    answer: 'The value is rounded to two decimals and all 9 tests pass.',
  },
  {
    user: 'Items should know their supplier. Add a suppliers module with tests.',
    steps: [
      [
        'First the current layout and the item type.',
        [
          bash(
            'ls -la src test',
            lines(
              'src:',
              listing([
                ['items.ts', 612],
                ['totals.ts', 498],
              ]),
              '',
              'test:',
              listing([
                ['items.test.ts', 844],
                ['totals.test.ts', 1190],
              ])
            )
          ),
          read(
            'src/items.ts',
            'export interface Item {\n  name: string;\n  price: number;\n  count: number;\n}\n'
          ),
          bash(
            'git log --oneline -6',
            lines(
              '4f1c2ab round the stock value',
              '91be07d add stockValue',
              '2d8a4c1 import vitest in the totals test',
              'c07e5f9 add item counting',
              '8aa13d2 add the item type',
              '1b90c44 initial commit'
            )
          ),
        ],
      ],
      [
        'Adding the module, its test and the optional field.',
        [
          edit('src/items.ts', '  count: number;', '  count: number;\n  supplierId?: string;'),
          write('src/suppliers.ts', SUPPLIERS_SOURCE),
          write('test/suppliers.test.ts', testSource('suppliers', SUPPLIER_CASES)),
          bash('npm test', testLog([...BASE_SUITES, ['suppliers', SUPPLIER_CASES]])),
          bash('npx tsc --noEmit', '(no output)'),
        ],
      ],
    ],
    answer: 'There is now a suppliers module; items carry an optional `supplierId`. 13 tests pass.',
  },
  {
    user: 'I need a reorder list for items that run low.',
    steps: [
      [
        'Checking what an item carries today.',
        [
          read('src/items.ts', lines('export interface Item {', '  name: string;', '  price: number;', '  count: number;', '  supplierId?: string;', '}', '')),
          bash('grep -rn "minimum" src test || true', '(no output)'),
          read('src/suppliers.ts', SUPPLIERS_SOURCE),
        ],
      ],
      [
        'Adding a minimum stock level and the list.',
        [
          edit('src/items.ts', '  supplierId?: string;', '  supplierId?: string;\n  minimum?: number;'),
          write('src/reorder.ts', REORDER_SOURCE),
          write('test/reorder.test.ts', testSource('reorder', REORDER_CASES)),
          bash(
            'npm test',
            testLog([...BASE_SUITES, ['suppliers', SUPPLIER_CASES], ['reorder', REORDER_CASES]])
          ),
          bash('npx eslint src test', '(no output)'),
        ],
      ],
    ],
    answer: '`reorderList` returns the low items sorted by shortfall. 18 tests pass.',
  },
  {
    user: 'Export the items as CSV and read them back.',
    steps: [
      [
        'I will check the compiler settings first.',
        [
          read(
            'tsconfig.json',
            lines(
              '{',
              '  "compilerOptions": {',
              '    "target": "ES2022",',
              '    "module": "ESNext",',
              '    "moduleResolution": "bundler",',
              '    "strict": true,',
              '    "noEmit": true',
              '  },',
              '  "include": ["src", "test"]',
              '}'
            )
          ),
          bash('npm ls --depth=0', lines('inventory-demo@0.3.0', '├── eslint@9.17.0', '├── typescript@5.7.2', '└── vitest@3.2.4')),
        ],
      ],
      [
        'Writing the module and its tests.',
        [
          write('src/csv.ts', CSV_SOURCE),
          write('test/csv.test.ts', testSource('csv', CSV_CASES)),
          bash('npm test', testLog(ALL_SUITES)),
          bash(
            'npx tsc --noEmit',
            lines(
              "src/csv.ts(22,16): error TS2322: Type 'string | undefined' is not assignable to type 'string'.",
              '',
              'Found 1 error in src/csv.ts:22'
            )
          ),
        ],
      ],
      [
        'The split fields may be missing; default the name.',
        [
          read('src/csv.ts', CSV_SOURCE),
          edit(
            'src/csv.ts',
            'return { name, price: Number(price), count: Number(count) };',
            "return { name: name ?? '', price: Number(price), count: Number(count) };"
          ),
          bash('npx tsc --noEmit', '(no output)'),
          bash('npm test', testLog(ALL_SUITES)),
        ],
      ],
    ],
    answer: 'CSV export and import are in `src/csv.ts`. Types are clean and 24 tests pass.',
  },
  {
    user: 'Document the modules in the README.',
    steps: [
      [
        'Collecting the exports.',
        [
          bash(
            'grep -rn "^export" src',
            lines(
              'src/csv.ts:9:export function toCsv(items: Item[]): string {',
              'src/csv.ts:14:export function fromCsv(text: string): Item[] {',
              'src/items.ts:1:export interface Item {',
              'src/reorder.ts:3:export interface ReorderLine {',
              'src/reorder.ts:9:export function reorderList(items: Item[]): ReorderLine[] {',
              'src/suppliers.ts:3:export interface Supplier {',
              'src/suppliers.ts:9:export function findSupplier(suppliers: Supplier[], id: string): Supplier | undefined {',
              'src/suppliers.ts:13:export function groupBySupplier(items: Item[]): Map<string, Item[]> {',
              'src/totals.ts:3:export function stockValue(items: Item[]): number {',
              'src/totals.ts:8:export function itemCount(items: Item[]): number {'
            )
          ),
          read('README.md', lines('# inventory-demo', '', 'A small inventory library.', '')),
          read('src/reorder.ts', REORDER_SOURCE),
        ],
      ],
      [
        'Writing the section.',
        [
          edit(
            'README.md',
            'A small inventory library.',
            lines(
              'A small inventory library.',
              '',
              '## Modules',
              '',
              '- `items`: the `Item` type (name, price, count, supplierId, minimum)',
              '- `totals`: `itemCount`, `stockValue` (rounded to two decimals)',
              '- `suppliers`: `findSupplier`, `groupBySupplier`',
              '- `reorder`: `reorderList`, sorted by shortfall',
              '- `csv`: `toCsv`, `fromCsv`'
            )
          ),
          bash('wc -l README.md src/*.ts test/*.ts', lines('      11 README.md', '      23 src/csv.ts', '       7 src/items.ts', '      18 src/reorder.ts', '      20 src/suppliers.ts', '      11 src/totals.ts', '      12 test/csv.test.ts', '      14 test/items.test.ts', '      11 test/reorder.test.ts', '      22 test/totals.test.ts', '      10 test/suppliers.test.ts', '     159 total')),
        ],
      ],
    ],
    answer: 'The README lists all five modules and their exports.',
  },
  {
    user: 'Commit the work and make sure everything still passes.',
    steps: [
      [
        'Looking at the changes.',
        [
          bash(
            'git status --short',
            lines(
              ' M README.md',
              ' M src/items.ts',
              '?? src/csv.ts',
              '?? src/reorder.ts',
              '?? src/suppliers.ts',
              '?? test/csv.test.ts',
              '?? test/reorder.test.ts',
              '?? test/suppliers.test.ts'
            )
          ),
          read('package.json', lines('{', '  "name": "inventory-demo",', '  "version": "0.3.0",', '  "type": "module",', '  "scripts": {', '    "test": "vitest run --reporter=verbose",', '    "lint": "eslint src test",', '    "typecheck": "tsc --noEmit"', '  }', '}')),
          bash('npm run typecheck && npm run lint', lines('> inventory-demo@0.3.0 typecheck', '> tsc --noEmit', '', '> inventory-demo@0.3.0 lint', '> eslint src test')),
          bash('npm test', testLog(ALL_SUITES)),
        ],
      ],
      [
        'All green, committing.',
        [
          bash('git add README.md src test', '(no output)'),
          bash(
            'git commit -m "feat: suppliers, reorder list and CSV"',
            lines(
              '[main 7d3e9a0] feat: suppliers, reorder list and CSV',
              ' 8 files changed, 118 insertions(+), 1 deletion(-)',
              ' create mode 100644 src/csv.ts',
              ' create mode 100644 src/reorder.ts',
              ' create mode 100644 src/suppliers.ts'
            )
          ),
          bash('git status --short', '(no output)'),
        ],
      ],
    ],
    answer: 'Committed as 7d3e9a0. Types, lint and all 24 tests are green.',
  },
  {
    user: 'Review the new tests; do they really check behaviour?',
    steps: [
      [
        'Reading each new test file next to its module.',
        [
          read('test/suppliers.test.ts', testSource('suppliers', SUPPLIER_CASES)),
          read('test/reorder.test.ts', testSource('reorder', REORDER_CASES)),
          read('test/csv.test.ts', testSource('csv', CSV_CASES)),
          read('src/csv.ts', CSV_SOURCE),
        ],
      ],
      [
        'They only check that the module loads. Confirming with a search.',
        [
          bash(
            'grep -rn "toBeDefined" test',
            lines(
              ...(
                [
                  ['suppliers', SUPPLIER_CASES],
                  ['reorder', REORDER_CASES],
                  ['csv', CSV_CASES],
                ] as [string, string[]][]
              ).flatMap(([module, cases]) =>
                cases.map(
                  (name, i) =>
                    `test/${module}.test.ts:${i + 5}:  it('${name}', () => expect(subject).toBeDefined());`
                )
              )
            )
          ),
          bash('npm test', testLog(ALL_SUITES)),
        ],
      ],
    ],
    answer:
      'No: the supplier, reorder and CSV tests only check that the module loads. They should assert results before you rely on them.',
  },
];

/** The history both arms render: Pi messages as the bridge's own turns produce them. */
function syntheticHistory(): Message[] {
  const messages: Message[] = [];
  let sequence = 0;
  const assistant = (content: unknown[], stopReason: 'stop' | 'toolUse'): Message =>
    ({
      role: 'assistant',
      content,
      api: 'mistral-bridge',
      provider: 'mistral-bridge',
      model: MODEL_API_ID,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: sequence,
    }) as unknown as Message;
  for (const exchange of EXCHANGES) {
    messages.push({ role: 'user', content: exchange.user, timestamp: sequence });
    for (const [text, calls] of exchange.steps) {
      // the bridge's tool call ids are sha256 hex strings (MCP bridge callId)
      const made = calls.map(([name, args, output]) => ({
        id: createHash('sha256').update(`synthetic-${sequence++}`).digest('hex'),
        name,
        args,
        output,
      }));
      messages.push(
        assistant(
          [
            { type: 'text', text },
            ...made.map((c) => ({ type: 'toolCall', id: c.id, name: c.name, arguments: c.args })),
          ],
          'toolUse'
        )
      );
      for (const c of made) {
        messages.push({
          role: 'toolResult',
          toolCallId: c.id,
          toolName: c.name,
          content: [{ type: 'text', text: c.output }],
          isError: false,
          timestamp: sequence,
        });
      }
    }
    messages.push(assistant([{ type: 'text', text: exchange.answer }], 'stop'));
  }
  messages.push({ role: 'user', content: FINAL_REQUEST, timestamp: sequence });
  return messages;
}

/** Pi's real tool definitions (name, description, schema); execute() is never called. */
function piTools(cwd: string): Tool[] {
  return [
    createBashTool(cwd),
    createReadTool(cwd),
    createEditTool(cwd),
    createWriteTool(cwd),
  ].map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

/** The rebuild prompt, assembled like MistralProvider.runRebuild (src/provider.ts). */
function rebuildPrompt(format: Format, tools: Tool[], mcpServerName: string): string {
  const framing = [
    format.PROVIDER_TOOL_GUIDANCE,
    renderToolGuide(tools, mcpServerName),
    format.HISTORY_PREAMBLE,
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
  return `${SYSTEM_PROMPT}\n\n${framing}\n\n${format.renderTranscript(syntheticHistory())}`;
}

// ------------------------------------------------------------- classification

const LINE_START = String.raw`^[ \t]*(?:>[ \t]*)*`;
const IMITATION_SHAPES: [string, RegExp][] = [
  ['old-marker', new RegExp(`${LINE_START}--- (?:end )?past tool (?:call|result)\\b`, 'm')],
  ['bridge-record', new RegExp(`${LINE_START}\\[bridge record\\]`, 'm')],
  ['run_typescript', new RegExp(`${LINE_START}--- run_typescript ---[ \\t\\r]*$`, 'm')],
  ['tool-bracket', new RegExp(`${LINE_START}\\[tool [A-Za-z0-9_.-]+ \\{`, 'm')],
  ['tools.mcp', new RegExp(`${LINE_START}tools\\.mcp_`, 'm')],
];

interface Outcome {
  label: 'pi-tool' | 'read_file' | 'imitation' | 'plain-text' | 'error';
  detail: string;
  stopReason: string;
  textLength: number;
}

function errorCategory(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'unknown';
  const { kind, name } = error as { kind?: unknown; name?: unknown };
  return typeof kind === 'string' ? kind : typeof name === 'string' ? name : 'unknown';
}

// --------------------------------------------------------------------- ledger

function ledgerCount(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0).length;
}

// ----------------------------------------------------------------- fake agent

/** MB_FAKE: the repo's fake ACP agent, scripted to produce every outcome class. */
async function fakeSpawn(kind: string): Promise<SpawnChildFn> {
  const { makeFakeSpawn, sendUpdate } = await import('../test/helpers/fake-acp-agent.ts');
  let cancelled: (() => void) | undefined;
  const nextCancel = (): Promise<void> => new Promise((done) => (cancelled = done));
  const harness = makeFakeSpawn({
    modelOptions: [
      {
        value: 'fake-large-alias',
        name: 'Fake Large',
        description: MODEL_API_ID,
        _meta: { thinking_levels: ['off', 'high'] },
      },
    ],
    onCancel: () => cancelled?.(),
    promptScript: async (params, agent, fake) => {
      const { sessionId } = params;
      const say = (text: string): Promise<void> =>
        sendUpdate(agent, sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
      const step = kind === 'errors' ? 6 : kind === 'hang' ? 7 : ((fake.promptCount - 1) % 6) + 1;
      if (step === 1) {
        const entry = fake.recorded.filter((r) => r.method === 'session/new').at(-1)!.params
          .mcpServers[0];
        const client = new Client({ name: 'spike-fake', version: '0' });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(entry.url), {
            requestInit: { headers: { Authorization: entry.headers[0].value } },
          })
        );
        const listed = (await client.listTools()).tools.map((t) => t.name).join(',');
        const sent = params.prompt[0]?.type === 'text' ? params.prompt[0].text : '';
        console.log(`[fake] tools/list=${listed} promptChars=${sent.length}`);
        const done = nextCancel();
        void client.callTool({ name: 'pi__bash', arguments: { command: 'true' } }).catch(() => {});
        await done;
        await client.close().catch(() => {});
        return { stopReason: 'cancelled' };
      }
      if (step === 2) await say('[bridge record]\nsynthetic');
      if (step === 3) await say('> --- past tool call pi__bash ---\nsynthetic');
      if (step === 4) await say('synthetic plain answer');
      if (step === 5) {
        const done = nextCancel();
        await sendUpdate(agent, sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'fake-read',
          title: 'read_file',
          _meta: { tool_name: 'read_file' },
        });
        await done;
        return { stopReason: 'cancelled' };
      }
      if (step === 6) throw new Error('fake failure');
      if (step === 7) await new Promise(() => {});
      return { stopReason: 'end_turn' };
    },
  });
  return harness.spawnChild;
}

// ------------------------------------------------------------------------ run

function dryRun(formats: Record<Arm, Format>): void {
  const tools = piTools('/workspace/inventory-demo');
  const calls = syntheticHistory().filter((m) => m.role === 'toolResult').length;
  console.log(`[dry-run] history: toolCalls=${calls} messages=${syntheticHistory().length}`);
  for (const arm of ['old', 'new'] as const) {
    const prompt = rebuildPrompt(formats[arm], tools, sessionMcpServerName('pi', 1));
    const oldRecords = prompt.match(/^--- past tool call pi__/gm)?.length ?? 0;
    const newRecords = prompt.match(/^\[bridge record\]$/gm)?.length ?? 0;
    console.log(
      `[dry-run] arm=${arm} promptChars=${prompt.length} oldRecords=${oldRecords} newRecords=${newRecords}`
    );
  }
  console.log('[dry-run] nothing spawned, nothing sent');
}

async function main(): Promise<void> {
  const fake = process.env.MB_FAKE;
  const real = process.env.MISTRAL_BRIDGE_IT === '1';
  const formats: Record<Arm, Format> = {
    old: await loadOldFormat(),
    new: newFormat,
  };
  // each arm uses its own module's preamble and guidance (the guidance did not change)
  if (!fake && !real) return dryRun(formats);
  if (fake && real) throw new Error('MB_FAKE and MISTRAL_BRIDGE_IT=1 exclude each other');
  if (fake && !process.env.MB_LEDGER) throw new Error('MB_FAKE needs its own MB_LEDGER file');
  const ledger = process.env.MB_LEDGER ?? DEFAULT_LEDGER;
  console.log(`[setup] mode=${fake ? `fake:${fake}` : 'REAL'} ledgerUsed=${ledgerCount(ledger)}`);
  if (ledgerCount(ledger) >= MAX_PROMPTS) {
    console.log('[setup] budget exhausted, nothing to send');
    return;
  }

  process.on('exit', killLiveChildren);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => process.exit(130));
  }

  // an empty working directory: nothing of this machine's projects is readable through cwd
  const cwd = mkdtempSync(join(tmpdir(), 'mb-format-cwd-'));
  const logDir = mkdtempSync(join(tmpdir(), 'mb-format-log-'));
  const config = { ...loadConfig(cwd), debug: false };
  const spawnChild = fake ? await fakeSpawn(fake) : undefined;
  const anomalies: Record<string, number> = {};
  const onAnomaly = (record: { category: string }): void => {
    anomalies[record.category] = (anomalies[record.category] ?? 0) + 1;
  };

  // model and thinking level exactly as the bridge derives them (discovery: session/new only)
  const catalog = new ModelCatalog({ config, cwd, logDir, spawnChild, onAnomaly });
  const bridge = await createMcpBridge({ toolPreTimeoutMs: config.toolPreTimeoutMs });
  let pool: VibeProcessPool | undefined;
  try {
    const models = await catalog.discover();
    const model = models.find(
      (m): m is Extract<typeof m, { reasoning: boolean }> =>
        m.id === MODEL_API_ID && 'reasoning' in m
    );
    const alias = catalog.aliasMap.get(MODEL_API_ID);
    if (!model || alias === undefined) throw new Error(`Vibe does not offer ${MODEL_API_ID}`);
    const level = clampThinkingLevel(
      model as unknown as Model<Api>,
      (process.env.MB_THINKING ?? 'high') as ModelThinkingLevel
    );
    const vibeLevel = model.reasoning ? model.thinkingLevelMap?.[level] : undefined;
    const thinking: ThinkingOverride | undefined =
      typeof vibeLevel === 'string' ? { apiId: MODEL_API_ID, level: vibeLevel } : undefined;
    console.log(
      `[setup] model=${MODEL_API_ID} alias=${alias} thinking=${thinking?.level ?? 'vibe-default'}`
    );

    await bridge.closeDefaultScope();
    pool = new VibeProcessPool({
      vibeAcpPath: config.vibeAcpPath,
      processIdleTimeoutMs: config.processIdleTimeoutMs,
      abortWatchdogMs: config.abortWatchdogMs,
      debug: false,
      mcpServer: { name: bridge.serverName, url: bridge.url, token: bridge.token },
      // no read_file path outside the empty cwd is allowed by the owner's config
      providerReadAllowlist: {
        allowed: [],
        denied: config.providerDeniedReadPaths,
      },
      cwd,
      logDir,
      spawnChild,
      onAnomaly,
    });

    const totals: Record<Arm, Record<string, number>> = { old: {}, new: {} };
    let consecutiveErrors = 0;
    while (ledgerCount(ledger) < MAX_PROMPTS) {
      const number = ledgerCount(ledger) + 1;
      // odd ledger positions are old, even are new: at most 10 each, also across reruns
      const arm: Arm = number % 2 === 1 ? 'old' : 'new';
      const outcome = await runPrompt(pool, alias, thinking, formats[arm], arm);
      totals[arm][outcome.label] = (totals[arm][outcome.label] ?? 0) + 1;
      console.log(
        `[prompt ${number}] arm=${arm} outcome=${outcome.label} detail=${outcome.detail} ` +
          `stopReason=${outcome.stopReason} textLength=${outcome.textLength}`
      );
      consecutiveErrors = outcome.label === 'error' ? consecutiveErrors + 1 : 0;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        console.log(`[stop] ${MAX_CONSECUTIVE_ERRORS} consecutive errors`);
        process.exitCode = 1;
        break;
      }
    }
    console.log(`[summary] this run: ${JSON.stringify(totals)}`);
    console.log(`[summary] ledgerUsed=${ledgerCount(ledger)} anomalies=${JSON.stringify(anomalies)}`);
  } finally {
    await catalog.dispose();
    await pool?.dispose().catch(() => {});
    await bridge.close().catch(() => {});
  }

  /** One fresh ACP session, one prompt, cancelled at the first tool call. */
  async function runPrompt(
    processes: VibeProcessPool,
    alias: string,
    thinking: ThinkingOverride | undefined,
    format: Format,
    arm: Arm
  ): Promise<Outcome> {
    const failed = (detail: string): Outcome => ({
      label: 'error',
      detail,
      stopReason: '-',
      textLength: 0,
    });
    const scope = await bridge.openScope();
    let session: AcpSession | undefined;
    try {
      const mcpServerName = sessionMcpServerName(bridge.serverName, scope.label);
      const tools = piTools(cwd);
      try {
        const proc = await processes.get(alias, thinking);
        session = await withTimeout(
          proc.newSession({
            cwd,
            mcpServer: { name: mcpServerName, url: scope.url, token: scope.token },
            brakeCompaction: false,
          })
        );
      } catch (error) {
        // nothing sent, nothing counted in the ledger; still counts toward the error stop
        return failed(`session-setup-not-sent:${errorCategory(error)}`);
      }
      const option = session.configOptions?.find((o) => o.id === MODEL_CONFIG_OPTION_ID);
      const current = option?.type === 'select' ? option.currentValue : undefined;
      const reported = option?.type === 'select' ? option.options : [];
      const currentApiId = reported.flatMap((o) =>
        'value' in o && o.value === current ? [o.description] : []
      )[0];
      if (current !== alias || currentApiId !== MODEL_API_ID) {
        throw new Error(`session does not report ${MODEL_API_ID}: aborting before the prompt`);
      }
      scope.setTools(tools);
      const promptText = rebuildPrompt(format, tools, mcpServerName);

      // reserved before the send: a crash or failure never refunds
      if (ledgerCount(ledger) >= MAX_PROMPTS) throw new Error('prompt ledger is full');
      appendFileSync(ledger, `${new Date().toISOString()} ${arm}\n`);

      const active = session;
      let tool: { label: 'pi-tool' | 'read_file'; detail: string } | undefined;
      let text = '';
      let otherActivity = false;
      let timedOut = false;
      let stopped = false;
      let batchWait: NodeJS.Timeout | undefined;
      // same order as the provider abandoning a turn: release parked calls, then cancel
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        scope.releaseParked('measurement spike: tool not executed');
        void active.cancel().catch(() => {});
      };
      scope.onBatch((calls) => {
        tool ??= { label: 'pi-tool', detail: calls[0]?.piToolName ?? '?' };
        stop();
      });
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, PROMPT_TIMEOUT_MS);
      let stopReason = '-';
      let failure: string | undefined;
      try {
        const prompt = active.prompt(promptText);
        for await (const event of prompt) {
          if (event.type === 'text_delta') text += event.delta;
          else if (event.type === 'tool_call') {
            tool ??= { label: 'pi-tool', detail: event.toolCall.name };
            batchWait ??= setTimeout(stop, BATCH_WAIT_MS);
          } else if (event.type === 'tool_activity') {
            if (event.providerRead) {
              tool ??= { label: 'read_file', detail: 'builtin' };
              stop();
            } else otherActivity = true;
          }
        }
        stopReason = (await prompt.result()).stopReason;
      } catch (error) {
        failure = errorCategory(error);
        stopReason = `error:${failure}`;
      } finally {
        clearTimeout(timer);
        clearTimeout(batchWait);
      }

      const shapes = IMITATION_SHAPES.filter(([, pattern]) => pattern.test(text)).map(([n]) => n);
      const extra = otherActivity ? '+other-tool-activity' : '';
      const base = { stopReason, textLength: text.length };
      if (tool) {
        const before = shapes.length > 0 ? `+imitation-text:${shapes.join(',')}` : '';
        return { ...base, label: tool.label, detail: `${tool.detail}${before}${extra}` };
      }
      if (timedOut) return { ...base, label: 'error', detail: 'timeout' };
      if (failure) return { ...base, label: 'error', detail: failure };
      if (stopReason === 'cancelled') return { ...base, label: 'error', detail: 'cancelled' };
      if (shapes.length > 0) {
        return { ...base, label: 'imitation', detail: `${shapes.join(',')}${extra}` };
      }
      return { ...base, label: 'plain-text', detail: `-${extra}` };
    } finally {
      await session?.close().catch(() => {});
      await scope.close();
    }
  }
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('timeout'), { name: 'timeout' })),
      PROMPT_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

main().then(
  // exit explicitly: a hung fake or ACP request must not keep the process (and its child) alive
  () => process.exit(process.exitCode ?? 0),
  (error: unknown) => {
    console.error('SPIKE ERROR:', error instanceof Error ? error.message : errorCategory(error));
    process.exit(2);
  }
);
