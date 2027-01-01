# Dependency audit, 2027-01-01

Evaluation of the open `npm audit` findings and Dependabot alert #8
(AGENTS.md §10). Base for the findings: commit `1c2ced0`. Dependency
after-state described below: commit `8c5f756` (`c8806a5` introduced the fixes;
`8c5f756` moved minimatch 11.0.33 → 11.0.31 and glob-match 1.1.15 → 1.1.14).
`npm audit` was re-run after that move at 2027-01-01T09:02:05Z: 0
vulnerabilities, exit 0. Later follow-up commits leave the locked versions
unchanged; one hardens the nested `@stryker-mutator/core` `minimatch` override
from the range `^11.0.13` to exact `11.0.31` (see the minimatch fix path below).
The verification report records the final HEAD.
Checked with Node 26.15.1, npm 11.21.3, pi 1.12.0 (installed) and the pi
devDependencies at 1.12.0.

## Result

All findings in **this repository's install** are in development dependencies
only; none is bundled into `dist/`. This is not a statement about a consumer's
host tree. The published package declares peerDependencies on
`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent` (`>=1.10.0`),
`@earendil-works/pi-tui` and `typebox`. The host resolves those peers, and this
repository's root `overrides` do not propagate to consumers.

Verified peer/host-tree reachability:

- `@earendil-works/pi-coding-agent` 1.12.0 depends on exactly `minimatch`
  `11.0.13`. A host installing that release without its own override therefore
  gets an exact vulnerable pin, not a range that could resolve to a patched
  version. A host whose pi release resolves `minimatch` `>=11.0.25` is not
  affected by these minimatch advisories; only a pi release can change the exact
  pin.
- `@earendil-works/pi-ai` 1.12.0 → `@google/genai` 3.6.1 → `ws` `^8.21.0`
  is a real regular-dependency chain. The host's resolved `ws` version determines
  exposure. `openai`, also a pi-ai dependency, lists `ws` only as an optional
  peer dependency.
- `@earendil-works/pi-tui` 1.12.0 and `typebox` bring no affected package in
  the inspected registry metadata and this repository's lock tree.

All findings in this repository's install are fixed by an in-range lock refresh
of `ws` and exact `overrides` pins: `minimatch` `11.0.31` at the root and again
nested under `@stryker-mutator/core`, plus `@isaacs/nonrecursive-glob-match`
`1.1.14`. No finding is left as accepted risk. No alert was dismissed or changed
on GitHub.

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
- Pulled in by: `@earendil-works/pi-ai` → `@google/genai`, which requires `ws`
  as a regular dependency. `openai`, also a pi-ai dependency, lists `ws` only as
  an optional peer dependency.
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
- Fix: 1.1.0 → 1.1.14, pinned by an exact `overrides` entry (see "Version
  choice").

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
  - `overrides`: used. `minimatch` is pinned to exactly `11.0.31` at the root
    and, because a nested override wins inside its subtree, again under
    `@stryker-mutator/core` (previously the range `^11.0.13`, which re-admitted
    advisory-affected versions on a fresh resolution in that subtree). Every
    dependent keeps sharing one hoisted copy in the current lock. The root
    override reaches the copy `pi-coding-agent` asks for because 1.12.0
    publishes no `npm-shrinkwrap.json`.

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
| `@isaacs/nonrecursive-glob-match` | 1.1.0 | 1.1.14 | advisory fix (override) |
| `minimatch` | 11.0.13 | 11.0.31 | advisory fix (override) |
| `brace-expansion` (hoisted) | 5.1.0 | 5.1.6 | `minimatch` 11.0.31 requires `^5.1.6` |

`package.json` gains the two root override pins; a later commit also pins the
nested `@stryker-mutator/core` `minimatch` override exactly (`11.0.31`, previously
the range `^11.0.13`) and leaves the lock unchanged.
`test/package-overrides.test.ts` fails if any locked `minimatch` copy is older
than 11.0.25, any locked `@isaacs/nonrecursive-glob-match` copy is older than
1.1.11, or a `minimatch` override is not the exact `11.0.31`.

## Version choice

`minimatch` 11.0.31 and `@isaacs/nonrecursive-glob-match` 1.1.14 are pinned
instead of the newest releases, 11.0.33 and 1.1.15:

- Both are at or above the advisory floors (`minimatch` 11.0.25, glob-match
  1.1.11).
- The npm registry advertises SLSA provenance attestations (`predicateType`
  `https://slsa.dev/provenance/v1`) for both pinned releases and both newer
  ones. Commands, exact timestamps and attestation URLs are recorded in
  `docs/research/2027-01-01-npm-metadata.md`. The attestation signatures were
  not verified, and the inspected metadata does not establish the publisher, so
  no GitHub Actions publisher claim is made.
- They are a few days older than the publications of 2026-12-31: 11.0.31 is
  from 2026-12-29 and 1.1.14 from 2026-12-28.

## `spikes/`

`spikes/` has its own lockfile. It contains none of `ws`, `minimatch`,
`@isaacs/nonrecursive-glob-match` or `pi-coding-agent`, and its audit reports 0.

## Limits

- The overrides change only this repository's install. They do not reach a pi
  installation or a consumer of the published package, because `overrides` apply
  only at the root project. The `pi` command of `pi-coding-agent` 1.12.0 runs a
  prebuilt bundle (`dist/bundle`) that appears to carry its own copy of
  `minimatch`; its version was not determined. Only a pi release can fix that.
- The pinned releases are still only days old, and their contents were not
  reviewed.
- The pins are exact, so a later fix in either package does not arrive through a
  lock refresh; the pin has to be moved.
- The overrides are to be removed in the alignment round that moves the pi
  devDependencies to a release which itself requires `minimatch` 11.0.25 or
  newer. Dependabot ignores `@earendil-works/*`, so it will not prompt this.
