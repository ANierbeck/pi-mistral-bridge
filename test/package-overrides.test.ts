// The Pi devDependency stays on the installed Pi version (AGENTS.md §10), and
// that release pins minimatch exactly. The audit fix therefore lives in a
// package.json override, which an alignment round could drop unnoticed
// (docs/research/2027-01-01-dependency-audit.md).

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

describe('package.json overrides', () => {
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
});
