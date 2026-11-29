---------------------------- MODULE RoutineLifecycle ----------------------------
(***************************************************************************)
(* One routine, one record, a few run rows. Actors, at the granularity of  *)
(* database statements (READ COMMITTED, row locks held to commit):         *)
(*                                                                         *)
(*  - Enqueue: matcher / fireSchedule / runManual / runNow / releaseHeld.  *)
(*    Each holds the routine row (FOR NO KEY UPDATE [SKIP LOCKED]) for the *)
(*    whole transaction and inserts a queued run, so it is one action.     *)
(*    (routines/matcher.ts:197-202, :331-334; routines/service.ts:796,839) *)
(*  - Claim: routine row FOR NO KEY UPDATE, then the run FOR UPDATE SKIP   *)
(*    LOCKED, all checks, one UPDATE (worker/routines.ts:139-317). It      *)
(*    never waits while holding anything another actor needs, so it is    *)
(*    one action.                                                          *)
(*  - Runner: parks on an agent task (routines/runtime.ts:836) or ends and *)
(*    complete()s: routine row lock, run row lock, write                   *)
(*    (worker/routines.ts:365-432). Leases expire at any time; a runner    *)
(*    may crash.                                                           *)
(*  - Admin: pause (service.ts:649 -> runs.ts:54-84) and archive           *)
(*    (service.ts:697-718), one action per statement; resume, approve,     *)
(*    reject as single actions (they hold the routine row throughout and   *)
(*    touch no row another actor can hold).                                *)
(*  - completeTask (agent-runtime/tasks.ts:262-336): task FOR UPDATE, the  *)
(*    results UPDATE (reads routine_runs from its snapshot, unlocked), the *)
(*    run UPDATE (row lock), the task UPDATE, commit.                      *)
(*  - expireTasks' waiting-run expiry (agent-runtime/tasks.ts:380-389):    *)
(*    run UPDATE, then cancelRunTasks (task UPDATE), commit.               *)
(*                                                                         *)
(* FixLockOrder = TRUE models the suggested fix: completeTask locks the    *)
(* run row before the task row, the order every other writer uses.         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS N, MaxAtt, FixLockOrder

Runs == 1..N
Versions == {1, 2}
Active == {"running", "waiting"}
Terminal == {"succeeded", "failed", "skipped", "expired", "stopped",
             "diverged", "budget_exhausted", "erased", "discarded"}

NoOne == <<"none", 0>>
Admin == <<"admin", 0>>
RunnerA(r) == <<"runner", r>>
CtA(r) == <<"ct", r>>
ExA(r) == <<"ex", r>>
Actors == {Admin} \cup {RunnerA(r) : r \in Runs} \cup {CtA(r) : r \in Runs}
          \cup {ExA(r) : r \in Runs}
RtRes == <<"rt", 0>>
RowRes(r) == <<"row", r>>
TaskRes(r) == <<"task", r>>

VARIABLES
  rt, rtC,            \* routines.status: latest (uncommitted) and committed
  activeVer, vstate,  \* routines.active_version_id, routine_versions.state
  rtLock,             \* holder of the routine row lock
  st, stC,            \* routine_runs.status: latest and committed
  ver, att, fence,    \* routine_runs.version_id, attempt, fence
  leaseExpired,       \* lease_until has passed (time is nondeterministic)
  waitExpired,        \* expires_at has passed for a waiting run
  rowLock,            \* holder of each run row's lock
  task, taskC,        \* agent_tasks.state of the run's task: none/open/done/cancelled
  taskLock,           \* holder of each task row's lock
  res,                \* routine_run_results.state of the ai.agent effect: none/started/done
  runner, rfence,     \* each run's runner process and the fence it was given
  adm, admKind, admRows,
  ct, ctStored, ex,
  startedInactive, startedOld, deliveries

vars == <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence,
          leaseExpired, waitExpired, rowLock, task, taskC, taskLock, res,
          runner, rfence, adm, admKind, admRows, ct, ctStored, ex,
          startedInactive, startedOld, deliveries>>

Init ==
  /\ rt = "active" /\ rtC = "active"
  /\ activeVer = 1
  /\ vstate = [v \in Versions |-> IF v = 1 THEN "approved" ELSE "proposed"]
  /\ rtLock = NoOne
  /\ st = [r \in Runs |-> "unused"] /\ stC = st
  /\ ver = [r \in Runs |-> 0] /\ att = [r \in Runs |-> 0] /\ fence = [r \in Runs |-> 0]
  /\ leaseExpired = [r \in Runs |-> FALSE] /\ waitExpired = [r \in Runs |-> FALSE]
  /\ rowLock = [r \in Runs |-> NoOne]
  /\ task = [r \in Runs |-> "none"] /\ taskC = task
  /\ taskLock = [r \in Runs |-> NoOne]
  /\ res = [r \in Runs |-> "none"]
  /\ runner = [r \in Runs |-> "idle"] /\ rfence = [r \in Runs |-> 0]
  /\ adm = "idle" /\ admKind = "pause" /\ admRows = {}
  /\ ct = [r \in Runs |-> "idle"] /\ ctStored = [r \in Runs |-> FALSE]
  /\ ex = [r \in Runs |-> "idle"]
  /\ startedInactive = FALSE /\ startedOld = FALSE
  /\ deliveries = [r \in Runs |-> 0]

\* What a statement of actor a sees for run q: its own writes, else the committed row.
Vis(a, q) == IF rowLock[q] = a THEN st[q] ELSE stC[q]
FreeFor(lock, a) == lock = NoOne \/ lock = a

SetSt(q, s) == /\ st' = [st EXCEPT ![q] = s]
SetBoth(q, s) == /\ st' = [st EXCEPT ![q] = s] /\ stC' = [stC EXCEPT ![q] = s]

-----------------------------------------------------------------------------
(* Enqueue: matcher.ts:294 / :412, service.ts:810, :851, :738 (release).   *)
(* All of them hold the routine row and require status='active'.           *)
Enqueue(r) ==
  /\ rtLock = NoOne /\ rtC = "active"
  /\ st[r] = "unused"
  /\ SetBoth(r, "queued")
  /\ ver' = [ver EXCEPT ![r] = activeVer]
  /\ att' = [att EXCEPT ![r] = 0]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, fence, leaseExpired, waitExpired,
                 rowLock, task, taskC, taskLock, res, runner, rfence, adm, admKind,
                 admRows, ct, ctStored, ex, startedInactive, startedOld, deliveries>>

(* releaseHeld('run'), service.ts:721-748: routine locked, must be active. *)
ReleaseHeld(r) ==
  /\ rtLock = NoOne /\ rt = "active" /\ rowLock[r] = NoOne
  /\ st[r] = "held"
  /\ SetBoth(r, "queued")
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, task, taskC, taskLock, res, runner, rfence, adm,
                 admKind, admRows, ct, ctStored, ex, startedInactive, startedOld, deliveries>>

(* Claim, worker/routines.ts:139-317, one transaction holding the routine row. *)
Claim(r) ==
  /\ rtLock = NoOne /\ rowLock[r] = NoOne                     \* :143-144, :153 skip locked
  /\ \/ st[r] = "queued"
     \/ (st[r] = "running" /\ leaseExpired[r])                \* :151-152
  /\ LET end(s) == /\ SetBoth(r, s)
                   /\ UNCHANGED <<fence, att, leaseExpired, runner, rfence,
                                  startedInactive, startedOld>>
     IN
     IF att[r] >= MaxAtt THEN end("failed")                   \* :159-161
     ELSE IF rt = "archived" THEN end("discarded")            \* :165-167
     ELSE IF rt # "active"
       THEN IF att[r] > 0 THEN end("stopped") ELSE end("held") \* :169-175
     ELSE IF att[r] = 0 /\ ver[r] # activeVer THEN end("discarded") \* :177-179
     ELSE IF \E q \in Runs \ {r} : st[q] \in Active           \* :282-286 and the unique index
       THEN UNCHANGED <<st, stC, fence, att, leaseExpired, runner, rfence,
                        startedInactive, startedOld>>
     ELSE /\ SetBoth(r, "running")                            \* :294-302
          /\ fence' = [fence EXCEPT ![r] = @ + 1]
          /\ att' = [att EXCEPT ![r] = @ + 1]
          /\ leaseExpired' = [leaseExpired EXCEPT ![r] = FALSE]
          /\ runner' = [runner EXCEPT ![r] = "exec"]
          /\ rfence' = [rfence EXCEPT ![r] = fence[r] + 1]
          /\ startedInactive' = (startedInactive \/ rtC # "active")
          /\ startedOld' = (startedOld \/ (att[r] = 0 /\ vstate[ver[r]] # "approved"))
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, ver, waitExpired, rowLock, task,
                 taskC, taskLock, res, adm, admKind, admRows, ct, ctStored, ex, deliveries>>

LeaseExpire(r) ==
  /\ st[r] = "running" /\ ~leaseExpired[r]
  /\ leaseExpired' = [leaseExpired EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, waitExpired,
                 rowLock, task, taskC, taskLock, res, runner, rfence, adm, admKind, admRows,
                 ct, ctStored, ex, startedInactive, startedOld, deliveries>>

WaitExpire(r) ==
  /\ st[r] = "waiting" /\ ~waitExpired[r]
  /\ waitExpired' = [waitExpired EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 rowLock, task, taskC, taskLock, res, runner, rfence, adm, admKind, admRows,
                 ct, ctStored, ex, startedInactive, startedOld, deliveries>>

-----------------------------------------------------------------------------
(* The runner of a claimed attempt.                                        *)

(* ai.agent, runtime.ts:504-538 + :745-839: admitRoutine (FOR SHARE, reads *)
(* routines.status unlocked, admission.ts:61-77) then the run FOR UPDATE,  *)
(* task + result inserted, run parked as waiting, fence+1, commit.         *)
Park(r) ==
  /\ runner[r] = "exec" /\ rowLock[r] = NoOne
  /\ IF st[r] = "running" /\ fence[r] = rfence[r] /\ rtC = "active" /\ task[r] = "none"
     THEN /\ SetBoth(r, "waiting")
          /\ fence' = [fence EXCEPT ![r] = @ + 1]
          /\ res' = [res EXCEPT ![r] = "started"]
          /\ task' = [task EXCEPT ![r] = "open"] /\ taskC' = [taskC EXCEPT ![r] = "open"]
          /\ runner' = [runner EXCEPT ![r] = "idle"]
     ELSE /\ runner' = [runner EXCEPT ![r] = "co1"]          \* refused: the runner reports
          /\ UNCHANGED <<st, stC, fence, res, task, taskC>>
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, ver, att, leaseExpired, waitExpired,
                 rowLock, taskLock, rfence, adm, admKind, admRows, ct, ctStored, ex,
                 startedInactive, startedOld, deliveries>>

Finish(r) ==
  /\ runner[r] = "exec"
  /\ runner' = [runner EXCEPT ![r] = "co1"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, task, taskC, taskLock, res, rfence, adm, admKind,
                 admRows, ct, ctStored, ex, startedInactive, startedOld, deliveries>>

Crash(r) ==
  /\ runner[r] = "exec"
  /\ runner' = [runner EXCEPT ![r] = "idle"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, task, taskC, taskLock, res, rfence, adm, admKind,
                 admRows, ct, ctStored, ex, startedInactive, startedOld, deliveries>>

(* complete(), worker/routines.ts:367-368: routine row FOR NO KEY UPDATE. *)
Co1(r) ==
  /\ runner[r] = "co1" /\ rtLock = NoOne
  /\ rtLock' = RunnerA(r)
  /\ runner' = [runner EXCEPT ![r] = "co2"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, task, taskC, taskLock, res, rfence, adm, admKind,
                 admRows, ct, ctStored, ex, startedInactive, startedOld, deliveries>>

(* :378 run FOR UPDATE, :379 fence guard, :399-416 write, commit. *)
Co2(r) ==
  /\ runner[r] = "co2" /\ rowLock[r] = NoOne
  /\ \E outcome \in {"succeeded", "failed", "queued"} :
       IF st[r] = "running" /\ fence[r] = rfence[r]
       THEN /\ outcome = "queued" => att[r] < MaxAtt
            /\ SetBoth(r, outcome)
       ELSE outcome = "succeeded" /\ UNCHANGED <<st, stC>>
  /\ rtLock' = NoOne
  /\ runner' = [runner EXCEPT ![r] = "idle"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, ver, att, fence, leaseExpired, waitExpired,
                 rowLock, task, taskC, taskLock, res, rfence, adm, admKind, admRows, ct,
                 ctStored, ex, startedInactive, startedOld, deliveries>>

-----------------------------------------------------------------------------
(* Admin: pause (runs.ts:54-84) and archive (service.ts:697-718).          *)

AdmStart(kind) ==
  /\ adm = "idle" /\ rtLock = NoOne
  /\ IF kind = "pause" THEN rt = "active" ELSE rt # "archived"
  /\ rtLock' = Admin
  /\ rt' = IF kind = "pause" THEN "paused" ELSE "archived"   \* runs.ts:62-63 / service.ts:701
  /\ admKind' = kind
  /\ adm' = "p2"
  /\ UNCHANGED <<rtC, activeVer, vstate, st, stC, ver, att, fence, leaseExpired, waitExpired,
                 rowLock, task, taskC, taskLock, res, runner, rfence, admRows, ct, ctStored,
                 ex, startedInactive, startedOld, deliveries>>

T2 == IF admKind = "pause"
      THEN {q \in Runs : Vis(Admin, q) = "queued" /\ att[q] = 0}          \* runs.ts:67-68
      ELSE {q \in Runs : Vis(Admin, q) \in {"queued", "held"}}           \* service.ts:704-705
T3 == IF admKind = "pause"
      THEN {q \in Runs : Vis(Admin, q) \in Active
                         \/ (Vis(Admin, q) = "queued" /\ att[q] > 0)}    \* runs.ts:71-76
      ELSE {q \in Runs : Vis(Admin, q) \in Active}                       \* service.ts:707-710
T4 == {q \in admRows : taskC[q] = "open"}                                \* tasks.ts:350-355

AdmP2 ==
  /\ adm = "p2"
  /\ \A q \in T2 : FreeFor(rowLock[q], Admin)
  /\ st' = [q \in Runs |-> IF q \in T2 THEN (IF admKind = "pause" THEN "held" ELSE "discarded")
                           ELSE st[q]]
  /\ rowLock' = [q \in Runs |-> IF q \in T2 THEN Admin ELSE rowLock[q]]
  /\ adm' = "p3"
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, stC, ver, att, fence, leaseExpired,
                 waitExpired, task, taskC, taskLock, res, runner, rfence, admKind, admRows,
                 ct, ctStored, ex, startedInactive, startedOld, deliveries>>

AdmP3 ==
  /\ adm = "p3"
  /\ \A q \in T3 : FreeFor(rowLock[q], Admin)
  /\ st' = [q \in Runs |-> IF q \in T3 THEN "stopped" ELSE st[q]]
  /\ fence' = [q \in Runs |-> IF q \in T3 THEN fence[q] + 1 ELSE fence[q]]
  /\ rowLock' = [q \in Runs |-> IF q \in T3 THEN Admin ELSE rowLock[q]]
  /\ admRows' = T3
  /\ adm' = "p4"
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, stC, ver, att, leaseExpired,
                 waitExpired, task, taskC, taskLock, res, runner, rfence, admKind, ct,
                 ctStored, ex, startedInactive, startedOld, deliveries>>

(* cancelRunTasks -> cancelTask: UPDATE agent_tasks ... state in (...)    *)
AdmP4 ==
  /\ adm = "p4"
  /\ \A q \in T4 : FreeFor(taskLock[q], Admin)
  /\ task' = [q \in Runs |-> IF q \in T4 /\ task[q] = "open" THEN "cancelled" ELSE task[q]]
  /\ taskLock' = [q \in Runs |-> IF q \in T4 THEN Admin ELSE taskLock[q]]
  /\ adm' = "commit"
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, taskC, res, runner, rfence, admKind, admRows, ct, ctStored,
                 ex, startedInactive, startedOld, deliveries>>

AdmCommit ==
  /\ adm = "commit"
  /\ rtC' = rt
  /\ stC' = [q \in Runs |-> IF rowLock[q] = Admin THEN st[q] ELSE stC[q]]
  /\ taskC' = [q \in Runs |-> IF taskLock[q] = Admin THEN task[q] ELSE taskC[q]]
  /\ rowLock' = [q \in Runs |-> IF rowLock[q] = Admin THEN NoOne ELSE rowLock[q]]
  /\ taskLock' = [q \in Runs |-> IF taskLock[q] = Admin THEN NoOne ELSE taskLock[q]]
  /\ rtLock' = NoOne
  /\ adm' = "idle" /\ admRows' = {}
  /\ UNCHANGED <<rt, activeVer, vstate, st, ver, att, fence, leaseExpired, waitExpired, task,
                 res, runner, rfence, admKind, ct, ctStored, ex, startedInactive, startedOld,
                 deliveries>>

(* resume, service.ts:668-695 -> activate :616-632. *)
Resume ==
  /\ adm = "idle" /\ rtLock = NoOne /\ rt = "paused"
  /\ rt' = "active" /\ rtC' = "active"
  /\ UNCHANGED <<activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, task, taskC, taskLock, res, runner, rfence, adm,
                 admKind, admRows, ct, ctStored, ex, startedInactive, startedOld, deliveries>>

(* approve, service.ts:509-588: routine locked, discardUnstarted :607-613, *)
(* versions superseded/approved :564-572, activate.                        *)
Approve ==
  /\ adm = "idle" /\ rtLock = NoOne /\ rt # "archived" /\ vstate[2] = "proposed"
  /\ LET D == {q \in Runs : stC[q] \in {"queued", "held"} /\ att[q] = 0}
     IN /\ \A q \in D : rowLock[q] = NoOne
        /\ st' = [q \in Runs |-> IF q \in D THEN "discarded" ELSE st[q]]
        /\ stC' = [q \in Runs |-> IF q \in D THEN "discarded" ELSE stC[q]]
  /\ vstate' = [v \in Versions |-> IF v = 2 THEN "approved" ELSE "superseded"]
  /\ activeVer' = 2
  /\ rt' = "active" /\ rtC' = "active"
  /\ UNCHANGED <<rtLock, ver, att, fence, leaseExpired, waitExpired, rowLock, task, taskC,
                 taskLock, res, runner, rfence, adm, admKind, admRows, ct, ctStored, ex,
                 startedInactive, startedOld, deliveries>>

Reject ==
  /\ vstate[2] = "proposed"
  /\ vstate' = [vstate EXCEPT ![2] = "rejected"]
  /\ UNCHANGED <<rt, rtC, activeVer, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, task, taskC, taskLock, res, runner, rfence, adm,
                 admKind, admRows, ct, ctStored, ex, startedInactive, startedOld, deliveries>>

-----------------------------------------------------------------------------
(* completeTask, agent-runtime/tasks.ts:262-336.                           *)
(* ct: idle -> (fix: rowFirst) -> locked -> stored -> rowLocked -> done    *)

CtRowFirst(r) ==             \* the fix: lock the run row before the task row
  /\ FixLockOrder /\ ct[r] = "idle" /\ task[r] = "open" /\ rowLock[r] = NoOne
  /\ rowLock' = [rowLock EXCEPT ![r] = CtA(r)]
  /\ ct' = [ct EXCEPT ![r] = "rowFirst"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, task, taskC, taskLock, res, runner, rfence, adm, admKind,
                 admRows, ctStored, ex, startedInactive, startedOld, deliveries>>

(* :271-272 select ... from agent_tasks ... for update; state check. *)
Ct0(r) ==
  /\ ct[r] = IF FixLockOrder THEN "rowFirst" ELSE "idle"
  /\ (~FixLockOrder => task[r] = "open")
  /\ taskLock[r] = NoOne
  /\ IF task[r] = "open"
     THEN /\ taskLock' = [taskLock EXCEPT ![r] = CtA(r)]
          /\ ct' = [ct EXCEPT ![r] = "locked"]
          /\ UNCHANGED rowLock
     ELSE /\ ct' = [ct EXCEPT ![r] = "done"]             \* task ended meanwhile: return false
          /\ rowLock' = [rowLock EXCEPT ![r] = NoOne]
          /\ UNCHANGED taskLock
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, task, taskC, res, runner, rfence, adm, admKind, admRows,
                 ctStored, ex, startedInactive, startedOld, deliveries>>

(* :279-286 update routine_run_results x ... from routine_runs r where     *)
(* r.status='waiting': routine_runs is read from the statement snapshot,   *)
(* not locked.                                                             *)
Ct1(r) ==
  /\ ct[r] = "locked"
  /\ IF res[r] = "started" /\ Vis(CtA(r), r) = "waiting"
     THEN /\ res' = [res EXCEPT ![r] = "done"]
          /\ ctStored' = [ctStored EXCEPT ![r] = TRUE]
          /\ deliveries' = [deliveries EXCEPT ![r] = @ + 1]
     ELSE UNCHANGED <<res, ctStored, deliveries>>
  /\ ct' = [ct EXCEPT ![r] = "stored"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, stC, ver, att, fence, leaseExpired,
                 waitExpired, rowLock, task, taskC, taskLock, runner, rfence, adm, admKind,
                 admRows, ex, startedInactive, startedOld>>

(* :288-290 update routine_runs set status='queued',attempt=1 ... where    *)
(* status='waiting': needs the run row lock.                               *)
Ct2(r) ==
  /\ ct[r] = "stored"
  /\ IF ctStored[r]
     THEN /\ FreeFor(rowLock[r], CtA(r))
          /\ rowLock' = [rowLock EXCEPT ![r] = CtA(r)]
          /\ IF st[r] = "waiting"
             THEN /\ st' = [st EXCEPT ![r] = "queued"] /\ att' = [att EXCEPT ![r] = 1]
             ELSE UNCHANGED <<st, att>>
     ELSE UNCHANGED <<rowLock, st, att>>
  /\ ct' = [ct EXCEPT ![r] = "rowLocked"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, stC, ver, fence, leaseExpired,
                 waitExpired, task, taskC, taskLock, res, runner, rfence, adm, admKind,
                 admRows, ctStored, ex, startedInactive, startedOld, deliveries>>

(* :331-334 update agent_tasks, then commit. *)
Ct3(r) ==
  /\ ct[r] = "rowLocked"
  /\ task' = [task EXCEPT ![r] = "done"] /\ taskC' = [taskC EXCEPT ![r] = "done"]
  /\ stC' = IF rowLock[r] = CtA(r) THEN [stC EXCEPT ![r] = st[r]] ELSE stC
  /\ rowLock' = IF rowLock[r] = CtA(r) THEN [rowLock EXCEPT ![r] = NoOne] ELSE rowLock
  /\ taskLock' = [taskLock EXCEPT ![r] = NoOne]
  /\ ct' = [ct EXCEPT ![r] = "done"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, ver, att, fence, leaseExpired,
                 waitExpired, res, runner, rfence, adm, admKind, admRows, ctStored, ex,
                 startedInactive, startedOld, deliveries>>

-----------------------------------------------------------------------------
(* expireTasks' run expiry, agent-runtime/tasks.ts:380-389.                *)
(* A task expires TASK_EXPIRY_MARGIN_MS before its run (runtime.ts:798),     *)
(* and expireTasks first ends expired tasks through completeTask (:371-379,  *)
(* the Ct actions here), so by the time it reaches the run UPDATE the task   *)
(* is no longer open (or the expireTasks transaction is queued behind its    *)
(* lock, holding nothing).                                                   *)
Ex1(r) ==
  /\ ex[r] = "idle" /\ waitExpired[r] /\ stC[r] = "waiting"
  /\ task[r] # "open" /\ taskLock[r] = NoOne
  /\ rowLock[r] = NoOne
  /\ IF st[r] = "waiting"
     THEN /\ st' = [st EXCEPT ![r] = "expired"]
          /\ fence' = [fence EXCEPT ![r] = @ + 1]
          /\ rowLock' = [rowLock EXCEPT ![r] = ExA(r)]
          /\ ex' = [ex EXCEPT ![r] = "rowLocked"]
     ELSE UNCHANGED <<st, fence, rowLock, ex>>
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, stC, ver, att, leaseExpired,
                 waitExpired, task, taskC, taskLock, res, runner, rfence, adm, admKind,
                 admRows, ct, ctStored, startedInactive, startedOld, deliveries>>

(* cancelRunTasks then commit. *)
Ex2(r) ==
  /\ ex[r] = "rowLocked"
  /\ taskC[r] = "open" => taskLock[r] = NoOne
  /\ task' = IF taskC[r] = "open" /\ task[r] = "open" THEN [task EXCEPT ![r] = "cancelled"] ELSE task
  /\ taskC' = IF taskC[r] = "open" /\ task[r] = "open" THEN [taskC EXCEPT ![r] = "cancelled"] ELSE taskC
  /\ stC' = [stC EXCEPT ![r] = st[r]]
  /\ rowLock' = [rowLock EXCEPT ![r] = NoOne]
  /\ ex' = [ex EXCEPT ![r] = "done"]
  /\ UNCHANGED <<rt, rtC, activeVer, vstate, rtLock, st, ver, att, fence, leaseExpired,
                 waitExpired, taskLock, res, runner, rfence, adm, admKind, admRows, ct,
                 ctStored, startedInactive, startedOld, deliveries>>

-----------------------------------------------------------------------------
Next ==
  \/ \E r \in Runs : \/ Enqueue(r) \/ ReleaseHeld(r) \/ Claim(r) \/ LeaseExpire(r)
                     \/ WaitExpire(r) \/ Park(r) \/ Finish(r) \/ Crash(r)
                     \/ Co1(r) \/ Co2(r)
                     \/ CtRowFirst(r) \/ Ct0(r) \/ Ct1(r) \/ Ct2(r) \/ Ct3(r)
                     \/ Ex1(r) \/ Ex2(r)
  \/ \E k \in {"pause", "archive"} : AdmStart(k)
  \/ AdmP2 \/ AdmP3 \/ AdmP4 \/ AdmCommit
  \/ Resume \/ Approve \/ Reject

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Waits-for graph: what each actor's next step is blocked on.             *)
Holder(x) == IF x = RtRes THEN rtLock
             ELSE IF x[1] = "row" THEN rowLock[x[2]] ELSE taskLock[x[2]]

Needs(a) ==
  IF a = Admin THEN
     CASE adm = "p2" -> {RowRes(q) : q \in T2}
       [] adm = "p3" -> {RowRes(q) : q \in T3}
       [] adm = "p4" -> {TaskRes(q) : q \in T4}
       [] OTHER -> {}
  ELSE LET r == a[2] IN
     CASE a[1] = "runner" ->
            CASE runner[r] = "co1" -> {RtRes}
              [] runner[r] = "co2" -> {RowRes(r)}
              [] OTHER -> {}
       [] a[1] = "ct" ->
            CASE ct[r] = "idle" /\ task[r] = "open" ->
                   IF FixLockOrder THEN {RowRes(r)} ELSE {TaskRes(r)}
              [] ct[r] = "rowFirst" -> {TaskRes(r)}
              [] ct[r] = "stored" /\ ctStored[r] -> {RowRes(r)}
              [] OTHER -> {}
       [] a[1] = "ex" ->
            CASE ex[r] = "idle" /\ waitExpired[r] /\ stC[r] = "waiting"
                   /\ task[r] # "open" -> {RowRes(r)}
              [] ex[r] = "rowLocked" /\ taskC[r] = "open" -> {TaskRes(r)}
              [] OTHER -> {}
       [] OTHER -> {}

WaitsFor(a, b) == a # b /\ \E x \in Needs(a) : Holder(x) = b

-----------------------------------------------------------------------------
(* Invariants *)
TypeOK ==
  /\ rt \in {"draft", "active", "paused", "archived"}
  /\ \A r \in Runs : st[r] \in {"unused", "queued", "held", "running", "waiting"} \cup Terminal

\* A paused or archived routine never starts a run (claim is the only start).
NoStartWhileInactive == ~startedInactive
\* A run that has not started never starts on a version that is not approved.
NoStartOnSupersededVersion == ~startedOld
\* At most one running/waiting run per (routine, record): routine_runs_one_running_uq.
OneActivePerRecord == Cardinality({q \in Runs : st[q] \in Active}) <= 1
\* The active version is the approved one.
ActiveVersionApproved == rt = "active" => vstate[activeVer] = "approved"
\* An agent task's answer is stored on its effect at most once.
AnswerOnce == \A r \in Runs : deliveries[r] <= 1
\* No two transactions wait on each other (Postgres would abort one with 40P01).
NoDeadlock == ~\E a, b \in Actors : WaitsFor(a, b) /\ WaitsFor(b, a)

\* Terminal states are never left (committed and latest).
TerminalStays ==
  [][\A q \in Runs : /\ (st[q] \in Terminal => st'[q] = st[q])
                     /\ (stC[q] \in Terminal => stC'[q] = stC[q])]_vars
ArchivedStays == [][rtC = "archived" => rtC' = "archived"]_vars
=============================================================================
