// Contract test for the report-only nightly mutation-testing job (owner
// decision 2026-12-28, docs/plans/2026-12-28-stryker-nightly.md). It pins the
// properties that would otherwise break silently: what is mutated, that no
// score can fail the run, that the job never runs on a pull request or push,
// and that the incremental cache and the report artifact stay usable.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readText(file: string): string {
  return fs.readFileSync(path.join(repoRoot, file), 'utf8');
}

function readStrykerConfig(): {
  testRunner: string;
  vitest?: { pool?: string };
  mutate: string[];
  incremental: boolean;
  incrementalFile: string;
  reporters: string[];
  thresholds?: { break?: number | null };
} {
  return JSON.parse(readText('stryker.config.json'));
}

/** The workflow without its comment lines, so prose cannot satisfy or break a match. */
function readWorkflow(): string {
  return readText('.github/workflows/mutation-nightly.yml')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

/** The lines nested under a top-level workflow key such as `on` or `permissions`. */
function topLevelBlock(workflow: string, key: string): string[] {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`${key}:`);
  expect(start, `top-level "${key}:" block`).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\S/.test(line));
  return rest.slice(0, end === -1 ? rest.length : end).filter((line) => line.trim() !== '');
}

describe('nightly mutation testing', () => {
  it('mutates exactly the three agreed modules with the vitest runner', () => {
    const config = readStrykerConfig();
    expect(config.testRunner).toBe('vitest');
    expect([...config.mutate].sort()).toEqual([
      'src/acp-client.ts',
      'src/provider.ts',
      'src/transcript.ts',
    ]);
    // A stale path would make the run vacuously green (0 mutants).
    for (const target of config.mutate) {
      expect(fs.existsSync(path.join(repoRoot, target)), target).toBe(true);
    }
  });

  it('runs tests in the forks pool, because permission tests call process.umask()', () => {
    // Stryker's default is threads, where umask() throws and the dry run fails.
    expect(readStrykerConfig().vitest?.pool).toBe('forks');
  });

  it('uses no free-text "comment" key, which Stryker would only warn about', () => {
    expect(Object.keys(readStrykerConfig())).not.toContain('comment');
  });

  it('is report-only: no mutation score can fail the run', () => {
    expect(readStrykerConfig().thresholds?.break ?? 0).toBe(0);
  });

  it('triggers on an off-the-hour schedule and manual dispatch only', () => {
    const triggers = topLevelBlock(readWorkflow(), 'on')
      .filter((line) => /^ {2}\S/.test(line))
      .map((line) => line.trim().split(':')[0]);
    expect(triggers.sort()).toEqual(['schedule', 'workflow_dispatch']);
    const minute = readWorkflow().match(/cron:\s*'(\d+) /);
    expect(minute, 'a cron expression with a fixed minute').not.toBeNull();
    expect(Number(minute![1])).not.toBe(0);
  });

  it('grants the token read access to the repository contents and nothing else', () => {
    const workflow = readWorkflow();
    expect(topLevelBlock(workflow, 'permissions')).toEqual(['  contents: read']);
    // A job-level block would override the top-level one.
    expect(workflow.match(/permissions:/g)).toHaveLength(1);
  });

  it('caches exactly the incremental file Stryker writes, under a new key every run', () => {
    const config = readStrykerConfig();
    expect(config.incremental).toBe(true);
    const workflow = readWorkflow();
    const cacheStep = workflow.slice(workflow.indexOf('actions/cache'));
    expect(cacheStep).toContain(`path: ${config.incrementalFile}`);
    // actions/cache keys are immutable: a fixed key freezes the first result.
    expect(cacheStep).toMatch(/key: .*github\.run_id/);
    expect(cacheStep).toMatch(/restore-keys:/);
  });

  it('writes the job summary from the JSON report Stryker is configured to emit', () => {
    expect(readStrykerConfig().reporters).toContain('json');
    expect(readWorkflow()).toMatch(
      /node scripts\/mutation-summary\.ts reports\/mutation\/mutation\.json >> "\$GITHUB_STEP_SUMMARY"/
    );
  });

  it('keeps the report artifact for 90 days, because triage happens later', () => {
    const workflow = readWorkflow();
    expect(workflow).toMatch(/actions\/upload-artifact/);
    expect(workflow).toMatch(/retention-days:\s*90\b/);
  });

  it('keeps the Stryker sandbox and reports out of git and out of the package', () => {
    const gitignore = readText('.gitignore');
    expect(gitignore).toMatch(/^\.stryker-tmp\/$/m);
    expect(gitignore).toMatch(/^reports\/$/m);
    const shipped: string[] = JSON.parse(readText('package.json')).files;
    expect(shipped.filter((f) => f.startsWith('.stryker') || f.startsWith('reports'))).toEqual([]);
  });
});
