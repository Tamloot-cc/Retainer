# Extension jobs: TLA+ audit

The `extension_jobs` lifecycle (`queued`, `running`, `waiting`, `succeeded`,
`failed`, `cancelled`). The spec covers its lease (`lease_owner`, `fence`,
`lease_until`, `run_until`), its attempts (`attempt`, `cycle_attempt`,
`extension_attempts`), the installation `generation`, the connection
`generation`, and the agent `{ wait }` hand-off. The method is in
`.claude/skills/state-machine-audit/SKILL.md`.

Line numbers refer to this worktree as of 2026-11-29, including the
uncommitted edits other sessions had made to `queue.ts` and `tasks.ts`.

Files:

| File | What it is |
| --- | --- |
| `ExtensionJobs.tla` | The spec. Four `Fix*` constants switch on the suggested fix for each confirmed bug. |
| `ExtensionJobs.cfg` | All fixes on, change and agent half (jobs P and K). **TLC passes** (1,050,408 distinct states). |
| `FixedTool.tla/.cfg` | All fixes on, tool-call half (job T). **TLC passes** (5,182 distinct states). The halves share no rows, and checking them together blows up the state space (more than 60M states). |
| `BugCoalesce.tla/.cfg` | `FixCoalesce = FALSE`. TLC breaks `AgentAnswerKept` (bug 1). |
| `BugReconnect.tla/.cfg` | `FixReconnect = FALSE`. TLC breaks `NoStaleLiveJob` (bug 2). |
| `BugAgentLock.tla/.cfg` | `FixAgentLock = FALSE`. TLC breaks `NoLockCycle` (bug 3a). |
| `BugAgentSnapshot.tla/.cfg` | `FixAgentLock = FALSE` without `NoLockCycle`. TLC breaks `NoStaleLiveJob` (bug 3b). |
| `BugCallerStopped.tla/.cfg` | `FixCallerStopped = FALSE`. TLC breaks `AttemptsClosed` (bug 4). |

Run from the worktree root:

```
scripts/tlc.sh docs/tla/extension-jobs/ExtensionJobs.tla      # passes
scripts/tlc.sh docs/tla/extension-jobs/FixedTool.tla          # passes
scripts/tlc.sh docs/tla/extension-jobs/BugCoalesce.tla        # one counterexample per Bug* file
```

## 1. Locking: what is atomic

Nearly every writer takes the registration advisory lock
(`lockExtension`, `extension-runtime/locks.ts:6-15`) and then the queue lock
(`lockQueue`, `locks.ts:17-19`):

| Writer | Registration lock | Queue lock | Row lock |
| --- | --- | --- | --- |
| `claim` (`queue.ts:1067`, via `installation(…, false)` at `queue.ts:259-275`) | exclusive | yes | `for update skip locked` (`queue.ts:1076-1077`) |
| `complete`, `release` (`withLease(…, true)`, `queue.ts:1282-1314`) | exclusive | yes | `for update` (`queue.ts:1300-1302`) |
| `renew`, `getKv`, `stageAgentTask` (`withLease`) | shared | yes | `for update` |
| Admitted run writes (`admitRun`, `admission.ts:11-46`) | shared | no | `for share` (`admission.ts:42-46`) |
| Expiry sweep (`worker/changes.ts:140-176`) | shared | yes | `for update skip locked` |
| Change dispatch and coalescing (`queue.ts:695-703`, `424-475`) | shared | yes | `for update` |
| Generation bumps: install/upgrade (`extensions/service.ts:1255`), settings (`2108`), enable (`2217`), disable/uninstall (`2259`), maintenance uninstall (`queue.ts:908-950`), workspace deletion (`workspace-deletion.ts:46`), erasure (`privacy/extension-erasure.ts:23`) | exclusive | some | plain `update` |
| Disconnect (`extension-runtime/connections.ts:13-14`), reconnect (`extensions/connections.ts:441`) | exclusive | disconnect only | plain `update` |
| Retry API (`queue.ts:1831`) | exclusive | yes | `for update` |
| **`completeTask` (`agent-runtime/tasks.ts:262-340`)** | **none** | **none** | `agent_tasks … for update` (275-276), then plain `update extension_jobs` (315) |

So the model treats each queue transaction as one action. It splits a
worker's run into claim, admitted writes and complete, because the handler
runs outside any transaction (`worker/extensions.ts:124-262`). It splits
`completeTask` and `cancelRuns` per statement, because `completeTask` is the
only writer of `extension_jobs` that takes no registration lock.

## 2. Transition table

The guard is the WHERE clause, or the branch condition in the same
transaction. "lease dead" means `status='running' and lease_until<=clock_timestamp()`.

| From (guard) | To | Actor | Other columns | Code |
| --- | --- | --- | --- | --- |
| (insert) | queued | API enqueue, webhook, schedule, dispatch | gen = installation.generation, quota `queued+running < 10000` | `queue.ts:311-410`, `624` |
| (insert) | queued | disconnect hook | gen, `connection_generation+1` | `extension-runtime/connections.ts:36-41` |
| (insert) | queued | partial release | | `lifecycle.ts:116-133` |
| (insert) agent-result child | queued | agent task completion | **parent's** gen, conn gen, release, `dedupe_key='agent-result:<task>'` | `agent-runtime/tasks.ts:320-331` |
| queued (newest live change job for the record, `attempt=0`, same gen and release) | queued | change dispatch (coalesce) | rewrites input, `dedupe_key`, extends `expires_at` | `queue.ts:437-475` |
| queued ∨ lease dead, gen ≠ current or release not granted | cancelled `extension_upgraded` (release differs), `installation_disabled` (turned off) or `installation_changed` | claim | attempts closed | `queue.ts:1079-1088` |
| same, disconnect cleanup past its deadline | failed `cleanup_deadline_expired` | claim | attempts closed | `queue.ts:1101-1112` |
| same, conn gen ≠ current | cancelled `connection_disconnected` | claim | attempts closed | `queue.ts:1113-1122` |
| same, tool call whose routine run stopped | cancelled `caller_stopped` | claim | **attempts not closed** | `queue.ts:1127-1137` |
| same, `expires_at` passed or `cycle_attempt>=10` | failed `retry_exhausted` | claim | attempts closed | `queue.ts:1138-1145` |
| same, record gone / no credential / no scopes / wrong trigger | cancelled or failed | claim | attempts closed (except `connection_required` at 1194, reachable only from queued) | `queue.ts:1155-1221` |
| queued ∨ lease dead, all checks pass | running | claim | `fence+1`, owner, lease, `attempt+1`, `cycle_attempt+1`, old attempt `expired`, new attempt `running` | `queue.ts:1234-1251` |
| running, owner and fence match, gen current, lease and `run_until` live | running | renew | `lease_until = least(run_until, now+60s)` | `queue.ts:1316-1323` |
| same lease guard, `{ wait }` with a staged task | waiting | complete | `fence+1`, lease cleared, task published | `queue.ts:1514-1525` |
| same lease guard, retry, `cycle_attempt<10` | queued | complete | lease cleared, backoff `available_at` | `queue.ts:1530-1548` |
| same lease guard, retry with `cycle_attempt>=10` | failed `retry_exhausted` | complete | | `queue.ts:1530-1548` |
| same lease guard | succeeded / failed | complete, completeTool | lease cleared, attempt closed; may then be set failed (`source_verification_required`, `webhook_binding_required`) | `queue.ts:1547-1597`, `1351`, `1414`, `1445` |
| same lease guard | queued `executor_stopped` | release (graceful stop) | refund 1 cycle for the first 3 releases | `queue.ts:1598-1613` |
| waiting, `agent_task_id` matches | succeeded | agent task completion (no registration lock) | | `agent-runtime/tasks.ts:315-317` |
| queued ∨ lease dead, `expires_at` passed | failed `job_expired` | expiry sweep | attempts closed | `worker/changes.ts:166-175` |
| partial release, queued ∨ lease dead, past deadline | failed `cleanup_deadline_expired` | sweep, upgrade | | `lifecycle.ts:86-99` |
| queued, running, waiting (any lease) | cancelled `extension_upgraded` (release), `installation_changed` (settings, enable), `installation_disabled` (disable, uninstall) or `connection_disconnected` (source disconnect) | cancelRuns (every release, settings or state change) | attempts closed, tasks cancelled | `locks.ts:44-56` |
| disconnect cleanup or partial release, queued/running, gen ≠ new | queued with the new gen | cancelRuns with a cleanup generation | `fence+1` | `locks.ts:22-41` |
| preserved change job, queued/running (cancelled just before in the same tx) | queued with the new gen | upgrade | `fence+1` | `extensions/service.ts:1455-1464`, `1531-1536` |
| queued, running, waiting on the connection | cancelled `connection_disconnected` | disconnect | attempts closed, tasks cancelled | `extension-runtime/connections.ts:18-27` |
| queued, running on the connection (**not waiting**) | cancelled `connection_reconnected` | reconnect | attempts closed; conn `generation+1` | `extensions/connections.ts:617-624` |
| configure job, queued/running | cancelled `configure_cancelled` | cancel configure | `fence+1` | `extensions/service.ts:1929-1936` |
| connect jobs of the failed conn gen, queued/running | cancelled `connection_setup_failed` | failInstallation | conn `generation+1` | `lifecycle.ts:169-173` |
| disconnect cleanup, queued/running | failed (deadline code) | failDisconnectCleanup | | `locks.ts:59-76` |
| any job of the old gen | same status, running → queued, new gen, `fence+1`; erased input → cancelled | privacy erasure | | `privacy/extension-erasure.ts:57-62`, `66-67`, `73-75` |
| queued, running (legacy binding migration) | queued (release changed, **no gen bump**) or cancelled | binding migration | `fence+1` | `workspaces/binding-migration.ts:228-247` |
| failed, gen and conn gen current, not configure/connect | queued | retry API | `cycle_attempt=0`, `fence+1`, `expires_at` reset | `queue.ts:1892-1896` |
| succeeded/failed/cancelled, 30 days old | (deleted) | retention | | `worker/changes.ts:178` |

Discovery (`retainer_extension_jobs_due`, `drizzle/0122_extension_tool_lane.sql:5-47`)
offers only jobs whose `generation`, `release_digest` and
`connection_generation` match the current ones. So a live job from an old
generation is never claimed; only the expiry sweep ends it.

## 3. What the model checks

Actors: 2 workers (discover, claim, admitted write, complete with any
outcome, release, fenced, crash), lease expiry and job expiry at any step,
the expiry sweep, the retry API, change coalescing, a member reconnect,
`completeTask` in three statements, and one generation bump (`cancelRuns` +
bump) in four statements. Jobs: `P`, a connection-scoped change job that may
return `{ wait }`; `K`, its agent-result child; `T`, a routine's tool call.
Bounds: `cycle_attempt <= 2`, one bump, one reconnect, one retry, one free release. Workers are symmetric (`SYMMETRY Perms`).

| Invariant | Meaning | Result with all fixes |
| --- | --- | --- |
| `OneLeaseHolder` | at most one worker passes `withLease` for a job | holds |
| `NoDoubleComplete` | no claim (fence) is completed twice | holds |
| `FencedWrites` | no admitted write from an old generation or a superseded fence | holds |
| `CycleBounded` | `cycle_attempt` stays within its limit | holds |
| `TerminalStays` (temporal) | a terminal job is only reopened by the retry API | holds |
| `AttemptsClosed` | a terminal job has no open attempt (`finished_at is null`) | holds (bug 4 without the fix) |
| `NoStaleLiveJob` | outside a bump, every live job is in the current installation and connection generation | holds (bugs 2 and 3b without the fixes) |
| `AgentAnswerKept` | an agent-result child still carries its answer | holds (bug 1 without the fix) |
| `NoLockCycle` | `cancelRuns` and `completeTask` never wait on each other's rows | holds (bug 3a without the fix) |

The model confirms the core fencing. Every path to `running` goes through
`claim`, which always bumps `fence` (`queue.ts:1245`). `withLease` and
`admitRun` check owner, fence, generation and lease in the same statement.
Lease takeover cannot overtake an admitted write: `admitRun` holds the
registration lock shared and the job row `for share`, and `claim` needs the
lock exclusive and the row `for update skip locked`. Every generation bump
holds the registration lock exclusive, so no claim, complete or admitted
write interleaves with it. The upgrade's cancelled → queued step for
preserved jobs (`service.ts:1473`, then `1531`) happens inside one
transaction, so no other transaction ever sees it.

## 4. Confirmed bugs

I checked each step of each trace against the code. Every step can happen
as shown.

### Bug 1: a later change to the record coalesces into the agent-result child, and the agent's answer is lost

Breaks `AgentAnswerKept` (`BugCoalesce`).

Trace:
1. Change job P runs and returns `{ wait }`. It becomes `waiting` and its task is published (`queue.ts:1514-1525`).
2. The task finishes. `completeTask` sets P `succeeded` and inserts child K with P's `trigger_kind='change'`, P's `change_snapshot` (with `record_id`), `attempt=0`, `status='queued'` and `dedupe_key='agent-result:<task>'` (`agent-runtime/tasks.ts:315-331`).
3. Before K is claimed (it waits, for example, behind a running job in the same lane: `queue.ts:1224-1229`), a new `update` or `review` change to the same record is dispatched. The coalesce query picks the newest live change job for the record, which is K (`queue.ts:437-441`). K passes every target check: queued, `attempt === 0`, same generation, release and object type (`queue.ts:442-450`).
4. The update rewrites K's `input`, `input_hash` and **`dedupe_key`** to `change:<pos>:<fn>` (`queue.ts:458-460`).
5. K is claimed. The executor looks up the answer with `j.dedupe_key = 'agent-result:' || t.session_id` (`worker/extensions.ts:180-187`), finds nothing, and invokes the function as a fresh change without `agentResult`.

Impact: the agent's answer, which cost a whole agent task, is dropped
silently. The handler sees a plain change, so it usually stages a new task:
twice the model spend, and the first answer never applies. This contradicts
agent spec §9.2: "queues one fenced child job, which calls the function
again with the answer", and new changes "coalesce into the next run after it".

Fix: never coalesce into a job that carries an agent answer. Add
`&& !newest.agent_task_id` to the target condition (`queue.ts:442-450`, and
select `agent_task_id`). The new change then gets its own job, queued after K.
Don't filter in the WHERE clause instead: that would pick an older job.

Test: in an integration test, install a change function with `uses: ['agent']`,
let it return `{ wait }`, then complete the task with `completeTask`. Hold
the lane with another running job, and in the same window commit an update
to the same record and run `dispatchChanges`. Assert that K's `dedupe_key`
still starts with `agent-result:` and that the executor passes `agentResult`.
Run the two operations concurrently with `Promise.all` and repeat to cover
both orders.

### Bug 2: reconnect leaves `waiting` invocations of the old connection generation alive

Breaks `NoStaleLiveJob` (`BugReconnect`).

Trace:
1. P, a job on member connection C (generation 1), returns `{ wait }` and becomes `waiting` (`queue.ts:1514-1525`).
2. The member reconnects. The reconnect cancels only `status in ('queued','running')` (`extensions/connections.ts:620-621`) and sets C's `generation=2` (`624`). P stays `waiting`, and its task is not cancelled. Compare disconnect, which includes `'waiting'` and calls `cancelJobTasks` (`extension-runtime/connections.ts:22-27`), and `cancelRuns` (`locks.ts:50-56`).
3. The task keeps its grant, because turn admission checks only that the parent is still `waiting` (`agent-runtime/turns.ts:336-338`). It runs to completion.
4. `completeTask` sets P `succeeded` and inserts K with `connection_generation=1` (`tasks.ts:320-331`).
5. Discovery never offers K, because it requires `j.connection_generation=c.generation` (`0122_extension_tool_lane.sql:26`). K stays `queued` until `expires_at` (at least 1 hour, up to the parent's 24 hours). The sweep then fails it as `job_expired` (`worker/changes.ts:166`), and `failInstallation` returns early (`lifecycle.ts:168`).

Impact: an agent task for a superseded connection keeps running with the
installation's tools and model budget. The invocation shows `succeeded`
although its continuation never ran. K takes a slot in the queued quota
(`queue.ts:386-389`) for up to a day, then shows a misleading `job_expired`.

Fix: in the reconnect branch, match `status in ('queued','running','waiting')`
with `returning id`, then call `cancelJobTasks`, as `disconnectConnection`
does. In the model, a reconnect that also matches `waiting` has the snapshot
race of bug 3b as well, unless bug 3's fix is also in place.

Test: put a job into `waiting` on a member connection, reconnect through the
API, and assert that the job is `cancelled` (`connection_reconnected`) and
its task is `cancelled`. Add a concurrent variant: run `completeTask` and
the reconnect in parallel, and assert that no `queued` job is left with an
old `connection_generation`.

### Bug 3: `completeTask` takes no registration lock, so it races generation bumps (`cancelRuns`)

`cancelRuns` cancels `waiting` jobs and then their tasks (`locks.ts:47-56`).
`completeTask` locks the task row and then updates the parent job
(`tasks.ts:275-276`, `315`). It takes only the privacy lock shared
(`tasks.ts:269`). The bump paths take the privacy lock shared or not at all
(`service.ts:1253`; disable, enable and settings at `2217`, `2259` and
`2108` take none), so nothing orders the two transactions.

**3a: deadlock.** Breaks `NoLockCycle` (`BugAgentLock`). Trace: P is
`waiting` with a live task. The bump's jobs UPDATE locks P's row and cancels
it (`locks.ts:47-50`). `completeTask` locks the task row `for update`
(`tasks.ts:276`) and blocks on P's row (`315`). The bump's `cancelJobTasks`
→ `cancelTask` blocks on the task row (`tasks.ts:343`). Postgres aborts one
of them with `40P01`. Nothing retries deadlocks on these paths (the only
retry is in `records/service.ts:85-99`). Impact: a user's disable, settings
change, upgrade or uninstall fails with a 500. Or the agent's close fails,
and the task is delivered again.

**3b: an orphan child at the old generation.** Breaks `NoStaleLiveJob`
(`BugAgentSnapshot`). Trace: `completeTask` locks the task and updates P to
`succeeded`, but has not committed (`tasks.ts:276`, `315`). The bump's jobs
UPDATE starts. Its snapshot still shows P as `waiting`, so it blocks on P's
row. `completeTask` inserts K with P's old generation and commits
(`tasks.ts:320-331`). The UPDATE wakes up and re-checks only P, which is now
`succeeded`, so it skips P. K was committed after the statement's snapshot,
so the UPDATE never sees it (READ COMMITTED). The bump commits
`generation+1`. K is a live job of the old generation. Discovery skips it
(`0122…sql:16`), and it sits `queued` until the sweep fails it as
`job_expired`. If a stale discovery hands K to `claim`, `claim` cancels it
(`queue.ts:1079-1088`).

Impact: deadlocks and failed control requests (3a). Orphan jobs that hold
quota and end with a misleading code (3b). No stale write happens: the
fences still hold.

Fix: in `completeTask`, when `task.caller_kind === 'extension'`, read the
parent's installation and take `lockExtension(tx, workspace, registration,
true)` before `select … from agent_tasks … for update` (`tasks.ts:275-276`). Shared conflicts
with every bump and reconnect (which are exclusive) and with nothing else on
the agent path. That orders the two transactions and removes both the cycle
and the snapshot gap. (Locking `extension_jobs` before `agent_tasks`, in the
same order as `cancelRuns`, would fix 3a but not 3b.)

Test: in a loop, put an invocation into `waiting`, then run
`Promise.all([completeTask(...), extensions.transition(caller, id, 'disabled')])`.
Assert that both settle without `40P01`, and that afterwards no
`extension_jobs` row of the installation has
`status in ('queued','running','waiting') and generation <> installation.generation`.

### Bug 4: the `caller_stopped` cancel leaves the dead attempt open

Breaks `AttemptsClosed` (`BugCallerStopped`).

Trace:
1. Tool job T of a routine run is claimed. Its attempt row is `running` with `finished_at null` (`queue.ts:1250-1251`).
2. The executor dies, or loses its lease, and the lease expires.
3. The routine run stops (cancelled or expired).
4. A new claim picks T because its lease is dead (`queue.ts:1076-1077`). The caller check fails, and the claim sets T `cancelled` / `caller_stopped` and returns (`queue.ts:1127-1137`). It never reaches the statement that closes old attempts (`queue.ts:1234`), and this branch has no attempts update of its own. Every other cancel or fail branch of `claim` has one (`1085`, `1110`, `1120`, `1142`, `1169`, `1184`, `1203`, `1220`).

Impact: T is terminal, but its attempt row says it is still running
forever. The run detail reads `finished_at` (`extensions/service.ts:603-611`).
Nothing closes it later, because a cancelled job is never claimed again.

Fix: add
`update extension_attempts set status='cancelled',code='caller_stopped',finished_at=now() where job_id=${id} and finished_at is null`
after `queue.ts:1134`.

Test: claim a routine tool job, force `lease_until` into the past, cancel
the routine run, claim again, and assert that no attempt of the job has
`finished_at is null`. To cover the interleaving, also run that claim
concurrently with the routine-run cancel.

## 5. Suspected (not confirmed)

1. **Binding migration ignores `waiting` jobs.** `workspaces/binding-migration.ts:231-234` moves queued and running jobs to the new release, and `244-246` cancels queued and running jobs on its uninstall. A `waiting` job keeps the old `release_digest`, or survives the uninstall with a live task. Its child then has an old release, which discovery skips (`0122…sql:16`). To confirm: check whether a legacy installation (the migration's input) can have a function with `uses: ['agent']`. If it can, a test can run `migrateExtensionBindings` with a waiting job.
2. **Erasure keeps `waiting` jobs and their tasks.** `privacy/extension-erasure.ts:58-62` moves waiting jobs to the new generation without cancelling their task, while running jobs are requeued because "a live run may hold content it read before erasure" (`63-67`). A waiting invocation's task may hold such content in its input. To confirm: ask the spec owner whether agent spec §9.2's "erasure reaches waiting runs" applies to extensions. If it does, add a test where the erased record is in the task's input.
3. **The bump with a cleanup generation and a waiting `disconnect` job.** `locks.ts:47-50` excludes `trigger_kind='disconnect'` in that mode, so a `disconnect` job in `waiting` keeps its old generation and its task. To confirm: check whether a disconnect hook may declare `uses: ['agent']` (the manifest schema did not forbid it in what I read).
4. Cosmetic, not a bug: two claim branches leave `lease_owner` or `run_until` set on a terminal job (`queue.ts:1084`, `1141`, `1194`). Every lease check also requires `status='running'`, so the leftovers are harmless.

## 6. Limits of the model

- Not modeled: partial release jobs and their deadline sweep, disconnect cleanup carried across generations (`locks.ts:22-41`), configure jobs and access approvals, the lane and slot limits (`queue.ts:1224-1233`), the quota, privacy erasure, binding migration and workspace deletion. Their transitions are in the table and were checked by reading the code only.
- Time is modeled as nondeterminism: lease expiry and `expires_at` can happen at any step. `run_until` is folded into the lease.
- With the reconnect fix but without the lock fix, the reconnect's UPDATE has the same snapshot gap as 3b. The model does not explore that combination, because it never lets a statement read an uncommitted value.
- There is no liveness check. "No stuck job" is checked as the safety property `NoStaleLiveJob`: a live job that discovery can never offer.

## 7. Case matrix

Step 3 of the skill: every state × every event that can touch a job. Line
numbers are this worktree on 2026-11-29 (after fixes 8–11), so they differ
from §2. `extensions/service.ts` was being edited at the same time; its numbers may drift by a few lines. Paths are under `packages/server/src/`.

States (columns): **Q** queued; **R** running with a live lease; **Rd**
running with a dead lease; **W** waiting on an agent task (change, job,
schedule, recordButton, install, uninstall, connect); **Wd** a waiting
`disconnect` hook (full cleanup or `{keep:'current'}` partial release);
**Wc** a waiting `configure` job; **K** a queued agent-result child (has
`agent_task_id`, `dedupe_key='agent-result:<task>'`); **T** terminal
(succeeded, failed, cancelled). A tool job never waits: the manifest forbids
`agent` on tools (`extension/src/index.ts:266-268`). Route and serverRoute
functions take no `uses` at all (`index.ts:1109`). Every other trigger kind may
declare `uses: ['agent']`. K behaves like Q unless noted.

Cell codes: → transition; = deliberate no-op or refusal; ✗ impossible;
**B1–B3** confirmed bug (below); **PD** needs a product decision.

| Event | Q | R / Rd | W | Wd | Wc | K | T |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Enqueue with the same dedupe key (`queue.ts:376-385`) | = returns it | = returns it | = returns it | = | = | = | = returns it (idempotent across statuses) |
| Change coalesce (`queue.ts:437-475`) | → merges (newest, attempt 0) | = new job (only Q merges) | = skipped by the WHERE (`441`): a new job queues and runs **before** K. **PD** | ✗ (member releases have no change triggers, `index.ts:822-824`) | ✗ | = never a target (`452`, fix 8) | = |
| Record button dedupe (`queue.ts:657-664`) | = shares | = shares | = shares | ✗ | ✗ | = shares | = new run |
| Claim (`queue.ts:1072-1290`) | → running or a cancel/fail branch, all close attempts (fix 11) | R: = `skip locked`/WHERE miss. Rd: → as Q, old attempt `expired` (`1239`) | = never offered or matched (`1081`) | = | = | → running; executor reads the answer (`worker/extensions.ts:180-191`) | = |
| Renew, complete, release (`withLease`, `queue.ts:1297-1330`) | ✗ (`status='running'`) | R: → (`1521-1560`). Rd: = `lease_expired` | = 409 | = | = | ✗ | = |
| Complete `{ wait }` (`queue.ts:1521-1530`) | ✗ | → W/Wd/Wc, attempt closed `succeeded/waiting`, fence+1 | ✗ | ✗ | ✗ | ✗ | ✗ |
| Expiry sweep (`worker/changes.ts:166-175`) | → failed `job_expired` | R: =. Rd: → failed | = not matched; bounded by the task's 1 h expiry (`queue.ts:1674`, `tasks.ts:395-404`) | = (same) | = (same) | → failed | = |
| Partial-release sweep (`lifecycle.ts:87-99`) | → failed past deadline | Rd: → failed | ✗ | = not matched (task bound applies) | ✗ | → failed | = |
| Retry API (`queue.ts:1840-1905`) | = 409 `run_not_failed` | = 409 | = 409 | = 409 | = 409 (configure never retried) | = 409 | failed: → queued; others = 409. A failed K retried after its task session was pruned (7 days, `agent-sessions/maintenance.ts:8`) runs without `agentResult`. **PD** |
| `cancelRuns` without cleanup gen: upgrade (`extensions/service.ts:1473`), commitAccess (`1855`), maintenance end of uninstall and configuring expiry (`queue.ts:933`, `950`) | → cancelled | → cancelled | → cancelled + task cancelled (`locks.ts:39-48`) | → cancelled `installation_disabled`, task cancelled, **no incident, no member cleanup**: **B1** (reached because `cleanupPending` skips Wd) | → cancelled + task | → cancelled (upgrade then re-queues preserved change jobs, `service.ts:1531-1536`) | = |
| `cancelRuns` with cleanup gen: disable/uninstall (`service.ts:2291`), enable (`2253`), settings (`2188`), workspace deletion (`workspace-deletion.ts:57`) | disconnect: → carried to the new gen; others → cancelled | same | → cancelled + task | **= untouched: old gen, task live. B1** | → cancelled + task | → cancelled | = |
| `failDisconnectCleanup` (`locks.ts:52-68`; from `service.ts:2326`, `queue.ts:949`, `1006`) | disconnect → failed + incident | same | ✗ (only disconnect) | **= untouched. B1** | ✗ | disconnect K → failed | = |
| Upgrade gate `cleanupPending` (`service.ts:169-175`) | disconnect blocks (409) | blocks | ✗ | **= does not block. B1** | ✗ | blocks | = |
| Configure cancel / new access (`service.ts:1935-1942`) | configure → cancelled | → cancelled | ✗ | ✗ | **= untouched, task live. B2** | configure K → cancelled | = |
| New configure request (`queue.ts:1035-1043`) | = reuses it | = reuses it | ✗ | ✗ | = ignored: a second configure job is queued. **B2** | = reuses it | = new job |
| Disconnect (`extension-runtime/connections.ts:18-27`) | → cancelled | → cancelled | → cancelled + task | = only if on a live connection; a Wd is on a disconnected one, so ✗ | ✗ (configure has no connection) | → cancelled | = |
| Reconnect (`extensions/connections.ts:615-629`) | → cancelled; partials `superseded` | → cancelled | → cancelled + task (fix 9) | partial: → cancelled + task. Full cleanup: ✗ (a disconnected connection can't reconnect, `441-475`) | ✗ | → cancelled | = |
| `failInstallation` connect branch (`lifecycle.ts:169-174`) | → cancelled | → cancelled (only the failing connect job can be running: the lane allows one, `queue.ts:1229-1233`, and setup children are not runnable while connecting, `149-163`) | = untouched. Not reachable: a waiting connect hook can't fail, and its K fails only after it succeeded | ✗ | ✗ | → cancelled | = |
| Privacy erasure, affected installation (`privacy/extension-erasure.ts:42-63`) | → new gen (install/connect → cancelled) | → queued new gen (install/connect → cancelled) | → new gen, stays waiting, task kept; **install/connect W: B3**; others **PD** | → new gen, stays waiting | → new gen | → new gen (install/connect K → cancelled) | = gen moved |
| Privacy erasure, input names an erased identity (`extension-erasure.ts:73-79`) | → cancelled, redacted | → cancelled | → cancelled; task left to run, grant lost, answer dropped (as for routines, agent spec §9.2) | same | same | → cancelled; the task's `answer` stays on `agent_tasks` until the 7-day session retention. **PD** | → cancelled, redacted |
| Binding migration (`workspaces/binding-migration.ts:227-247`) | → new release / cancelled | → queued / cancelled | = untouched. FINE: only pre-bindings installations of Tamloot, Granola and Gmail qualify, which predate agent tasks and declare no `agent` | ✗ | ✗ | = untouched (same reason) | = |
| Task completes (`agent-runtime/tasks.ts:291-358`) | ✗ | ✗ | → succeeded, K inserted at the parent's gen | → succeeded, K at the parent's (possibly stale) gen. **B1** | → succeeded, K inserted, but K can't save. **B2** | ✗ | = answer dropped |
| Task cancelled or expires (`tasks.ts:361-404`) | ✗ | ✗ | expiry → `completeTask(failed)` → K with the error. Cancel only follows the parent's cancel | same | same | ✗ | = |
| Retention (`worker/changes.ts:178`) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | → deleted after 30 days |

### Confirmed bugs

**B1. A `disconnect` hook that waits on an agent task escapes every cleanup rule.**
The manifest lets a disconnect hook declare `uses: ['agent']`
(`extension/src/index.ts:262-268`). `stageAgentTask` doesn't refuse cleanup
runs (`queue.ts:1640-1652`), although `checkpoint` and `getKv` do (`1703`,
`1911`). Every disconnect-specific statement lists only `queued, running`.

Trace (disable):
1. Member disconnect: D queued, trigger `disconnect`, gen G (`extension-runtime/connections.ts:38-41`).
2. D is claimed. It runs on the disconnected connection (`runnable`, `queue.ts:158-162`), stages a task (`1627`) and returns `{ wait }`. D becomes waiting (`1521-1530`).
3. An admin disables the installation: `transition` → `cancelRuns(tx,id,G+1)` (`service.ts:2291`). The carry step matches only `status in ('queued','running')` (`locks.ts:24`, `30`). The cancel step excludes `trigger_kind='disconnect'` (`locks.ts:38`, `43`). D stays waiting at gen G, and `cancelJobTasks` never sees it. Generation → G+1.
4. The task's grant holds, because turn admission checks only `j.status='waiting'` (`agent-runtime/turns.ts:339-341`). It writes as the installation's actor with its granted scopes (`agent-runtime/access.ts:181-227`), and nothing checks the installation's state.
5. The task ends. `completeTask` sets D succeeded and inserts K at gen G (`tasks.ts:334-350`). Discovery never offers K, because its gen is stale. The sweep fails K `job_expired` at ≥1 h (`worker/changes.ts:166`). `failInstallation` returns early on the generation mismatch, and no incident is recorded and no member cleanup runs.

The same gap shows up elsewhere:
- **Uninstall.** `cancelRuns` with a cleanup gen (`service.ts:2291`, `workspace-deletion.ts:57`), then `failDisconnectCleanup` (`locks.ts:58`, from `service.ts:2326` and `queue.ts:1006`) skips Wd. The installation becomes `uninstalled` with the task still live.
- **Upgrade.** `cleanupPending` (`service.ts:172-173`) and `retainer_partial_release_blocking` (`drizzle/0113…sql:15-20`) don't block on Wd. The upgrade's `cancelRuns` then cancels the cleanup as `installation_disabled`, with no incident (`recordCleanupFailure`) and no `finishMemberCleanup`. A queued D gets a 409 `cleanup_pending` instead.

Impact: after a disable, uninstall or workspace deletion, an agent task keeps
the installation's write access for up to an hour. A cleanup obligation is
dropped silently. An orphan job is left at a stale generation.

Minimal fix: refuse agent tasks for cleanup runs, as their other runtime
calls already are. In `stageAgentTask`, throw
`403 forbidden` when `['uninstall','disconnect'].includes(job.trigger_kind)`,
and reject `uses: ['agent']` on disconnect hooks in `checkManifest`
(`index.ts:1106-1110`). The alternative keeps the feature: add `'waiting'` to
the carry (keeping the status), to `failDisconnectCleanup` (with
`cancelJobTasks`), and to `cleanupPending` and `retainer_partial_release_blocking`.

Test (`test/api/member-oauth-connections.test.ts` fixture plus the
`agent-tasks.test.ts` helpers): use a member release whose disconnect hook
declares `uses: ['agent']`. Disconnect through `DELETE /v1/extensions/:id/connections/:cid`,
claim D, stage through `POST /v1/extensions/:id/runtime/agent-tasks` with the
run token, `complete(job, {status:'succeeded', wait})`, then `POST …/disable`.
Assert that no `extension_jobs` row has `status in ('queued','running','waiting')`
and `generation <> installation.generation`, and that the task is `cancelled`.
With the refusal fix, assert that staging returns 403. This fails today: D is
`waiting` and the task is `queued`.

**B2. A `configure` function that uses the agent can't deliver its answer, and cancelling it leaves the task running.**
The suggestions slot is keyed to the parent job (`queue.ts:1065-1068`). The
agent-result child K has a new id (`tasks.ts:340-350`). Its save matches
`job_id=${run.jobId}` (`extensions/suggestions.ts:162-165`), so it fails with
409 `stale_suggestions`. The claim's slot reset (`queue.ts:1253-1254`) also
misses K.

- While the parent waits, the status query maps `waiting` to `failed` (`service.ts:345`, `370`).
- After the task ends, the parent is `succeeded`, so the status reads `ready`, with empty suggestions.
- `clearConfigure` (cancel, or new access, `service.ts:1935-1942`) and `enqueueConfigure`'s pending check (`queue.ts:1035-1037`) list only `queued, running`. Cancel leaves Wc waiting with a live task (spec §9.2: "Cancelling a waiting invocation cancels its task"), and a new request queues competing work.

Fix: forbid `uses: ['agent']` on configure, as for tools (`index.ts:266`). To
keep the feature instead: in `completeTask`, repoint
`extension_suggestions.job_id` to K; add `'waiting'` to `clearConfigure`
(`returning id` + `cancelJobTasks`) and to the pending check; map `waiting`
to `running` in the status.

Test: a release whose configure declares `uses: ['agent']`. `POST …/configure`,
claim, stage, complete with `wait`, `completeTask(completed)`. Claim K, save
suggestions with K's run token, and expect 200 (today: 409). Second case:
`DELETE …/configure` while waiting, and expect the task to be `cancelled`.

**B3. Privacy erasure keeps a waiting install or connect job that it would cancel if it were queued or running.**
`extension-erasure.ts:59` cancels `trigger_kind in ('install','connect') and status in ('queued','running')` ("a setup run must be retried", `57`). It also resets `connecting` connections with `generation+1` and `setup_failed` (`55-56`). A waiting install or connect job is moved to the new generation and stays waiting, so its task keeps its grant (`turns.ts:339-341`).

When the task ends, a connect K carries the bumped-away connection
generation. Discovery skips it until it expires (`job_expired`), and
`failInstallation` returns early (`lifecycle.ts:168`). An install K at the new
generation is not runnable in `setup_failed` (`queue.ts:1127`), so it sits
queued until it expires.

Impact (low): the agent task keeps writing for a setup that erasure reset, and
the queue holds a live orphan for up to its expiry.

Fix: make the line-59 condition `status in ('queued','running','waiting')`,
return the cancelled ids, and `cancelJobTasks` them.

Test: a source release whose install (or member connect) hook uses the
agent. Bring it to waiting, `forget` a bound source item through the privacy
route, and assert the job is `cancelled` and its task `cancelled`.

### Needs a product decision

1. **A change that arrives while an earlier change waits.** It doesn't coalesce (`queue.ts:441`). It runs before the waiting job's child K, which then applies an answer computed from older data. A delete followed by K runs the update after the delete, which the coalescing comment (`queue.ts:409-412`) says must not happen. Spec §9.2 says changes "coalesce into the next run after it", but doesn't say where K runs relative to them.
2. **Retrying a failed K after its task session was pruned** (7 days). It silently runs as a fresh invocation.
3. **Erasure and waiting jobs.** Erasure keeps unrelated waiting jobs and their tasks (§5 suspected 2). A cancelled K's agent answer stays in `agent_tasks.answer` until the session retention, although the schema comment says the answer goes "once it reaches its caller" (`db/schema.ts:3788`).
4. **Children skip the quota.** The agent-result child insert skips the queue quota (`tasks.ts:340`), and waiting jobs don't count toward it (`queue.ts:386-389`).

### Fine (deliberate)

- **Waiting has no expiry of its own.** It is bounded by the task's 1-hour expiry, which ends in `completeTask(failed)` and a K that carries the error.
- **The erasure redaction cancels waiting jobs but leaves their tasks.** The task loses its grant and its answer is dropped, as agent spec §9.2 says for routines.
- **Dedupe returns terminal jobs.** That is idempotency.
- **Binding migration ignores W** (§5 suspected 1). No qualifying installation can have an agent function.
- **§5 suspected 3** is now confirmed as B1.

### Verification note (lead)

- B1 and B2 are fixed by refusing agent tasks from `configure`, `uninstall`
  and `disconnect` runs in `stageAgentTask` (a runtime refusal; the manifest
  schema in the MIT package is unchanged).
- B3 is not changed: `forget` leaving agent tasks alone is deliberate (agent
  spec §5.4, enforced by the layer check: the core never imports
  agent-runtime). A cancelled parent ends the task's grant and drops its
  answer. Whether erasure should also cancel `waiting` install/connect jobs
  is left as a product question.
