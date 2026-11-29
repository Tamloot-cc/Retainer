---------------------------- MODULE Files ----------------------------
(***************************************************************************)
(* One file row (files.state), its deletion job (file_deletions), its      *)
(* references (file_references) and its bytes in storage, with the actors *)
(* that move them: upload PUT, finalize, record attach, orphan collector,  *)
(* forget, and two deletion workers. One action per DB statement or        *)
(* storage call; see README.md for the code location of each action.       *)
(*                                                                         *)
(* Postgres semantics that matter (READ COMMITTED, enforced by             *)
(* drizzle/0146_writer_admission.sql):                                     *)
(*  - a statement reads a snapshot taken when it starts;                   *)
(*  - FOR UPDATE SKIP LOCKED skips a row whose lock is held *now*; if the  *)
(*    holder already committed and the row was not updated, the lock is    *)
(*    taken and NO recheck happens, so a NOT EXISTS subquery evaluated on  *)
(*    the older snapshot is not re-evaluated;                              *)
(*  - forget holds the privacy lock exclusively; record writes and the     *)
(*    collector hold it shared, so forget is serialized against both.      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  Workers,        \* deletion workers, e.g. {w1, w2}
  CollectorFix,   \* TRUE: collector rechecks references after locking (suggested fix)
  LocalSidecar,   \* TRUE: local adapter writes a .metadata sidecar after linking bytes
  SidecarFix,     \* TRUE: link and sidecar run under the key's lock, so erasure can't fall between
  MaxFence

VARIABLES
  \* shared state
  state,        \* files.state: "pending" | "ready" | "erasing" | "erased"
  expired,      \* files.expires_at <= now
  refC,         \* a committed file_references row exists
  refU,         \* the attacher's uncommitted file_references row exists
  shareLock,    \* attacher holds FOR SHARE on the file row
  job,          \* file_deletions.status: "none" | "queued" | "running" | "succeeded"
  fence,        \* file_deletions.fence
  leaseValid,   \* file_deletions.lease_until > now
  blob,         \* bytes at object_key: "none" | "content" | "barrier"
  sidecar,      \* local adapter <key>.metadata exists (holds mediaType)
  \* actor-local state
  upc,          \* upload PUT: "idle" | "linked" | "done"
  fpc, fHead,   \* finalize: "idle" | "headed" | "done"; what HEAD saw
  apc,          \* attacher: "idle" | "inserted" | "done"
  cpc, cSnap,   \* collector: "idle" | "scanned"; snapshot row it would lock
  wpc, wFence, wOk, \* workers
  everErasing   \* history: file has entered erasing/erased

vars == <<state, expired, refC, refU, shareLock, job, fence, leaseValid, blob,
          sidecar, upc, fpc, fHead, apc, cpc, cSnap, wpc, wFence, wOk, everErasing>>

Init ==
  /\ state = "pending" /\ expired = FALSE /\ refC = FALSE /\ refU = FALSE
  /\ shareLock = FALSE /\ job = "none" /\ fence = 0 /\ leaseValid = FALSE
  /\ blob = "none" /\ sidecar = FALSE
  /\ upc = "idle" /\ fpc = "idle" /\ fHead = "none" /\ apc = "idle"
  /\ cpc = "idle" /\ cSnap = FALSE
  /\ wpc = [w \in Workers |-> "idle"] /\ wFence = [w \in Workers |-> 0]
  /\ wOk = [w \in Workers |-> FALSE] /\ everErasing = FALSE

\* queueFileErasure (files/erasure.ts:28-34): insert job on conflict do nothing,
\* then state:='erasing' where state<>'erased'. Same transaction.
Queue(s) == IF s = "erased" THEN "erased" ELSE "erasing"
QueueJob(j) == IF j = "none" THEN "queued" ELSE j

\* ---- time ----
Expire == /\ ~expired /\ expired' = TRUE
          /\ UNCHANGED <<state, refC, refU, shareLock, job, fence, leaseValid, blob,
                         sidecar, upc, fpc, fHead, apc, cpc, cSnap, wpc, wFence, wOk, everErasing>>

\* ---- upload PUT to the signed URL (file-storage/local.ts:225-261, s3.ts:29-58) ----
\* The link (local) / If-None-Match:* PUT (S3) is exclusive: only when no object exists.
PutLink == /\ upc = "idle" /\ blob = "none"
           /\ blob' = "content"
           /\ upc' = IF LocalSidecar /\ ~SidecarFix THEN "linked" ELSE "done"
           /\ sidecar' = (LocalSidecar /\ SidecarFix) \/ sidecar
           /\ UNCHANGED <<state, expired, refC, refU, shareLock, job, fence, leaseValid,
                          fpc, fHead, apc, cpc, cSnap, wpc, wFence, wOk, everErasing>>
\* local.ts:254 open(`${path}.metadata`,'wx') after link: not exclusive with erase
PutSidecar == /\ upc = "linked"
              /\ sidecar' = TRUE /\ upc' = "done"
              /\ UNCHANGED <<state, expired, refC, refU, shareLock, job, fence, leaseValid,
                             blob, fpc, fHead, apc, cpc, cSnap, wpc, wFence, wOk, everErasing>>

\* ---- finalize (files/service.ts:134-175) ----
FinHead == /\ fpc = "idle"                 \* service.ts:143, outside any transaction
           /\ fHead' = blob /\ fpc' = "headed"
           /\ UNCHANGED <<state, expired, refC, refU, shareLock, job, fence, leaseValid, blob,
                          sidecar, upc, apc, cpc, cSnap, wpc, wFence, wOk, everErasing>>
\* service.ts:162-169: select ... for update; state in (pending,ready); expiry check; set ready
FinTx == /\ fpc = "headed" /\ ~shareLock
         /\ fpc' = "done"
         /\ state' = IF fHead = "content" /\ state \in {"pending", "ready"}
                        /\ ~(state = "pending" /\ expired)
                     THEN "ready" ELSE state
         /\ UNCHANGED <<expired, refC, refU, shareLock, job, fence, leaseValid, blob,
                        sidecar, upc, fHead, apc, cpc, cSnap, wpc, wFence, wOk, everErasing>>

\* ---- record write attaching the file (records/write.ts:354,390) ----
\* Holds privacy lock shared for the whole transaction (lockForWrite).
\* references.ts:34 select ... for share; requires state='ready'. Expiry is not checked.
AttLock == /\ apc = "idle"   \* the collector's FOR UPDATE is only held inside its atomic step
           /\ state = "ready"
           /\ shareLock' = TRUE /\ refU' = TRUE /\ apc' = "inserted"   \* references.ts:84 insert
           /\ UNCHANGED <<state, expired, refC, job, fence, leaseValid, blob, sidecar,
                          upc, fpc, fHead, cpc, cSnap, wpc, wFence, wOk, everErasing>>
AttCommit == /\ apc = "inserted"
             /\ refC' = TRUE /\ refU' = FALSE /\ shareLock' = FALSE /\ apc' = "done"
             /\ UNCHANGED <<state, expired, job, fence, leaseValid, blob, sidecar,
                            upc, fpc, fHead, cpc, cSnap, wpc, wFence, wOk, everErasing>>

\* ---- orphan collector (worker/files.ts:32-44) ----
\* Statement start: snapshot evaluates state/expiry/NOT EXISTS(refs) (files.ts:36-37).
CollScan == /\ cpc = "idle"
            /\ cSnap' = (state \in {"pending", "ready"} /\ expired /\ ~refC)
            /\ cpc' = "scanned"
            /\ UNCHANGED <<state, expired, refC, refU, shareLock, job, fence, leaseValid, blob,
                           sidecar, upc, fpc, fHead, apc, wpc, wFence, wOk, everErasing>>
\* LockRows: skip if FOR SHARE is held now; otherwise lock. EPQ re-checks only the
\* file row's own columns, and only if the row was updated (finalize can't change the
\* outcome; forget is excluded by the privacy lock). Then queueFileErasure and commit.
CollLockQueue ==
  /\ cpc = "scanned"
  /\ cpc' = "idle"
  /\ LET take == cSnap /\ ~shareLock /\ state \in {"pending", "ready"}
                 /\ (CollectorFix => ~refC)   \* fix: second statement, fresh snapshot
     IN /\ state' = IF take THEN Queue(state) ELSE state
        /\ job' = IF take THEN QueueJob(job) ELSE job
        /\ everErasing' = (everErasing \/ take)
  /\ UNCHANGED <<expired, refC, refU, shareLock, fence, leaseValid, blob, sidecar,
                 upc, fpc, fHead, apc, cSnap, wpc, wFence, wOk>>

\* ---- forget (privacy/forget.ts:134,184; files/erasure.ts:10-54) ----
\* Exclusive privacy lock: no record write or collector pass is in flight.
\* Collects referenced (or source-bound) files, queues erasure, removes refs.
Forget == /\ apc \in {"idle", "done"} /\ cpc = "idle"
          /\ state # "erased"
          /\ state' = Queue(state) /\ job' = QueueJob(job)
          /\ refC' = FALSE /\ everErasing' = TRUE
          /\ UNCHANGED <<expired, refU, shareLock, fence, leaseValid, blob, sidecar,
                         upc, fpc, fHead, apc, cpc, cSnap, wpc, wFence, wOk>>

\* ---- deletion workers (worker/files.ts:47-81) ----
\* files.ts:48-57: one transaction, FOR UPDATE SKIP LOCKED, then claim with fence+1.
Claim(w) == /\ wpc[w] = "idle" /\ fence < MaxFence
            /\ (job = "queued" \/ (job = "running" /\ ~leaseValid))
            /\ job' = "running" /\ fence' = fence + 1 /\ leaseValid' = TRUE
            /\ wFence' = [wFence EXCEPT ![w] = fence + 1] /\ wpc' = [wpc EXCEPT ![w] = "erase"]
            /\ UNCHANGED <<state, expired, refC, refU, shareLock, blob, sidecar,
                           upc, fpc, fHead, apc, cpc, cSnap, wOk, everErasing>>
\* files.ts:62 storage.erase, no DB transaction. Success writes a zero-byte barrier
\* (s3.ts:99-108, local.ts:209-219 which also unlinks the sidecar). Failure changes nothing.
Erase(w) == /\ wpc[w] = "erase"
            /\ \/ /\ blob' = "barrier" /\ sidecar' = FALSE /\ wOk' = [wOk EXCEPT ![w] = TRUE]
               \/ /\ UNCHANGED <<blob, sidecar>> /\ wOk' = [wOk EXCEPT ![w] = FALSE]
            /\ wpc' = [wpc EXCEPT ![w] = "ack"]
            /\ UNCHANGED <<state, expired, refC, refU, shareLock, job, fence, leaseValid,
                           upc, fpc, fHead, apc, cpc, cSnap, wFence, everErasing>>
\* files.ts:73-81: fenced ack; on success files erasing->erased in the same transaction.
Ack(w) == /\ wpc[w] = "ack"
          /\ wpc' = [wpc EXCEPT ![w] = "idle"]
          /\ IF job = "running" /\ fence = wFence[w] /\ leaseValid
             THEN /\ job' = IF wOk[w] THEN "succeeded" ELSE "queued"
                  /\ leaseValid' = FALSE
                  /\ state' = IF wOk[w] /\ state = "erasing" THEN "erased" ELSE state
             ELSE UNCHANGED <<job, leaseValid, state>>
          /\ UNCHANGED <<expired, refC, refU, shareLock, fence, blob, sidecar,
                         upc, fpc, fHead, apc, cpc, cSnap, wFence, wOk, everErasing>>
\* A worker may crash between any two steps; its claim survives as a running lease.
Crash(w) == /\ wpc[w] \in {"erase", "ack"} /\ wpc' = [wpc EXCEPT ![w] = "idle"]
            /\ UNCHANGED <<state, expired, refC, refU, shareLock, job, fence, leaseValid, blob,
                           sidecar, upc, fpc, fHead, apc, cpc, cSnap, wFence, wOk, everErasing>>
LeaseExpires == /\ job = "running" /\ leaseValid /\ leaseValid' = FALSE
                /\ UNCHANGED <<state, expired, refC, refU, shareLock, job, fence, blob, sidecar,
                               upc, fpc, fHead, apc, cpc, cSnap, wpc, wFence, wOk, everErasing>>

Next == \/ Expire \/ PutLink \/ PutSidecar \/ FinHead \/ FinTx \/ AttLock \/ AttCommit
        \/ CollScan \/ CollLockQueue \/ Forget \/ LeaseExpires
        \/ \E w \in Workers : Claim(w) \/ Erase(w) \/ Ack(w) \/ Crash(w)

Spec == Init /\ [][Next]_vars

\* ---------------- properties ----------------
TypeOK == /\ state \in {"pending", "ready", "erasing", "erased"}
          /\ job \in {"none", "queued", "running", "succeeded"}
          /\ blob \in {"none", "content", "barrier"}

\* A file being or having been erased has no committed reference to it (forget removes
\* them; the collector must only take unreferenced files; attach requires 'ready').
NoReferenceToErased == state \in {"erasing", "erased"} => ~refC

\* A ready file referenced by a record has its bytes.
ReadyReferencedHasBlob == (state = "ready" /\ refC) => blob = "content"

\* Once erased, neither content nor content metadata remains in storage.
ErasedHasNoContent == state = "erased" => blob # "content"
ErasedHasNoSidecar == state = "erased" => ~sidecar

\* Erasure is never undone (finalize/collector/attach cannot resurrect it).
NoResurrection == everErasing => state \in {"erasing", "erased"}

\* An erasing file always has a pending deletion obligation.
JobNotLost == state = "erasing" => job \in {"queued", "running"}
\* A succeeded job means the file row is erased.
SucceededMeansErased == job = "succeeded" => state = "erased"
=============================================================================
