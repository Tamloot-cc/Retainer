# Routines: state machine audit (TLA+)

The machines: `routines.status` (with `next_fire_at`, `feed_position`),
`routine_versions.state`, `routine_runs.status` (a queue with lease, fence and
attempts) and `routine_run_results.state`, plus the `agent_tasks` row a waiting
run parks on. Schema: `packages/server/src/db/schema.ts:3297-3560`. Every
transaction is READ COMMITTED (`db/tx.ts:30`, no isolation override).

Paths below are relative to `packages/server/src/`.

## Files

| File | What it models | Result |
| --- | --- | --- |
| `RoutineLifecycle.tla` + `.cfg` | Enqueue (matcher, schedule, manual, release), claim, the runner (park on an agent task, complete, crash, lease expiry), admin pause and archive statement by statement, approve, reject, resume, `completeTask`, waiting-run expiry. 2 runs, 1 record, 2 versions, 2 attempts | **Fails `NoDeadlock`** (bug 1) |
| `RoutineLifecycleFixed.cfg` | Same, `FixLockOrder = TRUE` | Passes: 1,555,188 distinct states, depth 46 |
| `RoutineErase.tla` + `.cfg` | `forget` against `modelResult` (and `poll`/dry-run `reported`, which have the same shape) and `complete()` | **Fails `NoResultSurvivesForget` and `NoOutputSurvivesForget`** (bug 2) |
| `RoutineEraseFixPrivacy.cfg`, `RoutineEraseFixReorder.cfg` | The two candidate fixes | Both pass |
| `RoutineSchedule.tla` + `.cfg` | `fireSchedule`, pause/resume, `setTimeZone` | Fails `NoLostTick` (suspected S1); `NoDoubleFire` holds |
| `RoutineScheduleFixed.cfg` | `setTimeZone` keeps a due, unfired tick | Passes |

Run from the worktree root:

```
scripts/tlc.sh docs/tla/routines/RoutineLifecycle.tla                 # bug 1
scripts/tlc.sh docs/tla/routines/RoutineLifecycle.tla -config RoutineLifecycleFixed.cfg
scripts/tlc.sh docs/tla/routines/RoutineErase.tla                     # bug 2
scripts/tlc.sh docs/tla/routines/RoutineErase.tla -config RoutineEraseFixReorder.cfg
scripts/tlc.sh docs/tla/routines/RoutineErase.tla -config RoutineEraseFixPrivacy.cfg
scripts/tlc.sh docs/tla/routines/RoutineSchedule.tla                  # S1
```

(A trailing `-config` overrides the script's default one.)

## Transition tables

The guard is the WHERE clause, or the check made under the lock that comes
before the write. "Locked" means the row was read `for update` / `for no key
update` in the same transaction.

### `routines.status`

| From (guard) | To | Actor | Where |
| --- | --- | --- | --- |
| (insert) | `draft` | propose | `routines/service.ts:922-926` |
| any but `archived` (locked, checked) | `active`, cursor and `next_fire_at` from now | approve → `activate` | `service.ts:514-518`, `:616-632` |
| `paused`, `needs_attention` (locked, not `check_failed`/`tool_changed`) | `active` | resume | `service.ts:673-691` |
| `active` (locked) | `paused` | admin pause | `service.ts:654-658` → `routines/runs.ts:61-65` |
| `active` [and `active_version_id = v`] | `needs_attention` | `pauseRoutine` from the matcher (`matcher.ts:226`, `:285`, `:291`), `fireTick` (`:368`, `:382`, `:398`, `:426`), claim (`worker/routines.ts:190`, `:232`), complete (`:422`, `:429`), an effect's `tool_changed` (`routines/runtime.ts:448`) | `runs.ts:61-65` |
| **any (no guard)** | `archived`, `next_fire_at`/`feed_position` null | archive | `service.ts:701-702` |

`next_fire_at`: set by `activate` (`service.ts:629`), advanced by
`fireSchedule` under `for no key update skip locked` (`matcher.ts:331-345`),
nulled for a non-schedule manifest (`:338`) and by archive, and **overwritten
without a status or due guard** by `setTimeZone` (`service.ts:894-899`, S1).
`archived` is never left: approve, resume, `insertProposal` and `pauseRoutine`
all refuse or skip it (checked by `ArchivedStays`).

### `routine_versions.state`

| From (guard) | To | Actor | Where |
| --- | --- | --- | --- |
| (insert, number = max+1 under the routine lock) | `proposed` | propose | `service.ts:917-936` |
| `proposed`, or the active version (copied first, `:590-605`) | `approved` | approve (routine and version locked) | `service.ts:569-572` |
| `approved` | `superseded` | approve | `service.ts:564` |
| `proposed` and older than the approved one | `superseded` | approve | `service.ts:567-568` |
| `proposed` | `rejected` | reject | `service.ts:641-643` |

Approve and reject serialize on the version row (`service.ts:521` `for update
of v`; reject's UPDATE re-checks `state='proposed'`).

### `routine_runs.status`

| From (guard) | To | Actor | Where |
| --- | --- | --- | --- |
| (insert) | `queued` / `held` | `queueRun` (`runs.ts:32-45`) from the matcher (`matcher.ts:294`), `fireTick` (`:412`), manual (`service.ts:810`), test (`:772`), validate, preview, approve's recheck | every `mode='run'` caller holds the routine row |
| `queued` and due, or `running` with lease past (run `for update skip locked`, routine locked) | `running`, fence+1, attempt+1 | claim | `worker/routines.ts:143-153`, `:294-302` |
| same | `expired` / `failed` (`retry_exhausted`) / `discarded` (`archived`, `new_version` at attempt 0) / `stopped` (attempt>0, routine not active) / `held` (attempt 0, not active, or `tool_changed`) / `failed` (`check_failed`) / `skipped` | claim | `:155-179`, `:189-203`, `:230`, `:239-271` |
| `running` and fence matches (locked) | `succeeded`, `failed`, `skipped`, a stop code's status, or `queued` (retry) | `complete()` | `:367-416` |
| `running` and fence matches | `waiting`, fence+1 | `ai.agent` park | `routines/runtime.ts:836-837` |
| `running` and fence matches | `diverged` | an effect | `runtime.ts:458-466` |
| `waiting` (results row `started` and run `waiting` in the snapshot) | `queued`, attempt=1 | `completeTask` | `agent-runtime/tasks.ts:279-290` |
| `waiting`, `expires_at` past | `expired`, fence+1 | `expireTasks` | `tasks.ts:380-389` |
| `queued`, attempt 0 | `held` | `pauseRoutine` | `runs.ts:67-68` |
| `running`, `waiting`, or `queued` with attempt>0 | `stopped`, fence+1 | `pauseRoutine` | `runs.ts:69-76` |
| `queued`, `held` | `discarded` | archive | `service.ts:704-705` |
| `running`, `waiting` | `stopped`, fence+1 | archive | `service.ts:706-710` |
| `queued`, `held`, attempt 0 | `discarded` (`new_version`) | approve | `service.ts:607-613` |
| `held` (routine locked and active, for `run`) | `queued` / `discarded` | release held | `service.ts:727-741` |
| `queued`/`held` attempt 0 on a merged-away record already covered on the survivor | `discarded` (`merged`) | merge | `routine-runtime/merge.ts:18-23` |
| `running`, `waiting`, or `queued`/`held` with a trigger snapshot or results | `erased`, fence+1 | `forget` | `routine-runtime/admission.ts:121-124` |
| finished > 30 days | deleted | retention | `worker/routines.ts:513-514` |

No write moves a run out of a terminal status. `end()` (`worker/routines.ts:121-124`)
has only an id guard, but every call is on the row the claim holds `for update`
with status `queued` or `running` (checked by `TerminalStays`).

### `routine_run_results.state`

| From (guard) | To | Actor | Where |
| --- | --- | --- | --- |
| no row, next position (run locked `for update`) | `started` (model, tool, agent), `done` (a write, in the write's transaction), `reported` (dry/check, test `send`) | effects | `runtime.ts:522`, `:557`, `:679`, `:722`, `:830`, `:888` |
| no row, next position | `failed` (a refusal) | `recordRefusal` | `runtime.ts:483-497` |
| `started` (row `for update`) | `done` / `failed` | `modelResult`, `modelFailed`, `poll` | `runtime.ts:924-931`, `:948-953`, `:972-990` |
| `started`, and the run `waiting` | `done` / `failed` | `completeTask` | `tasks.ts:279-286` |
| any | `result` set to null (state kept) | `forget`, retention, unused agent answers | `admission.ts:118-119`, `worker/routines.ts:503-504`, `:407-409` |

`record()` upserts with `on conflict ... do update set state=excluded.state`
(`runtime.ts:392-399`) and no state guard. It is safe: every caller holds the
run row `for update` and `recorded()` (`:340-376`) has already returned for a
`done`, `reported` or `failed` row, so only an empty or `started` position is
ever overwritten. `AnswerOnce` checks that an agent answer is stored once.

## What the models check, and what holds

With the fixes for bug 1 applied, TLC checks every interleaving of the modelled
actors, and these invariants hold:

- **A paused or archived routine never starts a run** (`NoStartWhileInactive`).
  Claim holds the routine row and re-checks it (`worker/routines.ts:143-176`).
  That check is defence in depth: pause and archive already move every
  unstarted run to `held`/`stopped`/`discarded`, and every enqueuer requires
  `active` under the same lock. Removing the claim's check alone keeps the
  invariant; removing it and pause's hold together breaks it, so the
  invariant is not vacuous.
- **A run never starts on a superseded version** (`NoStartOnSupersededVersion`,
  attempt 0). Runs already started finish on their own version, including a
  waiting run resumed after approval (attempt set to 1), as spec §5.3 says.
- **At most one running/waiting run per (routine, record)**
  (`OneActivePerRecord`). Every promotion to `running` is a claim under the
  routine row lock, and parking keeps the slot.
- **The active version is approved** (`ActiveVersionApproved`).
- **Terminal states are never left; `archived` is never left**
  (`TerminalStays`, `ArchivedStays`).
- **A schedule tick never fires twice** (`NoDoubleFire`: the firing PK and the
  `skip locked` row lock).

## CONFIRMED bugs

### 1. Pausing or archiving deadlocks with an agent task finishing

**Trace** (`RoutineLifecycle.cfg`, 9 steps):

1. A run parks on an agent task: `status='waiting'`, its `ai.agent` result
   `started` (`runtime.ts:830-837`).
2. The task ends: `closeTurn` → `completeTask` locks the task row,
   `select * from agent_tasks ... for update` (`agent-runtime/tasks.ts:271`).
3. `completeTask` updates the result row `from routine_runs r where
   r.status='waiting'` (`tasks.ts:279-286`). An `UPDATE ... FROM` does not lock
   the `routine_runs` row, so nothing orders this against the pause.
4. An admin pauses (`service.ts:654`, `runs.ts:61-68`). `pauseRoutine` marks
   the waiting run `stopped` and so **locks the run row** (`runs.ts:69-76`).
5. `pauseRoutine` → `cancelRunTasks` reads the task as still running from its
   snapshot (`tasks.ts:350-351`), and `cancelTask` UPDATEs it
   (`tasks.ts:339`): **it waits for the task row** that step 2 holds.
6. `completeTask` UPDATEs the run, `where status='waiting'` (`tasks.ts:289`):
   **it waits for the run row** that step 4 holds.

Each transaction waits for the other. Postgres aborts one with `40P01`. Both
lock orders are fixed in code: `completeTask` locks task, then run, and every
`pauseRoutine` caller and archive lock run, then task.

**Impact.** No row is left inconsistent, because the victim rolls back, but:
- if the pause loses, the admin's pause, or an archive, returns a 500
  (`service.tx` does not retry deadlocks) and the routine stays active;
- the same happens to every internal `pauseRoutine` caller: the matcher's
  backlog pause (the dispatch fails and is retried next tick), the claim's
  `tool_changed` pause, and `complete()`'s `failing`/`check_failed` pause.
  When `complete()` is the victim, the run's outcome is lost and the run
  stays `running` until its lease expires, then retries;
- if `closeTurn` loses, the agent's close call fails.

The window is the time between the task's `for update` and its commit, which
lasts until a pause. It is narrow, but nothing prevents it, and it gets more
likely when a routine with many waiting runs is paused or archived.

**Fix.** Take the locks in the order everyone else uses. In `completeTask`,
when `task.caller_kind === 'routine'`, first read the task's `routine_run_id`
without a lock (the first select at `tasks.ts:266-267` can return it), lock
the run with `select 1 from routine_runs where id=$1 for update`, then lock
the task. `RoutineLifecycleFixed.cfg` models exactly this, and every invariant
holds over 1.55M states. A smaller alternative is to make `cancelRunTasks`
use `for update skip locked`, but that leaves an open task on a stopped run
until `completeTask` drops it, so prefer the lock order.

**Concurrent integration test.** Park a run on an agent task (an `ai.agent`
effect), with its task `running`. Connection A: `begin`, then
`select * from agent_tasks where session_id=$task for update`, then the
results UPDATE from `tasks.ts:279-286`. Start `service.pause(admin, routine)`
on connection B without awaiting it; poll `pg_stat_activity` until B shows
`wait_event_type='Lock'`. Then, on A, run
`update routine_runs set status='queued' ... where id=$run and status='waiting'`.
Today one of them fails with `40P01`. After the fix, B blocks until A commits,
then stops the run. Assert that both settle and the run ends `stopped` or
`queued`. Repeat with `archive`.

### 2. `forget` can leave copied content behind: a model or tool result, or a run's output

Spec §6.6 and `ARCHITECTURE.md` §2.1 say `forget` deletes every stored tool
and model result and every run's output in the workspace, "in the same
deletion". `eraseRoutineContent` runs three statements in order:
1. clear results (`admission.ts:118-119`);
2. clear output (`:120`);
3. fence in-flight runs (`:121-124`).

The paths that store content take **no privacy lock**. `modelResult`
(`runtime.ts:916-934`), `modelFailed` (`:942-955`), `poll` (`:962-996`), the
dry/check run's `reported` record (`:504-527`) and `complete()`
(`worker/routines.ts:365-416`) take only `lockSchemaShared`, which `forget`
also takes in shared mode, or nothing. So the only thing ordering them
against `forget` is the run's row lock, and `forget` takes that lock last.

**Trace A, a model result** (`RoutineErase.cfg`, 11 steps):

1. The run is `running`, with an `ai.generate` effect recorded as `started`,
   `result` null (`runtime.ts:888`).
2. The runner posts the model's answer: `modelResult` admits with
   `select ... for share of r` (`admission.ts:61-68`), locks the result row
   (`runtime.ts:923-924`) and writes `state='done', result=<answer>`
   (`:931`). It has not committed yet.
3. `forget` (privacy lock held exclusively, `records/service.ts:821-822`)
   reaches statement 1, `update routine_run_results set result=null where
   result is not null` (`admission.ts:118-119`). The committed row's `result`
   is still null, so the row is skipped without waiting.
4. `modelResult` commits.
5. `forget` reaches statement 3 (`admission.ts:121-124`), which finds the run
   no longer locked. The run ends `erased`, its fence advanced. `forget`
   commits.

**Result:** the run is `erased`, but its result row still holds the model's
answer, which was computed from content the code read before the erasure.
It stays until retention, 7 days after the run ends (`worker/routines.ts:503`),
and run history shows results while they are kept (`service.ts:1182`). If
statement 3 runs before step 4, it simply waits for the share lock, with the
same outcome. `poll` copies a tool job's output into the result the same way
(`runtime.ts:982`): it reads the job before forget's job redaction
(`admission.ts:127-132`) commits. A dry run's `reported` call stores the
call's arguments (`runtime.ts:522-526`) the same way.

**Trace B, a run's output** (`NoOutputSurvivesForget`): `complete()` locks the
run `for update` (`worker/routines.ts:378`). `forget`'s statement 2 skips the
run, because its committed `output` is null. `complete()` writes
`status='succeeded', output=<outcome>` (`:414-416`) and commits, and
statement 3 then finds the run finished. The outcome carries the routine's
`result` and `logs` (`packages/runner/src/routine.ts:739-751`), which can
copy record content, and it survives `forget`.

**Impact.** A privacy guarantee is broken: content derived from a forgotten
record survives `forget` in `routine_run_results.result` or
`routine_runs.output`, readable in run history for up to 7 days. The window
is a model or tool call, or a run's end, landing during a `forget`.
`forget` is rare, but this is exactly the case §11.2 "forget during a run"
promises.

**Fix**, either one, both checked by TLC:

- **Reorder** `eraseRoutineContent`: fence the runs (`:121-124`) first, then
  clear results and output (`:118-120`), then the rest
  (`RoutineEraseFixReorder.cfg`). A writer that admitted first makes the
  fence statement wait, so the clearing statements, which come later, see
  its commit. A writer that comes later is refused, because the run is
  `erased`. This is the smallest change.
- **Privacy lock**: take `lockPrivacyShared` (before the schema lock) in
  `modelResult`, `modelFailed`, `poll`, the non-write branch of `numbered`
  and `complete()`, as `claim` (`worker/routines.ts:141`) and `completeTask`
  (`tasks.ts:269`) already do (`RoutineEraseFixPrivacy.cfg`). This matches
  `ARCHITECTURE.md`'s rule that the privacy lock orders `forget` against
  every other write.

**Concurrent integration test.** Start a run with an `ai.generate` effect
recorded as `started`. Connection A: `begin`, `lockSchemaShared`,
`select ... from routine_runs r where r.id=$run for share of r`,
`select * from routine_run_results where run_id=$run and position=1 for update`,
`update routine_run_results set state='done', result='{"secret":1}'`; do not
commit. Start `forget` on a record on connection B; wait until
`pg_stat_activity` shows B waiting on a lock, which is statement 3. Commit A,
await B. Assert the result is null: today it is `{"secret":1}`. Variant: on
A, lock the run `for update` and write `status='succeeded',
output='{"outcome":"succeeded","result":"secret"}'` the way `complete()`
does, then assert the output is null. Better, drive the real
`RoutineRuntime.modelResult` and `RoutineExecutor.complete` with a
`pg_advisory_lock` hook, or hold their transaction by locking a row they read.

## SUSPECTED (real interleaving, unclear whether it is a bug)

### S1. Changing the workspace time zone drops a due tick that has not fired yet

`setTimeZone` (`service.ts:889-903`) selects the active schedule routines
without a lock, then sets each one's `next_fire_at` to the next occurrence
after now, guarded only by the id. If a tick is already due
(`next_fire_at <= now`) but the maintenance pass has not fired it (it runs on
an interval, and `fireSchedule` skips a row locked by `setTimeZone`,
`matcher.ts:334`), the tick is overwritten and never fires. TLC reaches this
in 4 steps (`RoutineSchedule.cfg`). The spec says nothing about time zone
changes and missed ticks. Only resuming is said to skip past due times
(§5.3). **What would confirm it:** a product decision that a tick due before
the change must still fire. Then keep `next_fire_at` when it is `<= now`
(`RoutineScheduleFixed.cfg` passes), and test it by setting
`next_fire_at = now() - 1s`, calling `setTimeZone`, then `maintain()`, and
asserting one run for that due time. The same UPDATE also writes
`next_fire_at` on a routine paused or archived between the select and the
update. That is harmless: firing requires `active`, and resume resets it.

### S2. A test run can start on an archived routine

`test()` (`service.ts:751-786`) does not check the routine's status, and the
claim (`worker/routines.ts:164`) and `admitRoutine` (`admission.ts:76`) check
routine status only for `mode='run'`. So an admin can test an archived
routine, with real writes. A test inserted while an archive is in progress
also survives the archive's discard: `test()` does not lock the routine
row, and the run's foreign key takes only `KEY SHARE`, which does not
conflict with archive's UPDATE. **What would confirm it:** the spec saying
an archived routine is inert to tests too. Then add the `archived` check
under `for no key update` in `test()`.

### S3. A resumed agent wait resets the retry budget

`completeTask` sets `attempt = 1` when it requeues a waiting run
(`tasks.ts:289`), whatever attempt the run was on. A run that retried, then
parked, gets `ROUTINE_LIMITS.attempts` fresh attempts after each answer. It
is bounded by the agent-task cap per run and the 24-hour expiry. **What would
confirm it:** the spec meaning the attempts limit to cover a run's whole
life. Then keep the attempt count, or reset it to `max(attempt, 1)`
deliberately.

## Modelling notes (steps checked and ruled out)

- TLC's first counterexample was `completeTask` deadlocking with
  `expireTasks`' run expiry. That cannot happen. A task's `expires_at` is
  the run's expiry less `TASK_EXPIRY_MARGIN_MS` (`runtime.ts:798`,
  `tasks.ts:25`), and `expireTasks` ends expired tasks through
  `completeTask` (`tasks.ts:371-379`) before it expires runs (`:380`). So it
  queues behind the task lock while holding nothing. The model now requires
  the task to be no longer open before that step.
- An earlier invariant, "a run in flight at `forget` ends `erased`", failed
  with the reorder fix, because `complete()` committed `succeeded` before
  the fence. That is the serial order complete-then-forget, so the
  invariant was too strong. It is now `NoRunningAfterForget`.
- The model leaves out these actors, and why:
  - Zombie runners (two attempts' runners alive at once): every runner
    write re-checks the fence under the run's row lock.
  - Merges: `merge.ts` moves `record_id` only, and the unique index and
    `retainer_routine_record_busy` cover the merged-away record.
  - The matcher's coalescing: it runs under the routine lock, as the claim
    does.
  - `relative` triggers: not implemented.
  - Concurrent effects of one run: the SDK issues them one at a time,
    spec §6.2.

## Case matrix

Step 3 of the audit: every state × every event, filled from the code as of
this PR (paths relative to `packages/server/src/`, line numbers current at
the time of writing). **T** = transition, **R** = deliberate refusal or
no-op, **—** = impossible (reason given), **?** = finding, classified below.

### `routines.status`

| Event ↓ / state → | `draft` | `active` | `paused` | `needs_attention` | `archived` |
| --- | --- | --- | --- | --- | --- |
| propose a version (`insertProposal`, `service.ts:916-921`) | R: new version | R: new version | R: new version | R: new version | R 409 `routine_archived` |
| approve (`service.ts:509-576`) | T → `active` (`activate` `:627`) | T → `active`, unstarted runs discarded `:607-613`, cursor to head | T → `active` (P5) | T → `active` (the repair path) | R 409 `:517` |
| reject (`:634-647`) | version only | version only | version only | version only | version only (allowed, harmless) |
| pause (`:649-662`) | R no-op `:657` | T → `paused` (`runs.ts:61-84`) | R no-op | R no-op (stays `needs_attention`) | R no-op |
| internal `pauseRoutine` (matcher, tick, claim, complete, effect) | R (guard `status='active'`, `runs.ts:63`) | T → `needs_attention` | R | R | R |
| resume (`:668-695`) | R 409 `not_paused` | R 409 | T → `active` from head | T → `active`, or R 409 `approval_required` for `check_failed`/`tool_changed` `:682` | R 409 |
| archive (`:697-718`, no status guard) | T | T | T | T | T (idempotent; nothing left to stop) |
| unarchive | — no route; `ArchivedStays` | — | — | — | — |
| change match (`matcher.ts:155`, `:201`) | — not scanned | T queue/coalesce/hold | — not scanned (§6.1) | — not scanned | — |
| cron fire (`matcher.ts:334`) | — | T | — not due (`status='active'` in `retainer_routine_schedules_due`) | — | — |
| run now (`service.ts:841`) | R 404 (no active version) | T `fireTick` | R 409 `routine_paused` | R 409 | R 409 |
| manual run (`:797-799`) | R 404 | T | R 409 | R 409 | R 409 |
| test (`:751-786`, no status check) | T queue test | T | T (testing a repair: fine) | T | **? S2** |
| release held: run / discard (`:721-745`) | R 409 / no rows | T / T | R 409 / T | R 409 / T | R 409 / no rows (archive discarded them) |
| `setTimeZone` (`:889-902`) | R skipped | T `next_fire_at` (**? S1**) | R skipped; resume recomputes | R skipped | R skipped |
| workspace deletion scheduled | discovery functions join `w.deletion_scheduled_at is null`; `admitRoutine` refuses (`admission.ts:69`) | same | same | same | same |

### `routine_runs.status` (rows are statuses; `run` mode unless noted)

Columns, part 1 (start and finish of an attempt):

| State | claim (`worker/routines.ts:139-317`) | effect / park / diverge (`routines/runtime.ts`) | `complete()` (`worker/routines.ts:365-433`) | lease expiry | `completeTask` (`agent-runtime/tasks.ts:291-358`) | `expireTasks` (`tasks.ts:393-417`) |
| --- | --- | --- | --- | --- | --- | --- |
| `queued` a0 | T → `running`/`expired`/`discarded`/`held`/`failed`/`skipped` (`:155-302`) | — no token yet | — fence mismatch `:379` | — no lease | — no task | — |
| `queued` a>0 | T (no version/`if`/oncePerRecord recheck, `:177`, `:243`, `:254`); a≥3 → `failed retry_exhausted` `:159` (**? B1**) | — | — | — | — | — |
| `held` | — not selected `:151` | — | — | — | — | — |
| `running` | R while leased (`skip locked`, `lease_until<=now`); T re-claim after lease, a+1 | T `waiting` `:836`, `diverged` `:462`, `tool_changed` → pause `:436-451` | T terminal or `queued` retry `:399-416` | → re-claim (row above) | R: no task open while running (a task only exists between park and its end) | — `status='waiting'` only |
| `waiting` | — not selected | R: fenced, `admitRoutine` refuses | R `:379` (runner returns after parking) | — no lease (§9.2) | T → `queued`, `attempt=1` `:311-314` (**? S3**) | T → `expired`, task cancelled `:406-416` |
| test / dry / check | same as `run` minus the routine checks (`:164`, `admission.ts:76`) | same; dry/check `reported` | same; no failure count `:417` | same | same | same |
| terminal (`succeeded`…`discarded`) | — not selected | R refused (`admission.ts:70-74`) | R `:379` | — | R: result update needs `r.status='waiting'` `tasks.ts:309` | — |

Columns, part 2 (control and data events):

| State | pause (`runs.ts:61-84`) | archive (`service.ts:704-715`) | approve (`:607-613`) | resume / release held | merge (`routine-runtime/merge.ts`) | record deleted | `forget` (`admission.ts:117-136`) | retention (`worker/routines.ts:495-522`) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `queued` a0 | T → `held` | T → `discarded` | T → `discarded new_version` | — | T moved, or `discarded merged` `:18-25` | claim → `skipped record_gone` `:239`, `:262` | R kept (no snapshot, no results) | — unfinished |
| `queued` a>0 | T → `stopped`, fenced | T → `discarded` (**? P6**) | R kept, finishes on its version (§5.3) | — | T moved `:24-25` | claim → `skipped record_gone` (P7) | T → `erased` (snapshot) | — |
| `held` | R already held | T → `discarded` | T → `discarded` | release run: T → `queued` (needs `active`), discard: T → `discarded` | T moved / `discarded merged` | release → claim → `skipped` | R kept | — unfinished; waits for an admin indefinitely (spec §6.5) |
| `running` | T → `stopped`, fenced, tasks cancelled | T → `stopped`, fenced | R finishes on its version | — | T moved unless survivor busy `:29-32` | R status unchanged; the code finds the record gone | T → `erased`, fenced first | — |
| `waiting` | T → `stopped`, task cancelled `runs.ts:78` | T → `stopped`, task cancelled `:711`; racing `completeTask` it ends `queued`, then claim → `discarded archived` (P6) | R kept; resumes at a1 on its version | — | T moved | resumed claim → `skipped record_gone` | T → `erased`; task left open by design (agent spec §9.2, its grant then fails `agent-runtime/turns.ts:333-343`) | — |
| test runs | R not touched (`mode='run'`) | T (no mode filter) | R | — | R (`mode='run'` only) | same as run | T | — |
| terminal | R (guards) | R | R | R | R | R | R; results/output cleared | T clear results/output at 7 d, delete at 30 d (every terminal write sets `finished_at`) |

Workspace deletion: `retainer_routine_runs_due` skips the workspace; a
running run's next effect is refused `lease_expired` and `complete()`
requeues it (`:391-392`), where it waits for a restore or the purge. Fine.

### `routine_versions.state`

| State | approve | reject | propose newer | test | archive routine |
| --- | --- | --- | --- | --- | --- |
| `proposed` | T `approved`; older proposals `superseded` | T `rejected` | R stays open | T allowed | R stays `proposed` (cosmetic: counted as a proposal) |
| `approved` (active) | T: copied, the copy approved, this one `superseded` (re-approval after `tool_changed`) | R 404 | R | T | R |
| `superseded`, `rejected` | R 409 `not_a_proposal` | R 404 | R | T allowed (P8) | R |

### Agent task of a routine run

| Task state | run paused / archived | run erased | run expired (sweep) | run diverged / claim-ended | task expiry / deliveries used up | answer |
| --- | --- | --- | --- | --- | --- | --- |
| `queued`/`running` | T `cancelled` (`cancelRunTasks`) | R left open by design; grant refused, answer dropped | T `cancelled run_expired` | — the run is `waiting`, never `running`, while a task is open | T `failed timed_out` → run requeued | T `completed` → run requeued |
| ended | R | R | R | R | R | R `tasks.ts:295` |

### Findings

**B1. CONFIRMED (low): a run that exhausts its retries in the claim does
not count towards the "keeps failing" pause.** Spec §6.2: "After repeated
failed runs the routine pauses and is marked needs attention."
`complete()` counts every `failed` run (`worker/routines.ts:425-429`). But
when the third attempt's runner dies without reporting (worker crash or
restart, a Lambda killed at its timeout, `complete()` itself failing), the
lease expires and the next claim ends the run `failed retry_exhausted`
through `end()` (`:159-161`), which never touches `routines.failures`. A
routine whose runs keep dying this way fails every run and never pauses.
*Fix:* in that branch, for `mode='run'` (the claim already holds the
routine `for no key update`, `:143`), run the same failure count and
`pauseRoutine(..., 'failing', version_id)` as `complete()`; move it into a
shared helper. *Test* (`test/api/routines.test.ts`, through
`RoutineExecutor.tick`): approve a record routine; insert three runs on
three records with `status='running'`, `attempt=3`,
`lease_until=now()-1s`, `version_id` = the active version; call `tick()`.
Assert each run is `failed retry_exhausted` and the routine is
`needs_attention`, `paused_reason='failing'`. Today it stays `active` with
`failures=0`. No race involved: one tick reproduces it.

**NEEDS PRODUCT DECISION**

- **S1** (above): `setTimeZone` overwrites a due, unfired tick. The spec
  only says resume skips due times.
- **S2** (above): a test run on an archived routine, including one queued
  during the archive.
- **S3** (above): a resumed agent wait gets a fresh retry budget.
- **P5.** Approving a version of a routine an admin paused makes it active
  at once (`service.ts:573`, `activate` sets `status='active'` from any
  status but `archived`). Consistent (an approval is an admin's decision to
  run that version; it is also the only way out of `check_failed`/
  `tool_changed`), but the spec does not say whether approving should keep
  an admin's pause.
- **P6.** Archive ends a run waiting to retry (`queued`, attempt > 0) as
  `discarded`, while pause ends the same run `stopped`
  (`service.ts:704-705` vs `runs.ts:74-75`); a waiting run whose answer
  lands during the archive also ends `discarded archived` via the claim
  (`worker/routines.ts:165-167`, which ignores `attempt`). Nothing runs in
  either case, so it is only the label, but the run already acted and the
  spec says "a routine pauses when an admin ... archives it ... Pausing
  marks [started runs] `stopped`" (§5.3), while the archive dialog says
  "runs waiting to start are discarded". Pick one.
- **P7.** A retry (attempt > 0, including a run resumed after an agent
  answer) whose record was deleted ends `skipped record_gone`
  (`worker/routines.ts:238-264`) though earlier attempts may have written.
  Arguably `stopped`; the spec doesn't say.
- **P8.** `test` accepts any version of the routine, including `rejected`
  and `superseded` ones (`service.ts:754-757`).

**FINE** (deliberate, checked): pause/resume on non-matching states are
no-ops or 409s; internal pauses never override an admin's pause or an
archive (`runs.ts:63`); held runs never expire and wait for an admin
(§6.5); a waiting run is not claimable and has no lease; `forget` leaves a
waiting run's task open (agent spec §9.2, "It leaves their tasks alone"),
though the comment on `cancelRunTasks` (`tasks.ts:369`) still lists
"erased" among its callers' cases; diverged and `budget_exhausted` runs do
not count as failures (they are not `failed`); retries of an old version
survive an approval (§5.3); workspace deletion parks runs rather than
failing them.

## Enrollment lifecycle

[RoutineEnrollment.tla](RoutineEnrollment.tla) models two enrollment IDs
competing for the same routine and record, two queue slots, and one routine.
It keeps enrollment status, next wake reason, open question, consecutive
misses, and the run's stage, captured wake and committed ending. Lifecycle
transactions serialize on the routine, so their committed changes are
modeled as one transition. The separate lock model interleaves the lock
requests themselves for a record writer, claim, and agent task. A claim
releases its locks when a record is already locked by a writer. Enrollment
CRM effects do their record writes tentatively before taking the routine,
enrollment and run locks. A failed fence or a replay rolls the writes back.
Event matching commits one bounded page at a time.

Run the lifecycle and lock models with:

```sh
scripts/tlc.sh docs/tla/routines/RoutineEnrollment.tla
scripts/tlc.sh docs/tla/routines/RoutineEnrollment.tla -config RoutineEnrollmentLocks.cfg
```

The normal configurations verify one live enrollment per record, one
unfinished run, a pending or running turn for active enrollments and
questions, no work for stuck enrollments, no new work after a terminal
state, and no wait cycle in the modeled lock paths. The five
`Enrollment-*.cfg` configurations remove one guard apiece. TLC rejects
each mutant for the expected invariant.

### Transitions in the implementation

| Guard and transition | Other changes in the same transaction | First locks |
| --- | --- | --- |
| [Start](../../../packages/server/src/routines/enrollments.ts#L243) inserts an active row for an eligible record with no live enrollment | Saves reviewed input, limits, starter, feed position and start wake-up. Saves the idempotent response. | Records in ID order, then routine |
| [Pass](../../../packages/server/src/routines/enrollments.ts#L396) queues a due wake-up on an active routine with an available run slot | Pins the version. Leaves the wake-up on the enrollment. | Routine, enrollments |
| [Event match](../../../packages/server/src/routines/matcher.ts#L228) sees an active or asking enrollment and a listed linked event newer than its start | Merges the new wake-up. Advances the routine's cursor. | Routine, enrollment |
| [Answer](../../../packages/server/src/routines/enrollments.ts#L353) sees an open question on an asking enrollment | Closes the request with the answer and its actor. Returns the enrollment to active and merges an answer wake-up. | Routine, enrollment |
| [Claim](../../../packages/server/src/worker/routines.ts#L330) starts an unclaimed run on an active or asking enrollment | Increments the count, captures the enrollment and wake-up, and clears the wake-up. Replays use the same snapshot. | Routine, enrollment, run. Record lookup uses SKIP LOCKED. |
| [Ending](../../../packages/server/src/routines/enrollment-effects.ts#L46) admits the first `wake`, `ask` or `finish` effect | Sets the timer, replaces the question, or closes the enrollment. Commits the effect, run ending, log and miss reset together. | Routine, enrollment, run |
| [Settlement](../../../packages/server/src/routine-runtime/enrollments.ts#L132) sees a terminal run that has not already settled | Clears the snapshot. Restores a paused turn or records the miss and its fallback. A second miss closes the question and marks it stuck. | Routine, enrollment, run |
| [Pause and archive](../../../packages/server/src/routine-runtime/enrollment-lifecycle.ts#L6) end unfinished runs | Pause restores the wake and run slot of a started run with no committed ending. Archive stops live enrollments. Both fence runs and cancel waiting tasks. | Routine, enrollments, runs, tasks |
| [Approval](../../../packages/server/src/routines/service.ts#L702) discards unstarted runs | Preserves pending wake-ups and copied limits. An incompatible trigger or object is refused while any enrollment is live. | Routine, enrollments with queued runs, runs |
| [Stop](../../../packages/server/src/routines/enrollments.ts#L339), [record deletion](../../../packages/server/src/routine-runtime/enrollment-lifecycle.ts#L33) and [expiry](../../../packages/server/src/routines/enrollments.ts#L396) close live rows | Clear wake-ups and questions. Fence runs and cancel tasks. | Record when deleting, routine, enrollment, run, task |
| [Merge](../../../packages/server/src/routine-runtime/enrollment-lifecycle.ts#L47) moves the record | Moves the enrollment and question. On a live conflict, stops and fences the source enrollment first. | Both records, routines in ID order, enrollments, runs, tasks |
| [Agent task completion](../../../packages/server/src/agent-runtime/tasks.ts#L265) resumes a waiting run | Queues the same run with the captured wake-up and keeps later wake-ups on the enrollment. | Routine, enrollment, run, session, turn, task |

### Enrollment case matrix

Code references in the transition table cover the named operations below.
A finished, stopped, or expired row is terminal. A stuck row still
counts toward the live limit.

| Event | Active | Asking | Stuck | Terminal |
| --- | --- | --- | --- | --- |
| Start same record | Refused | Refused | Refused | New row |
| Due timer | Claim a timer run | Claim a timer run with the question | No wake | No wake |
| Listed event | Merge event wake | Merge event wake | Ignore | Ignore |
| Answer | `not_open` | Close question and merge answer wake | `not_open` | `not_open` |
| Run calls wake | Keep active with next wake | Keep question and next wake | No run | No run |
| Run asks | Open question | Replace question | No run | No run |
| Run finishes | Finished | Finished and close question | No run | No run |
| First missed ending | Timer in 24 hours | Timer in 24 hours with question | No run | No run |
| Second consecutive miss | Stuck | Stuck and close question | No run | No run |
| Run limit | Expired | Expired and close question | No run | No change |
| Time limit | Expired and fence | Expired, close question and fence | Expired | No change |
| Stop | Stopped and fence | Stopped, close question and fence | Stopped | No change |
| Pause or resume | Keep or restore wake | Keep question and wake | No change | No change |
| Archive | Stopped and fence | Stopped, close question and fence | Stopped | No change |
| Compatible approval | Keep wake or started run | Keep question and wake or started run | No change | No change |
| Incompatible approval | Refused | Refused | Refused | Allowed when no other enrollment is live |
| Merge | Move or stop on live conflict | Move or stop on live conflict | Move or stop on live conflict | Move |
| Record delete | Stopped and fence | Stopped, close question and fence | Stopped | No change |

The model abstracts wake times and version IDs. The Postgres tests exercise
time clamps, approval races, two starts, event and answer races with claim,
both start/merge orders, stopping and moving runs, and waiting task replay.
