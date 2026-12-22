# Provider-Mode Tool-UX: Implementation Plan

**Status:** done via PR #77 on 2026-12-12 (owner, 2026-12-12; design
presented same day)
**Problem:** in provider mode the model sees Vibe's own builtin definitions and burns turns calling `bash`/`edit`/`process.*` (denied, `tool_denied` / "denied by approval policy"), and every rejected non-Pi permission request surfaces as an identical "Error:" notification.
**Solution:** L1 rework `PROVIDER_TOOL_GUIDANCE` into an imperative mapping (which Vibe-native names fail, which `pi__` tools to use); L2 extend the dampened anomaly notification with a running per-category count so the owner sees the storm size. No security-invariant changes (ADR-0006/0011/0013 hold).
**Verified against:** vibe-acp 3.2.1 (installed) and v3.2.3 (GitHub source): `RUST_BUILTIN_TOOL_SOURCES` identical, no hide mechanism on the sanctioned surface (research note `docs/research/2026-12-12-vibe-builtin-tool-visibility.md`).

## Tasks (TDD, red-first; implementer = builtin worker on router/dynamic)

### Task 1 — PROVIDER_TOOL_GUIDANCE rework (L1)
**Files:** Modify `src/transcript.ts` (constant `PROVIDER_TOOL_GUIDANCE`), `test/transcript.test.ts` (describe block at line ~394).
**Step 1 (RED):** update `test/transcript.test.ts` assertions: the constant must contain `pi__bash`, `pi__edit`, `pi__write`, `pi__read`, name Vibe's disabled builtins (`bash`, `edit`, `write_file`, `read_file`, `skill`, `process.*`), keep single-line, <= 900 chars, keep /do not work around it/ and /working directory/.
**Step 2:** replace the constant with the imperative mapping text from the brief.
**Step 3:** `npx vitest run test/transcript.test.ts` -> green.

### Task 2 — anomaly notify count (L2)
**Files:** Modify `src/error-log.ts` (`createFileErrorSink`), `test/error-log.test.ts`.
**Step 1 (RED):** new test: 3 events of one category, spaced beyond `notifyIntervalMs` -> the notified message carries `(<N> occurrences)` with the running per-category total; the JSONL record keeps the raw unsuffixed message.
**Step 2:** implement the count suffix in the notify message only (record unchanged).
**Step 3:** `npx vitest run test/error-log.test.ts` -> green.

### Gates before commit (both tasks)
`npx tsc --noEmit`, `npm run lint`, `npm run format:check`, `npx vitest run` all green.

### Out of scope / L3
The upstream-gap research note is written by the controller (`docs/research/`); no ADR-0030 needed: ADR-0013 already covers rate-limited UI notification, and the count suffix changes no decision.
