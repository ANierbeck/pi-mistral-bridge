// Contract test for the report-only nightly mutation-testing job (owner
// decision 2026-12-28, docs/plans/2026-12-28-stryker-nightly.md). It pins the
// properties that would otherwise break silently: what is mutated, that no
// score can fail the run, that the job never runs on a pull request or push,
// that a slow or failed run keeps its partial result, that the incremental
// cache and the report artifact stay usable, and that the audit fixes for
// Stryker's dependencies stay in package.json.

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

/** The workflow step whose text contains `marker`. */
function workflowStep(marker: string): string {
  const step = readWorkflow()
    .split(/\n(?= {6}- )/)
    .find((block) => block.includes(marker));
  expect(step, `a workflow step containing "${marker}"`).toBeDefined();
  return step!;
}

/** The versions package-lock.json resolves for `name` wherever Stryker core can load it. */
function lockedUnderStrykerCore(name: string): string {
  const packages: Record<string, { version: string }> = JSON.parse(
    readText('package-lock.json')
  ).packages;
  const nested = packages[`node_modules/@stryker-mutator/core/node_modules/${name}`];
  return (nested ?? packages[`node_modules/${name}`]).version;
}

describe('nightly mutation testing', () => {
  it('mutates exactly the five agreed modules with the vitest runner', () => {
    const config = readStrykerConfig();
    expect(config.testRunner).toBe('vitest');
    expect([...config.mutate].sort()).toEqual([
      'src/acp-client.ts',
      'src/diagnostic-text.ts',
      'src/error-log.ts',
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
    const restore = workflowStep('actions/cache/restore@');
    expect(restore).toContain(`path: ${config.incrementalFile}`);
    // actions/cache keys are immutable: a fixed key freezes the first result,
    // and a re-run of the same run needs its own key to save its progress.
    expect(restore).toMatch(/ key: .*github\.run_id.*github\.run_attempt/);
    expect(restore).toMatch(/restore-keys:/);
  });

  it('saves the incremental file even when the Stryker step failed or timed out', () => {
    const workflow = readWorkflow();
    // The combined action saves only after a successful job.
    expect(workflow).not.toMatch(/actions\/cache@/);
    const save = workflowStep('actions/cache/save@');
    expect(save).toMatch(/if: always\(\)/);
    expect(save).toContain(`path: ${readStrykerConfig().incrementalFile}`);
    const restoreId = workflowStep('actions/cache/restore@').match(/id: (\S+)/)?.[1];
    expect(save).toContain(`key: \${{ steps.${restoreId}.outputs.cache-primary-key }}`);
    expect(workflow.indexOf('actions/cache/save@')).toBeGreaterThan(
      workflow.indexOf('stryker run')
    );
  });

  it('drops cached results when dependencies or the test configuration change', () => {
    const restore = workflowStep('actions/cache/restore@');
    // The helpers, the setup file and the snapshots hold no tests, so Stryker's
    // incremental mode does not see them change.
    const files = [
      'package-lock.json',
      'stryker.config.json',
      'vitest.config.ts',
      'test/helpers/**',
      'test/setup-env.ts',
      'test/__snapshots__/**',
    ];
    const inputs = `hashFiles(${files.map((file) => `'${file}'`).join(', ')})`;
    const prefix = `stryker-incremental-\${{ ${inputs} }}-`;
    expect(restore).toContain(` key: ${prefix}`);
    // A shorter restore prefix would bring the stale results back.
    expect(restore.split('\n').map((line) => line.trim())).toContain(`restore-keys: ${prefix}`);
  });

  it('stops Stryker before the job limit so that it can write a partial result', () => {
    const run = workflowStep('stryker run').match(
      /run: timeout (.+) (\d+)m node_modules\/\.bin\/stryker run$/m
    );
    expect(run, 'the Stryker binary under timeout, without npx in between').not.toBeNull();
    // Without --foreground, timeout signals the child and then its whole process
    // group. Stryker can then see SIGINT twice, and on the second one it exits
    // at once without writing.
    expect(run![1].split(' ')).toEqual(['--foreground', '--signal=INT', '--kill-after=5m']);
    const jobLimit = Number(readWorkflow().match(/timeout-minutes: (\d+)/)?.[1]);
    expect(jobLimit).toBeLessThanOrEqual(360);
    // Room for setup, the kill-after grace and saving the cache and artifact.
    expect(jobLimit - Number(run![2])).toBeGreaterThanOrEqual(20);
  });

  it('writes the summary and uploads the reports after a failed or timed-out run', () => {
    expect(workflowStep('scripts/mutation-summary.ts')).toMatch(/if: always\(\)/);
    expect(workflowStep('actions/upload-artifact@')).toMatch(/if: always\(\)/);
  });

  it('runs one nightly at a time without cancelling the one in progress', () => {
    expect(topLevelBlock(readWorkflow(), 'concurrency')).toEqual([
      '  group: mutation-nightly',
      '  cancel-in-progress: false',
    ]);
  });

  it('keeps Stryker off the minimatch versions with open advisories', () => {
    const overrides = JSON.parse(readText('package.json')).overrides;
    expect(overrides?.['@stryker-mutator/core']?.minimatch).toBeDefined();
    // GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4 affect 7.0.0 - 11.0.7, and
    // GHSA-3924-r96c-gp9w affects 11.0.6 - 11.0.9.
    const [major, minor, patch] = lockedUnderStrykerCore('minimatch').split('.').map(Number);
    expect(major > 11 || (major === 11 && (minor > 0 || patch >= 10))).toBe(true);
  });

  it('holds typed-rest-client at 2.3.0 in package.json, not only in the lock file', () => {
    // 2.3.1 is inside core's ~2.3.0 range and pins a qs with open advisories.
    const overrides = JSON.parse(readText('package.json')).overrides;
    expect(overrides?.['@stryker-mutator/core']?.['typed-rest-client']).toBe('2.3.0');
    expect(lockedUnderStrykerCore('typed-rest-client')).toBe('2.3.0');
  });

  it('writes the job summary from the JSON report Stryker is configured to emit', () => {
    expect(readStrykerConfig().reporters).toContain('json');
    expect(readWorkflow()).toMatch(
      /node scripts\/mutation-summary\.ts reports\/mutation\/mutation\.json >> "\$GITHUB_STEP_SUMMARY"/
    );
  });

  it('names the report artifact per attempt, so that a re-run can upload its own', () => {
    // Artifact names are unique within a run, and a re-run is the same run.
    expect(workflowStep('actions/upload-artifact@')).toMatch(
      /name: mutation-report-\$\{\{ github\.run_attempt \}\}$/m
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
