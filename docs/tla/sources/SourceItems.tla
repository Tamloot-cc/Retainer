---------------------------- MODULE SourceItems ----------------------------
(***************************************************************************)
(* source_items.state and source_tasks.state under concurrent actors.     *)
(*                                                                         *)
(* One provider identity "x" in one source account. Rows of source_items   *)
(* can multiply only after an erasure nulls external_id (the unique index  *)
(* (workspace,account,external_id) ignores NULLs). One provider task bound *)
(* to the item's event, with one task record.                              *)
(*                                                                         *)
(* Granularity: one action per DB statement that another actor could       *)
(* interleave with. Steps done under a lock the competitor also needs are  *)
(* merged. Locks modelled:                                                 *)
(*   privacy advisory lock  (shared: every withWrite / webhook accept;     *)
(*                           exclusive: forget -> prepareSourceErasure)    *)
(*   source_items row lock  (select ... for update / upsert / update)     *)
(*   source-tasks advisory lock per installation (tasks())                 *)
(*   task record row lock   (lockRecordsForUpdate)                         *)
(*                                                                         *)
(* Mutation switches (all TRUE = the code as written):                     *)
(*   PrivacyLock       erasure waits for every shared holder               *)
(*   CheckSuppression  reserve/usable consult the identity tombstone       *)
(*   Refresh           reconcileTasks re-reads source_tasks after locking  *)
(*   TaskSuppression   reconcileTasks consults the task tombstone          *)
(*   Recover           a recovery scan (items()) eventually runs           *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS PrivacyLock, CheckSuppression, Refresh, TaskSuppression, Recover,
          MaxRows, MaxTaskRuns

NONE == "none"
NULL == "null"
States == {"reserved", "live", "unavailable", "deleted", "retracted", "erased"}
TaskStates == {"none", "synced", "detached", "local_deleted", "removed"}

\* Reservers: R1 = POST source-items/reserve(+batch), then a separate enqueue
\*            R2 = webhook accept: reserve + enqueue in one transaction
\* S1,S2 = two ingestion jobs (duplicate deliveries) calling sync()
\* U  = an ingestion job reporting unavailable/deleted (upstream deletion)
\* D  = a person deleting the item's current event (markDeleted)
\* E  = privacy forget (prepareSourceErasure)
\* T  = the item's task reconciler (tasks() -> reconcileTasks)
Procs == {"R1", "R2", "S1", "S2", "U", "D", "E", "T"}

VARIABLES
  rows,       \* Seq of [ext, st, ev]; ev = has a current source_revision
  after,      \* set of row ids inserted after the identity was tombstoned
  tomb,       \* source identity tombstone (event_identity_tombstones)
  jobs,       \* row ids with an enqueued ingestion job
  shared, excl, rowLock, taskLock, recLock,
  pc, it,     \* program counter, chosen row per process
  bind, recExists, recDeleted, recEdited, userDel, tombTask,
  tSnap, tB, tEd, tPresent, tRuns,
  clobbered,  \* provider wrote over a person's edit
  restored,   \* a person's deletion was undone by sync
  eS, eTask

vars == <<rows, after, tomb, jobs, shared, excl, rowLock, taskLock, recLock,
          pc, it, bind, recExists, recDeleted, recEdited, userDel, tombTask,
          tSnap, tB, tEd, tPresent, tRuns, clobbered, restored, eS, eTask>>
taskVars == <<bind, recExists, recDeleted, recEdited, userDel, tombTask,
              tSnap, tB, tEd, tPresent, tRuns, clobbered, restored>>

RowIds == 1..MaxRows

Init ==
  /\ rows = <<>>
  /\ after = {}
  /\ tomb = FALSE
  /\ jobs = {}
  /\ shared = {}
  /\ excl = NONE
  /\ rowLock = [i \in RowIds |-> NONE]
  /\ taskLock = NONE
  /\ recLock = NONE
  /\ pc = [p \in Procs |-> "idle"]
  /\ it = [p \in Procs |-> 0]
  /\ bind = "none"
  /\ recExists = FALSE /\ recDeleted = FALSE /\ recEdited = FALSE
  /\ userDel = FALSE /\ tombTask = FALSE
  /\ tSnap = "none" /\ tB = "none" /\ tEd = FALSE /\ tPresent = TRUE
  /\ tRuns = 0
  /\ clobbered = FALSE /\ restored = FALSE
  /\ eS = {} /\ eTask = FALSE

Suppressed == CheckSuppression /\ tomb
Usable(i) == rows[i].st # "erased" /\ rows[i].ext # NULL /\ ~Suppressed
Free(i, p) == rowLock[i] \in {NONE, p}
Unlocked(p) == [i \in RowIds |-> IF rowLock[i] = p THEN NONE ELSE rowLock[i]]
\* Commit/abort releases every lock p holds. Callers must not also assign
\* shared, excl, rowLock, taskLock or recLock.
Release(p) ==
  /\ shared' = shared \ {p}
  /\ excl' = IF excl = p THEN NONE ELSE excl
  /\ rowLock' = Unlocked(p)
  /\ taskLock' = IF taskLock = p THEN NONE ELSE taskLock
  /\ recLock' = IF recLock = p THEN NONE ELSE recLock
TakeShared(p) == excl = NONE /\ shared' = shared \cup {p}
SetPc(p, l) == pc' = [pc EXCEPT ![p] = l]

-----------------------------------------------------------------------------
(* Reservation: reserve.ts:13-49                                           *)

\* withWrite -> lockForWrite (privacy shared), records/service.ts:125,
\* webhooks/service.ts:365
RStart(p) ==
  /\ p \in {"R1", "R2"} /\ pc[p] = "idle"
  /\ TakeShared(p) /\ SetPc(p, "supp")
  /\ UNCHANGED <<rows, after, tomb, jobs, excl, rowLock, taskLock, recLock, it,
                 taskVars, eS, eTask>>

\* reserve.ts:24 isEventIdentitySuppressed
RSupp(p) ==
  /\ pc[p] = "supp"
  /\ IF Suppressed
       THEN Release(p) /\ SetPc(p, "done")
       ELSE SetPc(p, "upsert") /\ UNCHANGED <<shared, excl, rowLock, taskLock, recLock>>
  /\ UNCHANGED <<rows, after, tomb, jobs, it, taskVars, eS, eTask>>

\* reserve.ts:38-40 insert ... on conflict(workspace,account,external_id) do
\* update: inserts or row-locks the one row whose external_id is "x".
\* Then service.ts:411-421 (R1) or webhooks/service.ts:390-405 (R2).
RUpsert(p) ==
  /\ pc[p] = "upsert"
  /\ LET ex == {i \in DOMAIN rows : rows[i].ext = "x"} IN
     IF ex = {}
     THEN /\ Len(rows) < MaxRows
          /\ LET n == Len(rows) + 1 IN
             /\ rows' = Append(rows, [ext |-> "x", st |-> "reserved", ev |-> FALSE])
             /\ after' = IF tomb THEN after \cup {n} ELSE after
             /\ it' = [it EXCEPT ![p] = n]
             \* R2 enqueues in the same transaction (webhooks/service.ts:393)
             /\ jobs' = IF p = "R2" THEN jobs \cup {n} ELSE jobs
             /\ SetPc(p, IF p = "R1" THEN "enq" ELSE "done")
          /\ Release(p)
     ELSE LET i == CHOOSE j \in ex : TRUE IN
          /\ Free(i, p)
          /\ it' = [it EXCEPT ![p] = i]
          /\ LET gone == rows[i].st \in {"deleted", "retracted"} IN
             /\ jobs' = IF p = "R2" /\ ~gone THEN jobs \cup {i} ELSE jobs
             /\ SetPc(p, IF p = "R1" /\ ~gone THEN "enq" ELSE "done")
          /\ Release(p)
          /\ UNCHANGED <<rows, after>>
  /\ UNCHANGED <<tomb, taskVars, eS, eTask>>

\* R1's enqueue is a later checkpoint request (queue.ts:367-371 rechecks
\* state<>'erased'); the extension may crash before it.
REnq(p) ==
  /\ pc[p] = "enq"
  /\ \/ /\ excl = NONE
        /\ jobs' = IF rows[it[p]].st # "erased" THEN jobs \cup {it[p]} ELSE jobs
     \/ jobs' = jobs  \* crash between reserve and enqueue
  /\ SetPc(p, "done")
  /\ UNCHANGED <<rows, after, tomb, shared, excl, rowLock, taskLock, recLock, it,
                 taskVars, eS, eTask>>

\* service.ts:249-273 items(): recovery lists reserved/live/unavailable ids
\* and the scan job re-enqueues them.
Recovery ==
  /\ Recover /\ excl = NONE
  /\ \E i \in DOMAIN rows :
       /\ rows[i].st \in {"reserved", "live", "unavailable"} /\ rows[i].ext # NULL
       /\ i \notin jobs
       /\ jobs' = jobs \cup {i}
  /\ UNCHANGED <<rows, after, tomb, shared, excl, rowLock, taskLock, recLock, pc,
                 it, taskVars, eS, eTask>>

-----------------------------------------------------------------------------
(* Ingestion: sync() service.ts:841-1051, unavailable() service.ts:531-584 *)

JStart(p) ==
  /\ p \in {"S1", "S2", "U"} /\ pc[p] = "idle"
  /\ \E i \in jobs : it' = [it EXCEPT ![p] = i]
  /\ TakeShared(p) /\ SetPc(p, "lock")
  /\ UNCHANGED <<rows, after, tomb, jobs, excl, rowLock, taskLock, recLock,
                 taskVars, eS, eTask>>

\* service.ts:862-864 / 546 select ... for update
JLock(p) ==
  /\ pc[p] = "lock" /\ rowLock[it[p]] = NONE
  /\ rowLock' = [rowLock EXCEPT ![it[p]] = p]
  /\ SetPc(p, "write")
  /\ UNCHANGED <<rows, after, tomb, jobs, shared, excl, taskLock, recLock, it,
                 taskVars, eS, eTask>>

\* sync: usable (866), refuse deleted/retracted (867), set live (1044)
SWrite(p) ==
  /\ p \in {"S1", "S2"} /\ pc[p] = "write"
  /\ LET i == it[p] IN
     rows' = IF Usable(i) /\ rows[i].st \notin {"deleted", "retracted"}
               THEN [rows EXCEPT ![i].st = "live", ![i].ev = TRUE]
               ELSE rows
  /\ Release(p) /\ SetPc(p, "done")
  /\ UNCHANGED <<after, tomb, jobs, it, taskVars, eS, eTask>>

\* unavailable: usable (548), no-op if deleted/retracted (549), else
\* retract (needs the event lock and, through retractEventClaims ->
\* detachEditedTasks, the task record lock) or deleted/unavailable (578).
UWrite ==
  /\ pc["U"] = "write"
  /\ LET i == it["U"] IN
     IF ~Usable(i) \/ rows[i].st \in {"deleted", "retracted"}
     THEN /\ Release("U") /\ UNCHANGED <<rows, bind>>
     ELSE \/ /\ rows' = [rows EXCEPT ![i].st = "deleted"]
             /\ Release("U") /\ UNCHANGED bind
          \/ /\ rows' = [rows EXCEPT ![i].st = "unavailable"]
             /\ Release("U") /\ UNCHANGED bind
          \/ /\ rows[i].ev /\ recLock = NONE
             /\ rows' = [rows EXCEPT ![i].st = "retracted"]
             \* events.ts:514 -> task-detach.ts:51
             /\ bind' = IF bind = "synced" /\ recEdited THEN "detached" ELSE bind
             /\ Release("U")
  /\ SetPc("U", "done")
  /\ UNCHANGED <<after, tomb, jobs, it, recExists, recDeleted, recEdited, userDel,
                 tombTask, tSnap, tB, tEd, tPresent, tRuns, clobbered, restored,
                 eS, eTask>>

-----------------------------------------------------------------------------
(* A person deletes the current event: write.ts:773-863, markDeleted 860   *)

DStart ==
  /\ pc["D"] = "idle"
  /\ \E i \in DOMAIN rows : rows[i].ev /\ it' = [it EXCEPT !["D"] = i]
  /\ TakeShared("D") /\ SetPc("D", "upd")
  /\ UNCHANGED <<rows, after, tomb, jobs, excl, rowLock, taskLock, recLock,
                 taskVars, eS, eTask>>

\* update source_items set state='retracted' where <current revision> and
\* state<>'erased' -- waits for the row lock, then re-evaluates its WHERE.
DUpd ==
  /\ pc["D"] = "upd" /\ rowLock[it["D"]] = NONE
  /\ LET i == it["D"] IN
     rows' = IF rows[i].st # "erased" /\ rows[i].ev
               THEN [rows EXCEPT ![i].st = "retracted"] ELSE rows
  /\ Release("D") /\ SetPc("D", "done")
  /\ UNCHANGED <<after, tomb, jobs, it, taskVars, eS, eTask>>

-----------------------------------------------------------------------------
(* Privacy erasure: forget.ts:122 -> erasure.ts:7-130                      *)

EStart ==
  /\ pc["E"] = "idle" /\ excl = NONE
  /\ PrivacyLock => shared = {}
  /\ excl' = "E" /\ SetPc("E", "select")
  /\ UNCHANGED <<rows, after, tomb, jobs, shared, rowLock, taskLock, recLock, it,
                 taskVars, eS, eTask>>

\* Either forget a participant of the item (erasure.ts:32-49 items with
\* evidence, state<>'erased'; 61-74 their tasks), or forget only the task
\* record (erasure.ts:73 t.record_id=any(recordIds)), leaving the item.
ESelect ==
  /\ pc["E"] = "select"
  /\ \/ /\ eS' = {i \in DOMAIN rows : rows[i].st # "erased" /\ rows[i].ev}
        /\ eTask' = (bind # "none" /\ eS' # {})
     \/ /\ bind # "none"
        /\ eS' = {} /\ eTask' = TRUE
  /\ SetPc("E", "apply")
  /\ UNCHANGED <<rows, after, tomb, jobs, shared, excl, rowLock, taskLock, recLock,
                 it, taskVars>>

\* erasure.ts:88-105 task tombstone + delete binding (record erased by
\* forget); 108-123 identity tombstone, then external_id=null,state='erased'.
\* The UPDATE waits for row locks (none can be held under PrivacyLock).
EApply ==
  /\ pc["E"] = "apply"
  /\ \A i \in eS : rowLock[i] = NONE
  /\ eTask => recLock = NONE
  /\ rows' = [i \in DOMAIN rows |->
                IF i \in eS THEN [ext |-> NULL, st |-> "erased", ev |-> FALSE]
                ELSE rows[i]]
  /\ tomb' = (tomb \/ eS # {})
  /\ IF eTask
       THEN /\ tombTask' = TRUE /\ bind' = "none" /\ recExists' = FALSE
            /\ recDeleted' = FALSE /\ recEdited' = FALSE /\ userDel' = FALSE
       ELSE UNCHANGED <<tombTask, bind, recExists, recDeleted, recEdited, userDel>>
  /\ Release("E") /\ SetPc("E", "done")
  /\ UNCHANGED <<after, jobs, it, tSnap, tB, tEd, tPresent, tRuns, clobbered,
                 restored, eS, eTask>>

-----------------------------------------------------------------------------
(* Task reconciliation: service.ts:774-840, tasks.ts:81-293                *)

TStart ==
  /\ pc["T"] = "idle" /\ tRuns < MaxTaskRuns
  /\ \E i \in jobs : it' = [it EXCEPT !["T"] = i]
  /\ \E pres \in BOOLEAN : tPresent' = pres   \* task in provider list or not
  /\ TakeShared("T") /\ SetPc("T", "tl")
  /\ UNCHANGED <<rows, after, tomb, jobs, excl, rowLock, taskLock, recLock,
                 bind, recExists, recDeleted, recEdited, userDel, tombTask,
                 tSnap, tB, tEd, tRuns, clobbered, restored, eS, eTask>>

\* service.ts:793 pg_advisory_xact_lock(source-tasks, installation)
TTaskLock ==
  /\ pc["T"] = "tl" /\ taskLock = NONE
  /\ taskLock' = "T" /\ SetPc("T", "row")
  /\ UNCHANGED <<rows, after, tomb, jobs, shared, excl, rowLock, recLock, it,
                 taskVars, eS, eTask>>

\* service.ts:798 items for update; 801 usable; 813-825 revision/live checks
TRow ==
  /\ pc["T"] = "row" /\ rowLock[it["T"]] = NONE
  /\ LET i == it["T"] IN
     IF ~Usable(i) \/ (tPresent /\ rows[i].st # "live")
     THEN /\ Release("T") /\ SetPc("T", "idle") /\ tRuns' = tRuns + 1
          /\ UNCHANGED tSnap
     ELSE /\ rowLock' = [rowLock EXCEPT ![i] = "T"]
          /\ UNCHANGED <<shared, excl, taskLock, recLock, tRuns>>
          /\ tSnap' = bind     \* tasks.ts:110-112 first read of source_tasks
          /\ SetPc("T", "rl")
  /\ UNCHANGED <<rows, after, tomb, jobs, it, bind, recExists, recDeleted,
                 recEdited, userDel, tombTask, tB, tEd, tPresent, clobbered,
                 restored, eS, eTask>>

\* tasks.ts:113 lockRecordsForUpdate; 118-121 refresh; 143-146 edited set
TRecLock ==
  /\ pc["T"] = "rl" /\ recLock = NONE
  /\ recLock' = "T"
  /\ tB' = IF Refresh THEN bind ELSE tSnap
  /\ tEd' = recEdited
  /\ SetPc("T", "apply")
  /\ UNCHANGED <<rows, after, tomb, jobs, shared, excl, rowLock, taskLock, it,
                 bind, recExists, recDeleted, recEdited, userDel, tombTask,
                 tSnap, tPresent, tRuns, clobbered, restored, eS, eTask>>

\* Task present in the provider list: tasks.ts:163-243
ApplyPresent ==
  IF tB = "synced" /\ tEd                                   \* 147-157, 165
  THEN bind' = "detached"
       /\ UNCHANGED <<recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE IF tB \in {"detached", "local_deleted"}              \* 169-172
  THEN UNCHANGED <<bind, recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE IF TaskSuppression /\ tombTask                       \* 173-183
  THEN UNCHANGED <<bind, recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE IF tB # "none" /\ recExists /\ recDeleted /\ tB # "removed"   \* 187-191
  THEN bind' = "local_deleted"
       /\ UNCHANGED <<recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE IF tB = "none" \/ ~recExists                         \* 227-228 new record
  THEN /\ bind' = "synced" /\ recExists' = TRUE /\ recDeleted' = FALSE
       /\ recEdited' = FALSE /\ userDel' = FALSE
       /\ UNCHANGED <<clobbered, restored>>
  ELSE /\ bind' = "synced"                                  \* 229-242 update/restore
       /\ recDeleted' = FALSE
       /\ restored' = (restored \/ (recDeleted /\ userDel))
       /\ clobbered' = (clobbered \/ recEdited)
       /\ UNCHANGED <<recExists, recEdited, userDel>>

\* Task absent from a complete list: tasks.ts:245-283; softDeleteRecord with
\* managedTaskRemovalIds refuses an edited or detached task (write.ts:801-808)
ApplyAbsent ==
  IF tB # "synced" \/ ~recExists
  THEN UNCHANGED <<bind, recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE IF tEd THEN bind' = "detached"
       /\ UNCHANGED <<recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE IF recDeleted THEN bind' = "local_deleted"
       /\ UNCHANGED <<recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE IF recEdited \/ bind = "detached"
  THEN UNCHANGED <<bind, recExists, recDeleted, recEdited, userDel, clobbered, restored>>
  ELSE /\ bind' = "removed" /\ recDeleted' = TRUE
       /\ UNCHANGED <<recExists, recEdited, userDel, clobbered, restored>>

TApply ==
  /\ pc["T"] = "apply"
  /\ IF tPresent THEN ApplyPresent ELSE ApplyAbsent
  /\ Release("T") /\ SetPc("T", "idle") /\ tRuns' = tRuns + 1
  /\ UNCHANGED <<rows, after, tomb, jobs, it, tombTask, tSnap, tB, tEd, tPresent,
                 eS, eTask>>

-----------------------------------------------------------------------------
(* A person edits / deletes the task record (one statement each, holding  *)
(* the privacy lock shared and the record lock).                           *)

UserEdit ==
  /\ excl = NONE /\ recLock = NONE /\ recExists /\ ~recDeleted /\ ~recEdited
  /\ recEdited' = TRUE
  /\ UNCHANGED <<rows, after, tomb, jobs, shared, excl, rowLock, taskLock, recLock,
                 pc, it, bind, recExists, recDeleted, userDel, tombTask, tSnap,
                 tB, tEd, tPresent, tRuns, clobbered, restored, eS, eTask>>

\* softDeleteRecord -> markDeleted write.ts:862 (synced -> local_deleted)
UserDelete ==
  /\ excl = NONE /\ recLock = NONE /\ recExists /\ ~recDeleted
  /\ recDeleted' = TRUE /\ userDel' = TRUE
  /\ bind' = IF bind = "synced" THEN "local_deleted" ELSE bind
  /\ UNCHANGED <<rows, after, tomb, jobs, shared, excl, rowLock, taskLock, recLock,
                 pc, it, recExists, recEdited, tombTask, tSnap, tB, tEd, tPresent,
                 tRuns, clobbered, restored, eS, eTask>>

-----------------------------------------------------------------------------
Next ==
  \/ \E p \in {"R1", "R2"} : RStart(p) \/ RSupp(p) \/ RUpsert(p) \/ REnq(p)
  \/ \E p \in {"S1", "S2", "U"} : JStart(p) \/ JLock(p)
  \/ \E p \in {"S1", "S2"} : SWrite(p)
  \/ UWrite
  \/ DStart \/ DUpd
  \/ EStart \/ ESelect \/ EApply
  \/ TStart \/ TTaskLock \/ TRow \/ TRecLock \/ TApply
  \/ UserEdit \/ UserDelete
  \/ Recovery

\* Every in-flight transaction eventually takes its next step (no process
\* holds a lock forever); recovery eventually runs. People need no fairness.
Fairness ==
  /\ \A p \in {"R1", "R2"} : WF_vars(RSupp(p) \/ RUpsert(p) \/ REnq(p))
  /\ \A p \in {"S1", "S2"} : WF_vars(JLock(p) \/ SWrite(p))
  /\ WF_vars(JLock("U") \/ UWrite)
  /\ WF_vars(DUpd)
  /\ WF_vars(ESelect \/ EApply)
  /\ WF_vars(TTaskLock \/ TRow \/ TRecLock \/ TApply)
  /\ WF_vars(Recovery)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Safety *)

TypeOK ==
  /\ \A i \in DOMAIN rows : rows[i].st \in States /\ rows[i].ext \in {"x", NULL}
  /\ bind \in TaskStates

\* schema.ts check source_items_erased_identity
ErasedIffNoIdentity ==
  \A i \in DOMAIN rows : (rows[i].st = "erased") <=> (rows[i].ext = NULL)

\* two concurrent reservations never create two rows for one external item
OneRowPerIdentity == Cardinality({i \in DOMAIN rows : rows[i].ext = "x"}) <= 1

\* an erased identity is never re-imported under its old identity
NoReimportAfterErasure ==
  /\ after = {}
  /\ tomb => \A i \in DOMAIN rows : rows[i].ext = "x" => rows[i].st # "live"

\* an erased task identity is never re-bound
NoTaskReimportAfterErasure == tombTask => bind = "none"

\* sync never overwrites a person's edit or restores a person's deletion
NoClobber == ~clobbered
NoRestoreOfUserDeletion == ~restored

ErasedSticky ==
  [][(\A i \in DOMAIN rows : rows[i].st = "erased" => rows'[i].st = "erased")]_vars
DeletedSticky ==
  [][(\A i \in DOMAIN rows : rows[i].st \in {"deleted", "retracted"} =>
       rows'[i].st \in {"deleted", "retracted", "erased"})]_vars
TaskSticky ==
  [][(bind \in {"detached", "local_deleted"} => bind' \in {bind, "none"})]_vars

(* Liveness: an orphaned reservation (reserved, no job) does not stay so,
   provided recovery (items()) runs. *)
Orphan(i) == i \in DOMAIN rows /\ rows[i].st = "reserved" /\ i \notin jobs
ReservationNotForever == \A i \in RowIds : Orphan(i) ~> ~Orphan(i)
=============================================================================
