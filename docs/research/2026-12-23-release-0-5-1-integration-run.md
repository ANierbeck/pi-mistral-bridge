# Release 0.5.1 integration run against vibe-acp 3.2.3

Date: 2026-12-23 · Owner-approved budget: exactly one run, at most 3 prompts on devstral-small, no retries.

Release candidate: e2c35a39d6cbc0359d8a45005f9acaeddf91daa6.
Bundled `@agentclientprotocol/sdk`: the lockfile at `e2c35a3` resolves 2.15.0;
the actual installed `node_modules` tree was not recorded.
Command: MISTRAL_BRIDGE_IT=1 SPIKE_ALIAS=devstral-small npx tsx spikes/verify-vibe-3-2-turns.ts
Result: PASS (exit 0). Actually consumed: 3 prompts, no retries.

## Evidence

- Discovery reported alias devstral-small and thinking levels off/low/medium/high/max; turn 3 ran in a second process at thinking level off (the first level reported), so no active thinking level was exercised.
- Turns 1, 2 and 3 all reported stopReason=end_turn.
- Turn 2 executed one MCP-bridged echo_a call; the final summary reported echo_a calls=1.
- Final summary: stops=["end_turn","end_turn","end_turn"], VERDICT: PASS; shell exit code 0.
- The script output was content-free: aliases, counts, token numbers and stop reasons only.

## Scope and limits

- This is the owner-approved black-box run named for the 0.5.1 release proposal.
- The reused 3.2.x turn-check spike drives VibeAcpProcess, discoverModels and createMcpBridge directly with its synthetic echo_a tool. It does not exercise MistralProvider, Pi's refreshModels or rebuild prompts, so it is not evidence for the 0.5.1 behaviour fixes.
- The run does not by itself close the older open integration item in docs/plans/2026-12-14-persisted-model-catalog.md; that plan needs a separate owner decision.
- No retry was run. No real prompt, credential, session content or owner-machine path is recorded here.
