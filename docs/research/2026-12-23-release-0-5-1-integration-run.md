# Release 0.5.1 integration run against vibe-acp 3.2.3

Date: 2026-12-23 · Owner-approved budget: exactly one run, at most 3 prompts on devstral-small, no retries.

Release candidate: e2c35a39d6cbc0359d8a45005f9acaeddf91daa6.
Command: MISTRAL_BRIDGE_IT=1 SPIKE_ALIAS=devstral-small npx tsx spikes/verify-vibe-3-2-turns.ts
Result: PASS (exit 0). Actually consumed: 3 prompts, no retries.

## Evidence

- Discovery reported alias devstral-small and thinking levels off/low/medium/high/max; the second process used off.
- Turns 1, 2 and 3 all reported stopReason=end_turn.
- Turn 2 executed one MCP-bridged echo_a call; the final summary reported echo_a calls=1.
- Final summary: stops=["end_turn","end_turn","end_turn"], VERDICT: PASS, INTEGRATION_EXIT=0.
- The script output was content-free: aliases, counts, token numbers and stop reasons only.

## Scope and limits

- This is the owner-approved black-box run named for the 0.5.1 release proposal.
- It does not by itself close the older open integration item in docs/plans/2026-12-14-persisted-model-catalog.md; that plan needs a separate owner decision.
- No retry was run. No real prompt, credential, session content or owner-machine path is recorded here.
