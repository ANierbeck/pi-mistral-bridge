# Provider test flake: a 5 s test timeout caused by Mac sleep

Date: 2027-01-02. Base commit: `ed8461a`. Vitest 5.1.2.

## Result

One local run of the test below failed with a 5000 ms timeout. The failure is
explained by the machine sleeping while the test was running. It does not
demonstrate a defect in the bridge.

Test (`test/provider.test.ts`):

> `MistralProvider.streamSimple: per-session MCP scope (ADR-0018)` >
> `two overlapping turns on one session key serialize their rebuilds: the superseded first session's scope is closed, not leaked`

The failure was observed in a local run only; no CI failure is part of this
evidence. The test drives an in-process fake ACP agent. No real `vibe-acp` was
involved and no Mistral allowance was used.

## Observed failure

Two consecutive full `vitest run` invocations:

| Run | Start (local) | Result | Suite duration |
| --- | ------------- | ------ | -------------- |
| 1 | 02:37:02 | 1870 passed | 11.27 s |
| 2 | 02:37:13 | 1 failed, 1869 passed | 228.16 s |

In run 2 the named test was reported at 217163 ms and failed with
`TestTimeoutError: Test timed out in 5000ms.` It was the only failure. The log
of run 2 was last written at 02:41:01.

Both runs were made in a worktree of another branch that was then at `ed8461a`
with work in progress, not in a clean checkout of `ed8461a`. The commits that
later recorded that work leave `test/provider.test.ts` and `src/provider.ts`
unchanged against `ed8461a`.

## Sleep evidence

From `pmset -g log` (local time, +0100):

```text
2027-01-02 02:37:21  Sleep     Entering Sleep state due to 'Maintenance Sleep' ... 219 secs
2027-01-02 02:41:00  DarkWake  DarkWake from Deep Idle ... rtc/Maintenance ... 10 secs
2027-01-02 02:41:10  Sleep     Entering Sleep state due to 'Maintenance Sleep' ... 902 secs
```

- The sleep began about 8 s after run 2 started, inside the roughly 11 s that an
  awake full run takes.
- The machine woke at 02:41:00; run 2 finished at 02:41:01.
- 219 s of sleep accounts for almost all of the test's 217 s and of the extra
  suite time (228 s against 11 s).

## Why a suspension trips this test

- The test passes no timeout of its own and `vitest.config.ts` sets no
  `testTimeout`, so the Vitest default of 5000 ms applies.
- Vitest enforces that deadline with a timer and, when the test body settles
  successfully, checks the elapsed time again (`performance.now()` against
  start plus timeout). A test body that resumes after the deadline and then
  completes still fails as timed out.
- The test's internal bounds are shorter than 5 s in awake conditions
  (`vi.waitFor` with its default timeout, a deliberate 200 ms negative wait, a
  2 s `Promise.race` around the second turn). None of them can absorb a pause of
  the whole process, which counts against the 5000 ms deadline.

## Controls with the machine awake

All at `ed8461a`, under `caffeinate -ims`.

| Run by | Command scope | Runs | Result |
| ------ | ------------- | ---- | ------ |
| Controller session | the named test (`-t`) | 30 | 30 passed |
| Controller session | all of `test/provider.test.ts` | 10 | 10 passed, 221 tests each, about 11 s |
| Independent repeat | the named test (`-t`) | 8 | 8 passed (1 passed, 220 skipped each), 0.5 to 0.9 s per run |

The independent repeat used:

```bash
env -u NODE_OPTIONS caffeinate -ims npx vitest run test/provider.test.ts \
  -t "two overlapping turns on one session key serialize"
```

## Suspension probe

This was a throwaway, uncommitted, test-only probe in a detached worktree that
has since been removed. It stopped the Vitest process with `SIGSTOP` and resumed
it after `FLAKE_SUSPEND_S` seconds. The controller session ran it; the
independent repeat checked its output logs but did not run it again.

| Suspension | Runs | Result |
| ---------- | ---- | ------ |
| 2 s | 3 | 3 passed |
| 8 s | 3 | 3 failed with `Test timed out in 5000ms`, test duration about 8.1 s, suite about 8.33 s |

The 8 s case reproduces the original error text. `SIGSTOP` is a stand-in for
system sleep, not the same mechanism. That the deadline clock also advances
across real sleep is shown by the original 217163 ms duration.

## Conclusion and recommendation

The flake is explained by system sleep (process suspension). No production or
test code change is justified by this evidence:

- Raising the 5000 ms timeout would not cover a sleep of several minutes
  without also hiding real hangs.
- Run local verification under `caffeinate -ims`, or rerun a run that was
  interrupted by sleep after the machine wakes. Check `pmset -g log` when a
  suite duration is far above its normal value.

A timeout of this test on a machine that stayed awake would not be covered by
this explanation and should be investigated on its own.
