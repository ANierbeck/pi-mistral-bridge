# Provider test flake: run 3 explained by Mac sleep; run 1 association unconfirmed

Date: 2027-01-02. Run base commit: `ed8461a`, the tip of
`feat/vibe-3-2-10-alignment`, not a commit on `main` (`ba0b928`). Vitest
5.1.2. The runs used that branch's worktree, not `main`.

## Result

Two local runs failed with a 5000 ms timeout, in two different tests. Run 3's
timeout is explained by system sleep; run 1's is consistent with that
explanation but was not reproduced. These failures do not demonstrate a defect
in the bridge.

Tests (`test/provider.test.ts`):

- `MistralProvider.streamSimple: stream heartbeat during silent Vibe tool phases` >
  `emits empty-delta heartbeats while a builtin tool call is in progress, stops at completion, and leaves the delivered message unchanged`
  (line 7449)
- `MistralProvider.streamSimple: per-session MCP scope (ADR-0018)` >
  `two overlapping turns on one session key serialize their rebuilds: the superseded first session's scope is closed, not leaked`
  (line 7139)

The failures were observed in local runs only; no CI failure is part of this
evidence. The tests drive an in-process fake ACP agent. No real `vibe-acp` was
involved and no Mistral allowance was used.

## Observed failure

Three consecutive full `vitest run` invocations, two of which failed:

| Run | Start (local) | Result              | Suite duration |
| --- | ------------- | ------------------- | -------------- |
| 1   | 02:36:36      | 1 failed, 1869 passed | 19.75 s        |
| 2   | 02:37:02      | 1870 passed         | 11.27 s        |
| 3   | 02:37:13      | 1 failed, 1869 passed | 228.16 s       |

In run 1 the heartbeat test (line 7449) was reported at 8534 ms and failed with
`TestTimeoutError: Test timed out in 5000ms.` In run 3 the overlapping-turns
test (line 7139) was reported at 217163 ms with the same error. Each failure
was the only failure of its run. The log of run 1 was last written at 02:36:56,
the log of run 3 at 02:41:01.

All three runs were made in the `feat/vibe-3-2-10-alignment` worktree, then at
`ed8461a` with work in progress, not in a clean checkout of `ed8461a`. The
exact uncommitted work-in-progress content was not captured. The commits that
later recorded that work leave `test/provider.test.ts` and `src/provider.ts`
unchanged against `ed8461a`; this does not prove what the uncommitted files
contained at run time.

## Sleep evidence

From `pmset -g log` (local time, +0100):

```text
2027-01-02 02:36:44  Sleep     Entering Sleep state due to 'Maintenance Sleep' ... 10 secs
2027-01-02 02:36:54  DarkWake  DarkWake from Deep Idle ... rtc/Maintenance ... 10 secs
2027-01-02 02:37:21  Sleep     Entering Sleep state due to 'Maintenance Sleep' ... 219 secs
2027-01-02 02:41:00  DarkWake  DarkWake from Deep Idle ... rtc/Maintenance ... 10 secs
2027-01-02 02:41:10  Sleep     Entering Sleep state due to 'Maintenance Sleep' ... 902 secs
```

- Run 1 was running during the first sleep (started 02:36:36, log last written
  02:36:56). Its extra suite time (19.75 s against about 11 s, roughly 9 s) and
  the heartbeat test's 8534 ms duration are consistent with that 10 s sleep.
  The suspension was not reproduced for that test, so this is consistency, not
  proof. The logs prove the suite start and the logged sleep window, but not
  the heartbeat test's own start time: the exact overlap between this test and
  the logged sleep window was not measured, so the mapping from the logged 10 s
  to the measured 8534 ms is not established.
- The second sleep began about 8 s after run 3 started, inside the roughly 11 s
  that an awake full run takes.
- The machine woke at 02:41:00; run 3 finished at 02:41:01.
- 219 s of sleep accounts for almost all of the overlapping-turns test's 217 s
  and of run 3's extra suite time (228 s against 11 s).

## Why a suspension trips these tests

- The tests pass no timeout of their own and `vitest.config.ts` sets no
  `testTimeout`, so the Vitest default of 5000 ms applies.
- Vitest enforces that deadline with a timer and, when the test body settles
  successfully, checks the elapsed time again (`performance.now()` against
  start plus timeout). A test body that resumes after the deadline and then
  completes still fails as timed out.
- The overlapping-turns test's internal bounds are shorter than 5 s in awake
  conditions (`vi.waitFor` with its default timeout, a deliberate 200 ms
  negative wait, a 2 s `Promise.race` around the second turn). None of them can
  absorb a pause of the whole process, which counts against the 5000 ms
  deadline.

## Controls with the machine awake

All at `ed8461a`, under `caffeinate -ims`.

| Run by              | Command scope                 | Runs | Result                                                        |
| ------------------- | ----------------------------- | ---- | ------------------------------------------------------------- |
| Controller session  | the overlapping-turns test (`-t`) | 30   | 30 passed                                                     |
| Controller session  | all of `test/provider.test.ts` | 10   | 10 passed, 221 tests each, about 11 s                          |
| Independent repeat  | the overlapping-turns test (`-t`) | 8    | 8 passed (1 passed, 220 skipped each), 0.5 to 0.9 s per run   |

The controls cover the overlapping-turns test and the whole
`test/provider.test.ts` file, which contains the heartbeat test. Neither the
named-test controls nor the SIGSTOP probe below targeted the heartbeat test
separately. Log files were preserved only for the 10 full-file runs and the 6
suspension runs; the 30 and 8 named-test runs were observed in session output
only.

The independent repeat used:

```bash
env -u NODE_OPTIONS caffeinate -ims npx vitest run test/provider.test.ts \
  -t "two overlapping turns on one session key serialize"
```

## Suspension probe

This was a throwaway, uncommitted, test-only probe in a detached worktree that
has since been removed. It stopped the Vitest process with `SIGSTOP` and resumed
it after `FLAKE_SUSPEND_S` seconds, targeting the overlapping-turns test. The
controller session ran it; the independent repeat checked its output logs but
did not run it again.

| Suspension | Runs | Result                                                                 |
| ---------- | ---- | ---------------------------------------------------------------------- |
| 2 s        | 3    | 3 passed                                                               |
| 8 s        | 3    | 3 failed with `Test timed out in 5000ms`, test duration about 8.1 s, suite about 8.33 s |

The 8 s case reproduces the original error text. `SIGSTOP` is a stand-in for
system sleep, not the same mechanism. That the deadline clock also advances
across real sleep is shown by the 217163 ms duration of run 3; run 1's 8534 ms
is consistent with the same effect but was not reproduced for that test, and
the exact overlap between that test and the logged sleep window was not
measured.

## Conclusion and recommendation

Run 3's timeout is explained by system sleep (process suspension); run 1's is
consistent with that explanation but was not reproduced. No production or test
code change is justified by this evidence:

- Raising the 5000 ms timeout would not cover a sleep of several minutes
  without also hiding real hangs.
- Run local verification under `caffeinate -ims`, or rerun a run that was
  interrupted by sleep after the machine wakes. Check `pmset -g log` when a
  suite duration is far above its normal value.

`man caffeinate` states that `-s` is valid only on AC power and that `-i` only
prevents idle sleep. `caffeinate -ims` should therefore be used on AC power
with the lid open. It was not tested which kinds of sleep it prevents,
including the maintenance sleep seen above.

A timeout of these tests on a machine that stayed awake would not be covered by
this explanation and should be investigated on its own.
