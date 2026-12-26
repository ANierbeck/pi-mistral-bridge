# What vibe-acp reports about usage over ACP

This document is the measured data basis for ADR-0034
([request diagnostics on the assistant message](../adr/0034-request-diagnostics-on-the-assistant-message.md)):
it records what vibe-acp actually reports about usage over ACP - which fields
arrive, how the counters behave and when - so the cost data fields of the
diagnostic (`billed`, `contextReading`, `omittedTokens`; planned for step 2 of
the [plan](../plans/2026-12-26-request-diagnostics.md), not yet recorded by
the code) can be judged against reality instead of assumption. `[M]` marks a
measured value, `[I]` an inference from event ordering.

Date: 2026-12-26. Verified against vibe-acp 3.2.3 (plus 3.1.4 / 3.2.1 / 3.1.5
for comparison) on the debug logs the bridge writes under Pi's agent dir
(`logs/mistral-bridge/vibe-acp-*.jsonl`): one snapshot of 352 files / 411
processes. Read-only log analysis, no paid run.

Scope [M]: 3.2.3 - 212 files, 224 processes, 580 sessions, 627 prompts, 611
prompt responses; older - 140 files, 187 processes, 1417 sessions, 1439
prompts, 1436 responses. `usage_update` n = 18660 (3.2.3) / 18840 (older).
Version from the initialize response `agentInfo.version`; sessions keyed by
log file and session id.

## 1. Fields of `usage_update` [M]

| Field | 3.2.3 | older |
|---|---|---|
| `update.used` | 100% | 100% |
| `update.size` | 100% | 100% |
| `update.cost` | 2 (0.01%) | 4 (0.02%) |

The `_meta` keys, each present in **100%** of updates in both groups and no
others seen: `promptTokens`, `completionTokens`, `cachedTokens`, `totalTokens`,
`steps`, `lastTurnTotalTokens`, `lastTurnDuration`, `tokensPerSecond`. `cost`
(an object with `amount` and `currency`) appears practically never: 6 updates
in total.

Invariants that held in 100% of updates: `totalTokens == promptTokens +
completionTokens` and `cachedTokens <= promptTokens`. `promptTokens > 0`
together with `cachedTokens > 0` in 85.2% / 69.9% of updates; `promptTokens ==
0` in 12.2% / 29.2% (including the one initial all-zero snapshot per session:
580 / 1417).

## 2. Counters are cumulative per ACP session and monotonic [M]

- Non-decreasing in 580/580 (3.2.3) and 1416/1417 (older; one session had only
  a single snapshot) sessions with at least two snapshots - **0 sessions show
  a decrease** in any counter.
- In every changed snapshot the delta of `totalTokens` equals
  `_meta.lastTurnTotalTokens` (6601/6601 on 3.2.3, 5832/5832 older):
  `lastTurnTotalTokens` is the per-model-call increment.
- `steps` grows between consecutive distinct snapshots only by 0 or +1 (3235 /
  3366 on 3.2.3; 2193 / 3602 older), and counters and `steps` are emitted at
  different times: counter changes arrive with a `steps` delta of 0 in 6601 /
  5830 cases, a `steps` +1 with unchanged counters in 3998 / 5074.
- Outside prompts, 3.2.3 emits only the initial all-zero snapshot per session
  (580), never after a response; older versions also emit usage updates after
  a prompt response (627 of their 2044 out-of-prompt updates).

The initial all-zero snapshot precedes the `session/new` response on the wire
[M]: 587/587 sessions on 3.2.3, 44/44 on 3.2.1, 6/6 on 3.1.5 and 1367/1367 on
3.1.4 (second pass over the same, since grown, log directory; first
`usage_update` per log file and session id). vibe-acp schedules it before it
returns the response (`vibe/acp/agent.py`, `_new_session`, 3.2.3). [I] The
bridge registers a session only once that response arrived, so it drops the
snapshot and no counter baseline comes from it. The `billed` fallback planned
for step 2 (ADR-0034) is not to rely on this: it is to treat an all-zero
baseline like none.

## 3. Ordering: when a changed usage arrives

Around the bridge's own MCP tool calls (identified via `_meta.tool_name`;
classified n = 8702 on 3.2.3 / 4309 older) [M]:

| Where the changed `usage_update` falls | 3.2.3 | older |
|---|---|---|
| (a) before the tool call, since the previous tool call / prompt start | 4801 (55.2%) | 2457 (57.0%) |
| (b) between the tool call and its completion update | 6 (0.07%) | 5 (0.12%) |
| (c) only after the completion, before the next tool call / prompt end | 2360 (27.1%) | 629 (14.6%) |
| (d) none before the next tool call or prompt end | 1537 (17.7%) | 1218 (28.3%) |

The four 3.2.3 rows add up to 8704, two more than the 8702 classified calls
[M]. The script behind this table was not kept; a recount on the same
`usage_update` snapshot confirms row (a) to within one call but could not
reproduce the rules of rows (b) to (d), so the difference stays unexplained.
It does not change the percentages at the precision shown.

A changed update therefore arrives before a tool call in ~55% of bridge tool
calls. [I] The changed update immediately preceding a tool call (or its
parallel-batch head) belongs to the model call that emitted the tool call:
searching back from each tool call, a changed usage exists before it or its
batch head in 8698/8702 and 4303/4309 cases. [I] After a tool completion, the
next changed usage belongs to the **next** model call - the first changed
usage after a completion follows new thought/message output in 5587 / 1936
cases, against 480 / 255 directly after the completion. This matches ADR-0034,
which attributes `billed` (planned for step 2) by arrival: counters that arrive
while a turn is parked on a tool batch are to count for the next message.

At the end of a prompt [M]:

| Prompt end | changed usage before the `session/prompt` response |
|---|---|
| `end_turn`, 3.2.3 | 355/355 |
| `end_turn`, older | 886/891 |
| `cancelled`, 3.2.3 | 1/256 |
| `cancelled`, older | 8/545 |

Aborted turns often report no final usage at all: 255 / 530 cancelled prompts
had no changed usage before the response or the next prompt.

## 4. Most usage updates repeat the previous counters [M]

- 3.2.3: 11479/18660 (61.5%) repeat the previous counters unchanged (7481 of
  those also repeat `steps` and `used`); 6601 changed; 580 first snapshots.
- Older: 11591/18840 (61.5%) unchanged (6517 also repeat `steps` and `used`);
  5832 changed; 1417 first snapshots.

The `repeatLastStep` double-count risk ADR-0034 names is real: a snapshot
without new counters repeats the previous step, so summing usage over messages
can count one model call twice.

## 5. The `session/prompt` response carries its own `usage` [M]

- 3.2.3: 611/611 (100%) responses carry a top-level `usage` object -
  `inputTokens`, `outputTokens`, `totalTokens` (611 each) and
  `cachedReadTokens` in 555 (90.8%); no usage under `_meta`.
- Older: 1434/1436 (99.9%) carry it; `cachedReadTokens` in 1395 (97.3%).

What the response `usage` means differs by version - **small sample, needs
confirmation**:

| Response of | 3.2.3 | older |
|---|---|---|
| 1st prompt of a session | equals the final cumulative snapshot (565/565) | equals the cumulative value (1389/1411); 22 match neither (undetermined) |
| 2nd+ prompt | equals the per-prompt **delta** (46/46) | equals the **cumulative** value (22/22) |

On 3.2.3 the response usage of a 2nd+ prompt is the per-prompt delta; on older
versions it is the cumulative value. The 2nd+ samples are small (46 vs 22) and
rest on FIFO-matched responses (section 7) - confirm before relying on either
semantic.

**Independent confirmation** (second analysis, same day, log directory at 356
files): restricted to the 330 files holding exactly ONE process (version from
its initialize response), request/response matching keyed by direction and id,
ambiguous id pairings excluded. Counts per version:

| Response of | 3.2.3 | 3.2.1 | 3.1.5 | 3.1.4 |
|---|---|---|---|---|
| 1st prompt (both semantics agree) | 532 | 44 | 4 | 828 |
| 2nd+ prompt equals the per-prompt **delta** | 45 | 0 | 0 | 0 |
| 2nd+ prompt equals the **cumulative** value | 0 | 0 | 0 | 18 |

Both semantics are confirmed with no counter-example in either direction;
3.2.1 and 3.1.5 contributed no 2nd+ prompt to the sample. No prompt in the
330 files went without any counter-bearing `usage_update`, so the no-update
fallback path (which derives a step from the response) never fired in this
sample - the baseline risk it carries on 3.2.3 is latent in this data, not
observed.

Owner decision 2026-12-26: the possible inflation of `message.usage` in this
case (ADR-0026) is accepted and not changed.

## 6. `cachedTokens` across models [M]

Every cloud model in the logs reports `cachedTokens > 0` in at least some
updates; only `local` never does. The model was taken from the session's
config options, falling back to the log file name.

## 7. Caveats

- **Live-directory snapshot drift [M]**: the log directory is live - the file
  count grew from 348 to 352 during the analysis. All numbers above are one
  snapshot (final run: 352 files / 411 processes); cross-run deltas up to 10
  exist.
- **28 JSON-RPC id collisions [M]**: while a request was pending, concurrent
  processes sharing one log file reused message ids; responses were matched
  FIFO, so a few pairings may be wrong (suspected cause of the 22 unmatched
  older first-prompt responses in section 5 and of one response carrying
  `_meta.workspace_trust`).
- **Model-call attribution is inferred, not measured [I]**: which model call a
  `usage_update` belongs to is derived from event ordering and
  `lastTurnTotalTokens` deltas; the wire carries no explicit call or step id.
- The first analysis's response-usage samples (section 5) were small and
  FIFO-matched; the independent second analysis quoted there confirms both
  semantics with direction-keyed matching and no counter-example. Its
  single-process restriction is why its counts differ slightly (45 vs 46,
  18 vs 22). The 22 unmatched first-prompt responses of the first analysis
  remain unexplained.
- 10 session ids appear in several process segments within one file (older
  logs); merged by (file, session id) keying, monotonicity held in all cases.
- `cost` appears in only 6 updates in total; the amounts were not analyzed.
