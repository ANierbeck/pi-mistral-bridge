# ADR-0020: Project config cannot set security-sensitive keys

## Status

Accepted — 2026-12-06. Owner-approved (owner go, 2026-12-06).

## Context

Since v0.2.0, the bridge loads two config files: the global
`~/.pi/agent/mistral-bridge.json` and the project override
`<cwd>/.pi/mistral-bridge.json`. Both are applied by the same
`applyLayer` (src/config.ts, `loadConfig` ~L370), so a cloned, untrusted
repository can set keys that are not just preferences:

- `vibeAcpPath` is spawned as a program (`src/acp-client.ts`,
  `spawnChild`), so a project file can point the bridge at an arbitrary
  executable (code execution when the repo is opened in Pi).
- `providerAllowedReadPaths` widens the provider-mode read allowlist
  (`src/provider.ts`, `src/acp-client.ts`), so a project file can grant
  reads outside the fixed deny list (ADR-0014/ADR-0015).
- `askVibe.autoApprove: true` auto-approves Vibe permission requests in
  AskVibe mode (ADR-0004), removing the UI-based gating.

README documents the project file as an override feature but never mentions
this trust issue.

## Decision Drivers

- A project file is repository-controlled input, not owner input; it must
  not be able to run code or relax the permission/read boundaries that the
  owner's global file sets.
- The global file keeps full current behaviour; only the project layer
  changes.
- Warnings must be content-free like all other config warnings (ADR-0013),
  except that the new warning names the key and the project file path as
  required by this decision.
- Unknown keys already warn and are ignored; sensitive keys get the same
  treatment, one warning per ignored key.

## Options Considered

1. **Reject the whole project file** when it contains a sensitive key —
   pros: simple. cons: the rest of the project config (timeouts, provider
   name, askVibe defaults) is discarded; a repo that ships one bad key cannot
   configure anything.
2. **Trust prompt / allow-list file** — pros: the repo can opt in. cons: a
  prompt per session and a second allow-list file add configuration surface
  and still need a decision; the project layer would then be trusted input
  again.
3. **Ignore sensitive keys in the project layer, warn once per key** —
   pros: the project layer keeps overriding the non-sensitive keys; the
  sensitive keys come from the global file only; a warning tells the user
  what was ignored and where to move it.
4. **Treat the project layer as untrusted input but validate types first,
  then ignore** — superset of 3 with stricter validation. cons: a malicious
  project can still force a hard error (DoS) on keys it cannot set.

## Decision

The project layer (`.pi/mistral-bridge.json`, layer `'project'`) ignores
the security-sensitive keys, before value validation:

- `vibeAcpPath`
- `providerAllowedReadPaths`
- `askVibe.autoApprove` (only the subkey; `askVibe.enabled` and
  `askVibe.defaultMode` in the project file still apply)

For each such key present in the project file, emit one warning through the
existing warn mechanism (the `onWarn` / error-log sink wired in
`src/index.ts`), with category `config-project-key-ignored`, naming the key
and the project file path, never the value. The key is not applied, so the
global value or the default stays.

Implementation: `applyLayer` gains a `layer: 'global' | 'project'`
parameter; the global layer keeps applying every key exactly as before.
The classification table lives in
[docs/plans/2026-12-06-config-project-trust.md](../plans/2026-12-06-config-project-trust.md).
Global-file behaviour is unchanged.

## Consequences

- A repo can still override non-sensitive keys (provider name, timeouts,
  `askVibe.enabled`, `askVibe.defaultMode`, `debug`), but cannot execute
  code, widen file reads, or disable AskVibe permission gating.
- Users who set `vibeAcpPath`, `providerAllowedReadPaths`, or
  `askVibe.autoApprove` per project must move those keys to the global
  file.
- A project file with an invalid value for a sensitive key no longer throws
  a validation error; it produces the ignore warning only.
- The ignore warning has severity `warning`, so it is written to the error
  log only and is not shown through `ctx.ui.notify` (ADR-0013: only errors
  are notified). A user whose project key is silently ignored finds the
  reason in `errors-<pid>.jsonl` and in the README trust-model paragraph.
- Documentation (README configuration section) must state which keys are
  global-only and why. The design plan
  [2026-11-24-pi-mistral-bridge-design.md](../plans/2026-11-24-pi-mistral-bridge-design.md)
  keeps its historical text and only gains a pointer.
- Accepted ADRs (0014, 0004) are unchanged; they are cited, not edited.
