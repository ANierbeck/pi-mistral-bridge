# Dependency audit, 2027-01-01

Evaluation of the open `npm audit` findings and Dependabot alert #8
(AGENTS.md §10). Checked against commit `1c2ced0`, Node 26.15.1, npm 11.21.3,
pi 1.12.0 (installed) and the pi devDependencies at 1.12.0.

## Result

All findings are in development dependencies only. All are fixed by two in-range
lock refreshes and one `overrides` entry. No finding is left as accepted risk.
No alert was dismissed or changed on GitHub.

## `npm audit` before and after

| Command | Before | After |
|---------|--------|-------|
| `npm audit` | 4 (1 high, 3 moderate) | 0 |
| `npm audit --omit=dev` | 0 | 0 |
| `npm audit` in `spikes/` | 0 | 0 (unchanged) |

## Shipped code

`scripts/build.ts` bundles `src/index.ts` and leaves the pi packages and
`typebox` external. The esbuild metafile lists these bundled packages:
`@agentclientprotocol/sdk`, `@hono/node-server`, `@modelcontextprotocol/sdk`,
`ajv`, `ajv-formats`, `content-type`, `fast-deep-equal`, `fast-uri`, `hono`,
`json-schema-traverse`, `zod`, `zod-to-json-schema`. None of the affected
packages is among them, and `dist/index.js` is byte-identical before and after
the change.

## Findings

### `ws` (high)

- Advisories: GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr (fixed in 8.23.2),
  GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525 (fixed in 8.23.4).
- Scope: development. Not bundled.
- Pulled in by: `@earendil-works/pi-ai` → `@google/genai` and `openai`.
- Preconditions: a hostile peer on a WebSocket connection handled by `ws` (some
  advisories also need `permessage-deflate`).
- Usage here: `src/` opens no WebSocket and unit tests never touch the network.
  The Codex WebSocket path of pi-ai 1.12.0 uses the runtime's global
  `WebSocket`, not `ws`. Not reachable from this repo.
- Fix: in-range lock refresh, 8.23.0 → 8.23.4.

### `@isaacs/nonrecursive-glob-match` (moderate)

- Advisory: GHSA-69rp-mmxg-f33g (fixed in 1.1.11).
- Scope: development. Not bundled.
- Pulled in by: `minimatch` only.
- Preconditions: many untrusted strings matched against a pattern in a long
  running process; retained memory exhausts the heap.
- Usage here: lint, mutation and type tooling match the repository's own file
  names in short-lived processes. Not reachable in practice.
- Fix: in-range lock refresh, 1.1.0 → 1.1.15.

### `minimatch` (moderate), Dependabot alert #8

- Advisories: GHSA-p9q2-3w37-w9wr (alert #8, CVE-2026-162207, fixed in
  11.0.25), GHSA-69rp-mmxg-f33g (fixed in 11.0.23), GHSA-x3pc-7mcg-p4r2 (fixed
  in 11.0.14).
- Scope: development (the alert says the same). Not bundled.
- Pulled in by: `@earendil-works/pi-coding-agent`, `eslint`,
  `@eslint/config-array`, `@typescript-eslint/typescript-estree`,
  `@stryker-mutator/core`; all share one hoisted copy.
- Preconditions: compiling attacker-controlled glob patterns (p9q2, x3pc), or
  matching attacker-controlled strings (69rp).
- Usage here: patterns and file names come from the repository's own
  configuration and tree. Not reachable in practice.
- Fix path:
  - In-range lock refresh: not possible. `pi-coding-agent` 1.12.0 pins exactly
    `11.0.13`.
  - Targeted bump: not possible. 1.12.0 is the latest pi release, and the pi
    devDependencies follow the installed pi.
  - `overrides`: used. `@earendil-works/pi-coding-agent` → `minimatch`
    `^11.0.25`, locked at 11.0.33. The override works because
    `pi-coding-agent` 1.12.0 publishes no `npm-shrinkwrap.json`.

### `@earendil-works/pi-coding-agent` (moderate)

- Not a separate defect: npm reports it because it depends on the affected
  `minimatch`. Cleared by the override above.
- Rejected: `npm audit fix --force` proposes `pi-coding-agent` 1.4.0, a
  downgrade below the installed pi.

## Lock file changes

The full `package-lock.json` diff is these four packages. No package was added
or removed, and none moved down.

| Package | Old | New | Why |
|---------|-----|-----|-----|
| `ws` | 8.23.0 | 8.23.4 | advisory fix |
| `@isaacs/nonrecursive-glob-match` | 1.1.0 | 1.1.15 | advisory fix |
| `minimatch` | 11.0.13 | 11.0.33 | advisory fix (override) |
| `brace-expansion` (hoisted) | 5.1.0 | 5.1.6 | `minimatch` 11.0.33 requires `^5.1.6` |

`package.json` gains the one override. `test/package-overrides.test.ts` fails if
any locked `minimatch` copy is older than 11.0.25.

## `spikes/`

`spikes/` has its own lockfile. It contains none of `ws`, `minimatch`,
`@isaacs/nonrecursive-glob-match` or `pi-coding-agent`, and its audit reports 0.

## Limits

- The override changes only this repository's install. It does not reach a pi
  installation or a consumer of the published package, because `overrides` apply
  only at the root project. The `pi` command of `pi-coding-agent` 1.12.0 runs a
  prebuilt bundle (`dist/bundle`) that appears to carry its own copy of
  `minimatch`; its version was not determined. Only a pi release can fix that.
- `minimatch` 11.0.33 and `@isaacs/nonrecursive-glob-match` 1.1.15 were both
  published on 2026-12-31, less than a day before this evaluation. The npm
  registry shows both as published by GitHub Actions; their contents were not
  reviewed.
- The override is to be removed in the alignment round that moves the pi
  devDependencies to a release which itself requires `minimatch` 11.0.25 or
  newer. Dependabot ignores `@earendil-works/*`, so it will not prompt this.
