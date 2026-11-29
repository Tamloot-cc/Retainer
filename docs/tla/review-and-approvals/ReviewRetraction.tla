---------------------------- MODULE ReviewRetraction ----------------------------
(***************************************************************************)
(* field_assertions.status and the derivation of records.data, with the    *)
(* writers that race on one field of a record:                             *)
(*                                                                         *)
(*   merge  - mergeRecords (records/merge.ts:120-306): B merged into A     *)
(*   del    - deleteRecord of event E + retractEventClaims                 *)
(*            (records/service.ts:636-659, memory/events.ts:493-541)       *)
(*   acc    - acceptAssertion of pending assertion 2 (records/review.ts:59)*)
(*   rej    - rejectAssertion of pending assertion 2 (records/review.ts:119)*)
(*   agent  - an agent upsert of the field on B (records/write.ts:324)     *)
(*                                                                         *)
(* One action per DB statement that another transaction can observe or     *)
(* block on. Statements that run under locks no other actor can bypass and *)
(* whose effects are invisible until COMMIT (READ COMMITTED) are folded    *)
(* into the commit step. Record locks (FOR NO KEY UPDATE / FOR UPDATE) are *)
(* modeled as exclusive among these actors; the source event lock is       *)
(* FOR UPDATE (delete) vs FOR KEY SHARE (lockSource).                      *)
(*                                                                         *)
(* FIX = TRUE models the suggested fix: after locking the affected records *)
(* the retraction re-reads which records the claims are on now, and locks  *)
(* those too, before retracting.                                           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS FIX

Recs   == {"A", "B"}
None   == "none"
Ids    == 1..4
Procs  == {"merge", "del", "acc", "rej", "agent"}
Live   == {"active", "superseded", "pending_review"}
Elig   == {"active", "superseded"}
AGENT == 1
USER  == 3

VARIABLES
  asr,       \* [Ids -> assertion row]; st = "none" means not inserted yet
  data,      \* records.data[k] per record ("none" = key absent)
  mergedInto,\* records.merged_into_id
  deleted,   \* records.deleted_at is not null
  eDeleted,  \* the source event E is deleted
  recLock,   \* record row lock holder
  eUpd,      \* holder of FOR UPDATE on E
  eShare,    \* holders of FOR KEY SHARE on E
  rowLock,   \* field_assertions row lock holder
  pc,
  affected,  \* del: records it read as citing E
  dLocked,   \* del: records it locked
  accRec,    \* acc: record it is locking / locked
  wRec       \* agent: record it is locking / locked

vars == <<asr, data, mergedInto, deleted, eDeleted, recLock, eUpd, eShare,
          rowLock, pc, affected, dLocked, accRec, wRec>>

Row(rec, src, rank, obs, val, st) ==
  [rec |-> rec, src |-> src, rank |-> rank, obs |-> obs, val |-> val, st |-> st]

(* Ranking (records/winner.ts:20): precedence, observed_at, then id.       *)
Better(as, i, j) ==
  \/ as[i].rank > as[j].rank
  \/ as[i].rank = as[j].rank /\ as[i].obs > as[j].obs
  \/ as[i].rank = as[j].rank /\ as[i].obs = as[j].obs /\ i > j

EligOn(as, r) == {i \in Ids : as[i].rec = r /\ as[i].st \in Elig}
WinnerId(as, r) ==
  IF EligOn(as, r) = {} THEN 0
  ELSE CHOOSE i \in EligOn(as, r) : \A j \in EligOn(as, r) : j = i \/ Better(as, i, j)
WinnerVal(as, r) == IF WinnerId(as, r) = 0 THEN None ELSE as[WinnerId(as, r)].val

(* recomputeFields / the tail of writeFields: winner active, rest superseded. *)
Recompute(as, r) ==
  [i \in Ids |->
    IF as[i].rec = r /\ as[i].st \in Elig
    THEN [as[i] EXCEPT !.st = IF i = WinnerId(as, r) THEN "active" ELSE "superseded"]
    ELSE as[i]]

ReleaseAll(p) ==
  /\ recLock' = [r \in Recs |-> IF recLock[r] = p THEN None ELSE recLock[r]]
  /\ rowLock' = [i \in Ids |-> IF rowLock[i] = p THEN None ELSE rowLock[i]]
  /\ eUpd' = IF eUpd = p THEN None ELSE eUpd
  /\ eShare' = eShare \ {p}

Abort(p) ==
  /\ ReleaseAll(p)
  /\ pc' = [pc EXCEPT ![p] = "aborted"]

Init ==
  /\ asr = [i \in Ids |->
       CASE i = 1 -> Row("B", "E", AGENT, 1, "x", "active")          \* B.title = x, from email E
         [] i = 2 -> Row("B", "E", AGENT, 2, "y", "pending_review")  \* low confidence, from E
         [] i = 3 -> Row(None, None, USER, 0, None, "none")          \* acceptance's re-assertion
         [] i = 4 -> Row(None, None, AGENT, 3, "z", "none")]         \* a later agent write
  /\ data = [r \in Recs |-> IF r = "B" THEN "x" ELSE None]
  /\ mergedInto = [r \in Recs |-> None]
  /\ deleted = [r \in Recs |-> FALSE]
  /\ eDeleted = FALSE
  /\ recLock = [r \in Recs |-> None]
  /\ eUpd = None
  /\ eShare = {}
  /\ rowLock = [i \in Ids |-> None]
  /\ pc = [p \in Procs |-> "start"]
  /\ affected = {}
  /\ dLocked = {}
  /\ accRec = None
  /\ wRec = None

---------------------------------------------------------------------------
(* merge: lockRecordsForUpdate([A,B]) (merge.ts:153), then everything up  *)
(* to commit under those locks: move B's assertions to A (merge.ts:246),  *)
(* recompute A's moved fields (merge.ts:269), mark B merged (merge.ts:285).*)
MergeLock ==
  /\ pc["merge"] = "start"
  /\ recLock["A"] = None /\ recLock["B"] = None
  /\ IF mergedInto["A"] # None \/ mergedInto["B"] # None \/ deleted["A"] \/ deleted["B"]
     THEN pc' = [pc EXCEPT !["merge"] = "aborted"] /\ UNCHANGED recLock  \* MergeRaceError
     ELSE pc' = [pc EXCEPT !["merge"] = "locked"] /\ recLock' = [r \in Recs |-> "merge"]
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, eUpd, eShare, rowLock,
                 affected, dLocked, accRec, wRec>>

MergeCommit ==
  /\ pc["merge"] = "locked"
  \* the UPDATE ... set record_id waits for row locks on B's assertions
  /\ \A i \in Ids : asr[i].rec = "B" => rowLock[i] \in {None, "merge"}
  /\ LET moved == [i \in Ids |-> IF asr[i].rec = "B" THEN [asr[i] EXCEPT !.rec = "A"] ELSE asr[i]]
         re == Recompute(moved, "A")
     IN /\ asr' = re
        /\ data' = [data EXCEPT !["A"] = WinnerVal(re, "A"), !["B"] = None]
  /\ mergedInto' = [mergedInto EXCEPT !["B"] = "A"]
  /\ deleted' = [deleted EXCEPT !["B"] = TRUE]
  /\ ReleaseAll("merge")
  /\ pc' = [pc EXCEPT !["merge"] = "done"]
  /\ UNCHANGED <<eDeleted, affected, dLocked, accRec, wRec>>

---------------------------------------------------------------------------
(* del: softDeleteRecord locks E FOR UPDATE (write.ts:787) and marks it   *)
(* deleted; retractEventClaims selects the records citing E without a    *)
(* lock (events.ts:504-510), locks them FOR UPDATE (events.ts:511), then  *)
(* retracts by source_record_id (events.ts:517-527) and recomputes only   *)
(* the LOCKED records (write.ts:585-593).                                 *)
DelLockE ==
  /\ pc["del"] = "start"
  /\ eUpd = None /\ eShare = {}
  /\ eUpd' = "del"
  /\ pc' = [pc EXCEPT !["del"] = IF eDeleted THEN "aborted" ELSE "select"]
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, recLock, eShare, rowLock,
                 affected, dLocked, accRec, wRec>>

DelSelectAffected ==
  /\ pc["del"] = "select"
  /\ affected' = {asr[i].rec : i \in {j \in Ids : asr[j].src = "E" /\ asr[j].st \in Live}}
  /\ pc' = [pc EXCEPT !["del"] = "lock"]
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, recLock, eUpd, eShare, rowLock,
                 dLocked, accRec, wRec>>

DelLockAffected ==
  /\ pc["del"] = "lock"
  /\ \A r \in affected : recLock[r] \in {None, "del"}
  /\ recLock' = [r \in Recs |-> IF r \in affected THEN "del" ELSE recLock[r]]
  /\ dLocked' = dLocked \cup affected
  /\ pc' = [pc EXCEPT !["del"] = IF FIX THEN "recheck" ELSE "retract"]
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, eUpd, eShare, rowLock,
                 affected, accRec, wRec>>

(* FIX only: re-read the records the claims are on now; lock any new one. *)
DelRecheck ==
  /\ pc["del"] = "recheck"
  /\ LET now == {asr[i].rec : i \in {j \in Ids : asr[j].src = "E" /\ asr[j].st \in Live}}
     IN IF now \subseteq dLocked
        THEN pc' = [pc EXCEPT !["del"] = "retract"] /\ UNCHANGED affected
        ELSE affected' = now \ dLocked /\ pc' = [pc EXCEPT !["del"] = "lock"]
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, recLock, eUpd, eShare, rowLock,
                 dLocked, accRec, wRec>>

DelRetractCommit ==
  /\ pc["del"] = "retract"
  /\ LET hit == {i \in Ids : asr[i].src = "E" /\ asr[i].st \in Live}
         winners == {i \in hit : asr[i].st = "active"}
         ret == [i \in Ids |-> IF i \in hit THEN [asr[i] EXCEPT !.st = "retracted"] ELSE asr[i]]
         redo == {r \in dLocked : \E i \in winners : asr[i].rec = r}
         re == IF redo = {} THEN ret
               ELSE IF redo = {"A"} THEN Recompute(ret, "A")
               ELSE IF redo = {"B"} THEN Recompute(ret, "B")
               ELSE Recompute(Recompute(ret, "A"), "B")
     IN /\ \A i \in hit : rowLock[i] \in {None, "del"}   \* UPDATE waits on row locks
        /\ asr' = re
        /\ data' = [r \in Recs |-> IF r \in redo THEN WinnerVal(re, r) ELSE data[r]]
  /\ eDeleted' = TRUE
  /\ ReleaseAll("del")
  /\ pc' = [pc EXCEPT !["del"] = "done"]
  /\ UNCHANGED <<mergedInto, deleted, affected, dLocked, accRec, wRec>>

---------------------------------------------------------------------------
(* acc: loadPending without lock (review.ts:65), lockSource FOR KEY SHARE *)
(* (review.ts:70, events.ts:452-455), lockRecord following merges         *)
(* (review.ts:72, write.ts:148-162), loadPending FOR UPDATE (review.ts:75)*)
(* then writeFields as the user and mark the original superseded          *)
(* (review.ts:102-110).                                                   *)
AccRead ==
  /\ pc["acc"] = "start"
  /\ IF asr[2].st # "pending_review"
     THEN pc' = [pc EXCEPT !["acc"] = "aborted"] /\ UNCHANGED accRec
     ELSE pc' = [pc EXCEPT !["acc"] = "src"] /\ accRec' = asr[2].rec
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, recLock, eUpd, eShare, rowLock,
                 affected, dLocked, wRec>>

AccLockSource ==
  /\ pc["acc"] = "src"
  /\ eUpd = None
  /\ IF eDeleted
     THEN Abort("acc")
     ELSE /\ eShare' = eShare \cup {"acc"}
          /\ pc' = [pc EXCEPT !["acc"] = "rec"]
          /\ UNCHANGED <<recLock, rowLock, eUpd>>
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, affected, dLocked, accRec, wRec>>

(* lockRecord: resolve, lock, follow merged_into_id, refuse deleted. *)
LockRecStep(p, cur, setCur(_), next) ==
  /\ recLock[cur] \in {None, p}
  /\ recLock' = [recLock EXCEPT ![cur] = p]
  /\ IF mergedInto[cur] # None
     THEN setCur(mergedInto[cur]) /\ UNCHANGED pc
     ELSE IF deleted[cur]
          THEN pc' = [pc EXCEPT ![p] = "abortRec"] /\ setCur(cur)
          ELSE pc' = [pc EXCEPT ![p] = next] /\ setCur(cur)

SetAcc(r) == accRec' = r
SetW(r) == wRec' = r

AccLockRec ==
  /\ pc["acc"] = "rec"
  /\ LockRecStep("acc", accRec, SetAcc, "row")
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, eUpd, eShare, rowLock,
                 affected, dLocked, wRec>>

AccLockRow ==
  /\ pc["acc"] = "row"
  /\ rowLock[2] = None
  /\ IF asr[2].st # "pending_review" \/ asr[2].rec # accRec
     THEN Abort("acc")   \* not_pending / record_merged
     ELSE /\ rowLock' = [rowLock EXCEPT ![2] = "acc"]
          /\ pc' = [pc EXCEPT !["acc"] = "write"]
          /\ UNCHANGED <<recLock, eUpd, eShare>>
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, affected, dLocked, accRec, wRec>>

AccCommit ==
  /\ pc["acc"] = "write"
  /\ LET ins == [asr EXCEPT ![3] = Row(accRec, asr[2].src, USER, asr[2].obs, asr[2].val, "active")]
         re == Recompute(ins, accRec)
     IN /\ asr' = [re EXCEPT ![2].st = "superseded"]
        /\ data' = [data EXCEPT ![accRec] = WinnerVal(re, accRec)]
  /\ ReleaseAll("acc")
  /\ pc' = [pc EXCEPT !["acc"] = "done"]
  /\ UNCHANGED <<mergedInto, deleted, eDeleted, affected, dLocked, accRec, wRec>>

---------------------------------------------------------------------------
(* rej: SELECT ... FOR UPDATE (review.ts:125-129), check, UPDATE.         *)
RejLock ==
  /\ pc["rej"] = "start"
  /\ rowLock[2] = None
  /\ IF asr[2].st # "pending_review"
     THEN pc' = [pc EXCEPT !["rej"] = "aborted"] /\ UNCHANGED rowLock
     ELSE rowLock' = [rowLock EXCEPT ![2] = "rej"] /\ pc' = [pc EXCEPT !["rej"] = "write"]
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, recLock, eUpd, eShare,
                 affected, dLocked, accRec, wRec>>

RejCommit ==
  /\ pc["rej"] = "write"
  /\ asr' = [asr EXCEPT ![2].st = "rejected"]
  /\ ReleaseAll("rej")
  /\ pc' = [pc EXCEPT !["rej"] = "done"]
  /\ UNCHANGED <<data, mergedInto, deleted, eDeleted, affected, dLocked, accRec, wRec>>

---------------------------------------------------------------------------
(* agent: lockRecord(B) then writeFields (write.ts:363-409): review       *)
(* reason against the current winner, insert, recompute, update data.     *)
AgentStart ==
  /\ pc["agent"] = "start"
  /\ wRec' = "B"
  /\ pc' = [pc EXCEPT !["agent"] = "rec"]
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, recLock, eUpd, eShare, rowLock,
                 affected, dLocked, accRec>>

AgentLockRec ==
  /\ pc["agent"] = "rec"
  /\ LockRecStep("agent", wRec, SetW, "write")
  /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, eUpd, eShare, rowLock,
                 affected, dLocked, accRec>>

AgentCommit ==
  /\ pc["agent"] = "write"
  /\ LET w == WinnerId(asr, wRec)
         pending == w # 0 /\ asr[w].rank > AGENT /\ 3 > asr[w].obs /\ asr[w].val # "z"
         ins == [asr EXCEPT ![4] = Row(wRec, None, AGENT, 3, "z",
                                       IF pending THEN "pending_review" ELSE "active")]
         re == IF pending THEN ins ELSE Recompute(ins, wRec)
     IN /\ asr' = re
        /\ data' = [data EXCEPT ![wRec] = WinnerVal(re, wRec)]
  /\ ReleaseAll("agent")
  /\ pc' = [pc EXCEPT !["agent"] = "done"]
  /\ UNCHANGED <<mergedInto, deleted, eDeleted, affected, dLocked, accRec, wRec>>

AbortRec ==
  \E p \in {"acc", "agent"} :
    /\ pc[p] = "abortRec"
    /\ Abort(p)
    /\ UNCHANGED <<asr, data, mergedInto, deleted, eDeleted, affected, dLocked, accRec, wRec>>

Next ==
  \/ MergeLock \/ MergeCommit
  \/ DelLockE \/ DelSelectAffected \/ DelLockAffected \/ DelRecheck \/ DelRetractCommit
  \/ AccRead \/ AccLockSource \/ AccLockRec \/ AccLockRow \/ AccCommit
  \/ RejLock \/ RejCommit
  \/ AgentStart \/ AgentLockRec \/ AgentCommit
  \/ AbortRec

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
(* Committed-state invariants. Checked only where no transaction holds    *)
(* uncommitted writes, which in this model is every state: writes happen  *)
(* only in commit steps.                                                  *)

(* Rule 2.4: records.data is the winner of the eligible assertions. *)
DataDerived ==
  \A r \in Recs : ~deleted[r] => data[r] = WinnerVal(asr, r)

(* Exactly one active assertion iff there is an eligible one (rule 2.4). *)
OneActive ==
  \A r \in Recs : ~deleted[r] =>
    Cardinality({i \in Ids : asr[i].rec = r /\ asr[i].st = "active"})
      = IF EligOn(asr, r) = {} THEN 0 ELSE 1

(* A retracted source leaves no counting or pending claim (rule 2.4). *)
NoClaimFromDeletedSource ==
  eDeleted => \A i \in Ids : asr[i].src = "E" => asr[i].st \notin Live

(* A rejected assertion is never also accepted. *)
RejectXorAccept == ~(asr[2].st = "rejected" /\ asr[3].st # "none")

(* An acceptance never lands on a merged-away or deleted record. *)
AcceptOnLive == asr[3].st # "none" => asr[3].rec \in Recs

TypeOK ==
  /\ \A i \in Ids : asr[i].st \in Live \cup {"rejected", "retracted", "none"}
  /\ \A r \in Recs : recLock[r] \in Procs \cup {None}
=============================================================================
