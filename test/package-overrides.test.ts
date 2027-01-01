// The Pi devDependency stays on the installed Pi version (AGENTS.md §10), and
// that release pins minimatch exactly. The audit fixes therefore live in the
// lock file and package.json overrides, which an alignment round could drop
// unnoticed (docs/research/2027-01-01-dependency-audit.md). These tests guard
// every locked minimatch and @isaacs/nonrecursive-glob-match copy.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Every version of `name` that package-lock.json installs, nested copies included. */
function lockedVersions(name: string): string[] {
  const lock: { packages: Record<string, { version: string }> } = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8')
  );
  return Object.entries(lock.packages)
    .filter(([key]) => key.endsWith(`node_modules/${name}`))
    .map(([, entry]) => entry.version);
}

/** The root overrides in package.json, which govern fresh dependency resolution. */
function rootOverrides(): Record<string, unknown> {
  const pkg: { overrides?: Record<string, unknown> } = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
  );
  return pkg.overrides ?? {};
}

describe('package.json overrides', () => {
  it('pins the root overrides used for fresh dependency resolution', () => {
    // A patched lock alone does not protect a fresh resolution if these drift.
    expect(rootOverrides()).toMatchObject({
      minimatch: '11.0.31',
      '@isaacs/nonrecursive-glob-match': '1.1.14',
    });
  });

  it('pins the nested @stryker-mutator/core overrides exactly', () => {
    // A nested override wins over the root pin inside the Stryker subtree, so
    // a range there re-admits advisory-affected minimatch versions on a fresh
    // resolution even while the root pin holds.
    expect(rootOverrides()['@stryker-mutator/core']).toEqual({
      minimatch: '11.0.31',
      'typed-rest-client': '2.3.0',
    });
  });

  it('keeps every locked minimatch off the versions with open advisories', () => {
    // GHSA-p9q2-3w37-w9wr affects 11.0.0 - 11.0.24; the older 11.x advisories
    // end below that.
    const versions = lockedVersions('minimatch');
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      const [major, minor, patch] = version.split('.').map(Number);
      expect(major > 11 || (major === 11 && (minor > 0 || patch >= 25)), version).toBe(true);
    }
  });

  it('keeps every locked @isaacs/nonrecursive-glob-match copy at or above 1.1.11', () => {
    // GHSA-69rp-mmxg-f33g is fixed in 1.1.11.
    const versions = lockedVersions('@isaacs/nonrecursive-glob-match');
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      const [major, minor, patch] = version.split('.').map(Number);
      expect(
        major > 1 || (major === 1 && (minor > 1 || (minor === 1 && patch >= 11))),
        version
      ).toBe(true);
    }
  });
});
