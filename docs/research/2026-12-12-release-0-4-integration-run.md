# Release 0.4.0 integration run against vibe-acp 3.2.3

Date: 2026-12-12 · Owner-approved ("make the 0.4.0 release — integration run
first"), budget ~3-5 prompts on one cheap model; **5 prompts actually
consumed** on `devstral-small` (2 + 2 + 1, no retries). Run against the
release candidate `7c030c2` (main after PR #76).

## What ran

1. **Free ACP surface check** (`spikes/acp-surface.ts`, 0 prompts, provider
   env from `buildProviderProcessEnv`): PASS — session/new opens, our MCP
   server sees `initialize` / `notifications/initialized` / `tools/list`,
   **0 unauthorized requests**, `usage_update` + `available_commands_update`
   arrive, 0 permission requests. Log:
   `spikes/out/2026-12-12T15-50-39-675Z-release-0-4-0-*.jsonl`.

2. **Provider-driven paid run** (`spikes/verify-release-0-4.ts`, 2 prompts,
   executed TWICE — this is the 2 + 2 of the budget): the production path
   `MistralProvider.streamSimple` with the real `vibe-acp` child and the real
   env gate. The first execution established the baseline (and showed that
   an in-workdir `read_file` needs no permission request — Vibe's own
   workdir policy — while the outside-prefix read is requested and rejected);
   the second re-ran it with `providerAllowedReadPaths` set explicitly to
   confirm the same surface. Results identical across both executions;
   - Both turns `end_turn` (Pi `stop`), usage fields present — the full
     provider loop works on the release candidate.
   - **Handshake pin**: the ACP `initialize` debug log identifies as
     `pi-mistral-bridge` version `0.4.0` (read from `package.json` at
     runtime) — AGENTS.md §14 honesty invariant on the release candidate.
   - **Headless auth pin**: both turns completed without interactive auth
     after the owner switched Vibe to Mistral account sign-in — the stored
     account token works headless (token refresh itself is Vibe-side and
     was not forced to expire).
   - **Auto-approve pin (§15/§16)**: two `session/request_permission`
     requests ARRIVED for a `read_file` outside the allowed prefixes and
     were answered immediately `reject_once` + anomaly log
     (`request_permission=2`, 2 ADR-0006 anomalies) — with
     `VIBE_ENABLE_AUTO_APPROVE=false` inactive, Vibe asks instead of
     auto-executing, exactly the behavior the 3.2.3 source reading
     predicted (`enable_auto_approve=false` removes the yolo policy).
   - A `read_file` INSIDE the session cwd produced no permission request
     (Vibe's own workdir policy) — consistent with the config-surface
     research note.
   - The `session/cancel` hang regression (Vibe 3.1.4, answered-immediately
     invariant) is protected by the immediate answering observed here.

3. **Heartbeat live attempt** (`spikes/verify-release-0-4-heartbeat.ts`,
   1 prompt, the final budget unit): INCONCLUSIVE, honestly reported. The scenario needs a silent
   in-progress tool phase > 1 s with an open text block. A FIFO file was
   skipped instantly by Vibe's `read_file` (stat size 0), the model did not
   call the `self.wait` builtin when asked, and MCP tool calls end the Pi
   stream by design (ADR-0006 batch), so no sanctioned, deterministic
   trigger exists for a live window on this machine. The heartbeat gate
   remains pinned by 8 unit tests against the in-process fake ACP agent
   (including the exact in-progress/silence sequence) and by the original
   live observation in `2026-12-12-stream-stall-aborts.md`.

## Verdict

The release candidate passes every ACP-surface, handshake, auth and
permission-flow check against `vibe-acp` 3.2.3; the lockfile at release
candidate `7c030c2` resolves `@agentclientprotocol/sdk` 2.13.2, and the
installed `node_modules` tree was not recorded. The heartbeat's live trigger
is not reproducible with sanctioned means within the approved budget; it
stays unit-pinned. No finding blocks the 0.4.0 release.
