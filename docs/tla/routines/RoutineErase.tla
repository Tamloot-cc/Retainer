------------------------------ MODULE RoutineErase ------------------------------
(***************************************************************************)
(* `forget` (privacy/forget.ts:133 -> routine-runtime/admission.ts:117-133) *)
(* against a running run that records content, at statement granularity,  *)
(* READ COMMITTED.                                                          *)
(*                                                                         *)
(* One run R, running, with one started ai.generate effect (result null).  *)
(* Its runner first records the model's answer (modelResult,               *)
(* routines/runtime.ts:916-934; poll :962-996 and the dry-run 'reported'    *)
(* path :512-527 have the same shape), then complete()s                    *)
(* (worker/routines.ts:365-432), which writes routine_runs.output.         *)
(*                                                                         *)
(* forget holds the privacy lock exclusively (records/service.ts:821-822)  *)
(* and the schema lock shared; modelResult and complete take neither the  *)
(* privacy lock (only lockSchemaShared, runtime.ts:921) so the only        *)
(* ordering between them is row locks.                                     *)
(*                                                                         *)
(* Fix = "none"    : the code as it is.                                    *)
(* Fix = "privacy" : modelResult/complete take lockPrivacyShared first.     *)
(* Fix = "reorder" : eraseRoutineContent fences the runs before it clears  *)
(*                   results and output.                                   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Fix

NoOne == "none"

VARIABLES
  st, stC,        \* R's status, latest and committed
  fence,
  res, resC,      \* the effect's result holds content: latest, committed
  out, outC,      \* R's output holds content: latest, committed
  shareR,         \* holders of FOR SHARE on R (admitRoutine, admission.ts:68)
  updR,           \* holder of R's update lock (FOR UPDATE / UPDATE)
  xLock,          \* holder of the result row's lock
  privS, privX,   \* privacy lock: shared holders, exclusive holder
  mr, co, f,      \* program counters
  runningAtForget

vars == <<st, stC, fence, res, resC, out, outC, shareR, updR, xLock, privS, privX,
          mr, co, f, runningAtForget>>

Init ==
  /\ st = "running" /\ stC = "running" /\ fence = 1
  /\ res = FALSE /\ resC = FALSE /\ out = FALSE /\ outC = FALSE
  /\ shareR = {} /\ updR = NoOne /\ xLock = NoOne
  /\ privS = {} /\ privX = NoOne
  /\ mr = "start" /\ co = "wait" /\ f = "start"
  /\ runningAtForget = FALSE

RunnerFence == 1

-----------------------------------------------------------------------------
(* modelResult, runtime.ts:916-934 *)
MrPriv ==
  /\ mr = "start"
  /\ IF Fix = "privacy" THEN /\ privX = NoOne /\ privS' = privS \cup {"mr"}
                         ELSE UNCHANGED privS
  /\ mr' = "priv"
  /\ UNCHANGED <<st, stC, fence, res, resC, out, outC, shareR, updR, xLock, privX, co, f,
                 runningAtForget>>

(* admitCaller -> admitRoutine: select ... for share of r, then the checks. *)
MrAdmit ==
  /\ mr = "priv" /\ updR = NoOne
  /\ IF st = "running" /\ fence = RunnerFence
     THEN /\ shareR' = shareR \cup {"mr"} /\ mr' = "admitted" /\ UNCHANGED privS
     ELSE /\ mr' = "done" /\ privS' = privS \ {"mr"} /\ UNCHANGED shareR   \* refused, rolled back
  /\ UNCHANGED <<st, stC, fence, res, resC, out, outC, updR, xLock, privX, co, f,
                 runningAtForget>>

(* :923-924 select * from routine_run_results ... for update *)
MrLockX ==
  /\ mr = "admitted" /\ xLock = NoOne
  /\ xLock' = "mr" /\ mr' = "xlocked"
  /\ UNCHANGED <<st, stC, fence, res, resC, out, outC, shareR, updR, privS, privX, co, f,
                 runningAtForget>>

(* :931 update routine_run_results set state='done',result=... *)
MrWrite ==
  /\ mr = "xlocked"
  /\ res' = TRUE /\ mr' = "written"
  /\ UNCHANGED <<st, stC, fence, resC, out, outC, shareR, updR, xLock, privS, privX, co, f,
                 runningAtForget>>

MrCommit ==
  /\ mr = "written"
  /\ resC' = res
  /\ shareR' = shareR \ {"mr"} /\ xLock' = NoOne /\ privS' = privS \ {"mr"}
  /\ mr' = "done" /\ co' = "start"       \* the runner goes on, then completes
  /\ UNCHANGED <<st, stC, fence, res, out, outC, updR, privX, f, runningAtForget>>

-----------------------------------------------------------------------------
(* complete(), worker/routines.ts:365-432 (the routine row lock is not part *)
(* of this race and is left out). Enabled once modelResult is done.          *)
CoPriv ==
  /\ co = "start"
  /\ IF Fix = "privacy" THEN /\ privX = NoOne /\ privS' = privS \cup {"co"}
                         ELSE UNCHANGED privS
  /\ co' = "priv"
  /\ UNCHANGED <<st, stC, fence, res, resC, out, outC, shareR, updR, xLock, privX, mr, f,
                 runningAtForget>>

(* :378 select ... from routine_runs where id for update; :379 the guard. *)
CoLock ==
  /\ co = "priv" /\ updR = NoOne /\ shareR = {}
  /\ IF st = "running" /\ fence = RunnerFence
     THEN /\ updR' = "co" /\ co' = "locked" /\ UNCHANGED privS
     ELSE /\ co' = "done" /\ privS' = privS \ {"co"} /\ UNCHANGED updR
  /\ UNCHANGED <<st, stC, fence, res, resC, out, outC, shareR, xLock, privX, mr, f,
                 runningAtForget>>

(* :414-416 status, output; commit. *)
CoWrite ==
  /\ co = "locked"
  /\ st' = "succeeded" /\ stC' = "succeeded" /\ out' = TRUE /\ outC' = TRUE
  /\ updR' = NoOne /\ privS' = privS \ {"co"}
  /\ co' = "done"
  /\ UNCHANGED <<fence, res, resC, shareR, xLock, privX, mr, f, runningAtForget>>

-----------------------------------------------------------------------------
(* forget *)
F0 ==
  /\ f = "start" /\ privS = {} /\ privX = NoOne
  /\ privX' = "f"
  /\ runningAtForget' = (stC = "running")
  /\ f' = IF Fix = "reorder" THEN "fence" ELSE "clearRes"
  /\ UNCHANGED <<st, stC, fence, res, resC, out, outC, shareR, updR, xLock, privS, mr, co>>

(* admission.ts:118-119: update routine_run_results set result=null where   *)
(* result is not null. The row is matched on the committed version; a row   *)
(* whose committed result is null is skipped without waiting.               *)
FClearRes ==
  /\ f = "clearRes"
  /\ IF resC THEN /\ xLock \in {NoOne, "f"} /\ res' = FALSE /\ xLock' = "f"
             ELSE UNCHANGED <<res, xLock>>
  /\ f' = "clearOut"
  /\ UNCHANGED <<st, stC, fence, resC, out, outC, shareR, updR, privS, privX, mr, co,
                 runningAtForget>>

(* :120 update routine_runs set output=null where output is not null *)
FClearOut ==
  /\ f = "clearOut"
  /\ IF outC THEN /\ updR \in {NoOne, "f"} /\ shareR = {} /\ out' = FALSE /\ updR' = "f"
             ELSE UNCHANGED <<out, updR>>
  /\ f' = IF Fix = "reorder" THEN "commit" ELSE "fence"
  /\ UNCHANGED <<st, stC, fence, res, resC, outC, shareR, xLock, privS, privX, mr, co,
                 runningAtForget>>

(* :121-124 status='erased', fence=fence+1 where status in ('running',...)  *)
(* A row locked by another (share or update) whose committed status matches *)
(* is waited for, then re-checked on its latest version.                   *)
FFence ==
  /\ f = "fence"
  /\ LET vis == IF updR = "f" THEN st ELSE stC IN
     IF vis = "running"
     THEN /\ updR \in {NoOne, "f"} /\ shareR = {}
          /\ st' = "erased" /\ fence' = fence + 1 /\ updR' = "f"
     ELSE UNCHANGED <<st, fence, updR>>
  /\ f' = IF Fix = "reorder" THEN "clearRes" ELSE "commit"
  /\ UNCHANGED <<stC, res, resC, out, outC, shareR, xLock, privS, privX, mr, co,
                 runningAtForget>>

FCommit ==
  /\ f = "commit"
  /\ stC' = st /\ resC' = res /\ outC' = out
  /\ updR' = IF updR = "f" THEN NoOne ELSE updR
  /\ xLock' = IF xLock = "f" THEN NoOne ELSE xLock
  /\ privX' = NoOne
  /\ f' = "done"
  /\ UNCHANGED <<st, fence, res, out, shareR, privS, mr, co, runningAtForget>>

Next == \/ MrPriv \/ MrAdmit \/ MrLockX \/ MrWrite \/ MrCommit
        \/ CoPriv \/ CoLock \/ CoWrite
        \/ F0 \/ FClearRes \/ FClearOut \/ FFence \/ FCommit

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* After forget commits, no stored effect result survives (spec §6.6).
NoResultSurvivesForget == f = "done" => ~resC
\* After forget commits, no run output survives (admission.ts:120).
NoOutputSurvivesForget == f = "done" => ~outC
\* No run is still running once forget commits: it is fenced and ends as
\* erased, or it finished first (complete() committed before the fence; that
\* is the serial order complete-then-forget, not a violation by itself).
NoRunningAfterForget == f = "done" => stC # "running"
=============================================================================
