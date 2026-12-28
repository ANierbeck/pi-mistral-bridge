// Pins the nightly mutation summary (scripts/mutation-summary.ts). The
// mutation-testing report schema has no aggregate metrics, only
// files -> mutants[].status, so the score is computed from the statuses with
// Stryker's definition: detected (Killed + Timeout) / valid (detected +
// Survived + NoCoverage).

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatSummary, summarizeMutationReport } from '../scripts/mutation-summary.ts';

const mutant = (status: string): { status: string } => ({ status });

const report = {
  schemaVersion: '2',
  files: {
    'src/transcript.ts': {
      mutants: [
        mutant('Killed'),
        mutant('Killed'),
        mutant('Survived'),
        mutant('Timeout'),
        mutant('Ignored'),
      ],
    },
    'src/provider.ts': {
      mutants: [
        mutant('Killed'),
        mutant('Survived'),
        mutant('Survived'),
        mutant('NoCoverage'),
        mutant('CompileError'),
      ],
    },
  },
};

describe('mutation-summary', () => {
  it('counts the mutant statuses of every file', () => {
    expect(summarizeMutationReport(report)).toMatchObject({
      total: 10,
      killed: 3,
      timedOut: 1,
      survived: 3,
      noCoverage: 1,
      errors: 1,
      ignored: 1,
    });
  });

  it("uses Stryker's score definition: detected / (detected + undetected)", () => {
    // detected = 3 killed + 1 timeout; undetected = 3 survived + 1 no coverage
    expect(summarizeMutationReport(report).score).toBe(50);
  });

  it('lists undetected mutants per file, most first', () => {
    const { survivorsByFile } = summarizeMutationReport(report);
    expect(Object.entries(survivorsByFile)).toEqual([
      ['src/provider.ts', 3],
      ['src/transcript.ts', 1],
    ]);
  });

  it('yields a 0-mutant summary for an empty or malformed report', () => {
    expect(summarizeMutationReport({})).toMatchObject({ total: 0, score: 0 });
    expect(summarizeMutationReport(null)).toMatchObject({ total: 0, score: 0 });
  });

  it('formats a markdown summary with the score and the per-file table', () => {
    const markdown = formatSummary(summarizeMutationReport(report));
    expect(markdown).toContain('Mutation score: 50%');
    expect(markdown).toContain('| src/provider.ts | 3 |');
  });

  it('exits 0 with a note when run as a script and the report is missing', () => {
    const script = fileURLToPath(new URL('../scripts/mutation-summary.ts', import.meta.url));
    const run = spawnSync(process.execPath, [script, 'no-such-report.json'], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('No mutation report at no-such-report.json');
  });
});
