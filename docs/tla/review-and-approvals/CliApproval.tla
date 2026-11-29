------------------------------ MODULE CliApproval ------------------------------
(***************************************************************************)
(* cli_approvals.status for one `action` approval X and one `elevation`    *)
(* approval L of the same CLI login (packages/server/src/accounts/         *)
(* cli-approvals.ts, cli-logins.ts).                                       *)
(*                                                                         *)
(* Actors                                                                  *)
(*   approve, deny  decideApproval (cli-approvals.ts:213-253), browser     *)
(*   c1, c2         confirmAction on X (cli-approvals.ts:302-330), the     *)
(*                  protected write in the same transaction, then COMMIT   *)
(*                  or ROLLBACK                                            *)
(*   el             accountElevation on L (cli-approvals.ts:255-280) and a *)
(*                  protected write                                        *)
(*   endEl          endElevation(L) (cli-approvals.ts:137-148)             *)
(*   revoke         revokeCliLogin (cli-logins.ts:83-97)                   *)
(*   time           expires_at passing (clock_timestamp() is per statement)*)
(*                                                                         *)
(* Locks: cli_logins row: FOR SHARE (lockCliLogin, cli-logins.ts:74-81)    *)
(* vs the UPDATE in revokeCliLogin. Approval rows: FOR UPDATE / FOR SHARE  *)
(* vs UPDATE. All transactions are READ COMMITTED; a guarded UPDATE that   *)
(* waited for a row lock re-evaluates its WHERE on the newest version.     *)
(* A transaction's writes are applied when made and undone on ROLLBACK;    *)
(* nobody reads them before COMMIT except through the locks modeled here.  *)
(***************************************************************************)
EXTENDS Integers

None == "none"
Deciders == {"approve", "deny"}
Users == {"c1", "c2"}
Procs == Deciders \cup Users \cup {"el", "endEl", "revoke"}

VARIABLES
  stX, expX,     \* X.status, X.expires_at <= now
  stL, expL,     \* L.status (starts approved), L.expires_at <= now
  revoked,       \* cli_logins.revoked_at is not null (committed)
  loginShare,    \* holders of FOR SHARE on the login row
  loginUpd,      \* holder of the UPDATE row lock on the login
  lockX,         \* row lock holder on X (FOR UPDATE / UPDATE)
  lockLUpd,      \* FOR UPDATE / UPDATE holder on L
  lockLShare,    \* FOR SHARE holders on L
  pc,
  undo,          \* [Users -> status to restore on ROLLBACK]
  actions,       \* committed protected writes that used X
  badUse,        \* a committed write used X when it was not usable
  elActs,        \* committed protected writes under elevation L
  endedAt        \* elActs when endEl committed (-1 before)

vars == <<stX, expX, stL, expL, revoked, loginShare, loginUpd, lockX, lockLUpd,
          lockLShare, pc, undo, actions, badUse, elActs, endedAt>>

Init ==
  /\ stX = "pending" /\ expX = FALSE
  /\ stL = "approved" /\ expL = FALSE
  /\ revoked = FALSE
  /\ loginShare = {} /\ loginUpd = None
  /\ lockX = None /\ lockLUpd = None /\ lockLShare = {}
  /\ pc = [p \in Procs |-> "start"]
  /\ undo = [u \in Users |-> None]
  /\ actions = 0 /\ badUse = FALSE /\ elActs = 0 /\ endedAt = -1

Release(p) ==
  /\ loginShare' = loginShare \ {p}
  /\ loginUpd' = IF loginUpd = p THEN None ELSE loginUpd
  /\ lockX' = IF lockX = p THEN None ELSE lockX
  /\ lockLUpd' = IF lockLUpd = p THEN None ELSE lockLUpd
  /\ lockLShare' = lockLShare \ {p}

Finish(p, label) == Release(p) /\ pc' = [pc EXCEPT ![p] = label]

(* lockCliLogin: SELECT ... l.revoked_at is null FOR SHARE OF l. *)
LockLogin(p, next) ==
  /\ pc[p] = "login"
  /\ loginUpd = None
  /\ IF revoked
     THEN Finish(p, "aborted")
     ELSE /\ loginShare' = loginShare \cup {p}
          /\ pc' = [pc EXCEPT ![p] = next]
          /\ UNCHANGED <<loginUpd, lockX, lockLUpd, lockLShare>>
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, undo, actions, badUse, elActs, endedAt>>

---------------------------------------------------------------------------
(* decideApproval: browserApproval read (joins revoked_at is null), then  *)
(* lockCliLogin, then SELECT FOR UPDATE, then the guarded UPDATE.         *)
DecRead(p) ==
  /\ pc[p] = "start"
  /\ pc' = [pc EXCEPT ![p] = IF revoked THEN "aborted" ELSE "login"]
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, loginShare, loginUpd, lockX, lockLUpd,
                 lockLShare, undo, actions, badUse, elActs, endedAt>>

DecLockRow(p) ==
  /\ pc[p] = "row"
  /\ lockX = None
  /\ lockX' = p
  /\ pc' = [pc EXCEPT ![p] = "update"]
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, loginShare, loginUpd, lockLUpd, lockLShare,
                 undo, actions, badUse, elActs, endedAt>>

DecUpdate(p) ==
  /\ pc[p] = "update"
  /\ IF stX = "pending" /\ ~expX
     THEN /\ stX' = IF p = "approve" THEN "approved" ELSE "denied"
          /\ expX' = FALSE   \* approval sets expires_at = now + 10 minutes
          /\ Finish(p, "done")
     ELSE /\ UNCHANGED <<stX, expX>>
          /\ Finish(p, "aborted")   \* 409 approval_closed
  /\ UNCHANGED <<stL, expL, revoked, undo, actions, badUse, elActs, endedAt>>

---------------------------------------------------------------------------
(* confirmAction on X: lockCliLogin, SELECT FOR UPDATE, guarded UPDATE to *)
(* used, then the protected write, then COMMIT or ROLLBACK.               *)
UStart(u) ==
  /\ pc[u] = "start"
  /\ pc' = [pc EXCEPT ![u] = "login"]
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, loginShare, loginUpd, lockX, lockLUpd,
                 lockLShare, undo, actions, badUse, elActs, endedAt>>

ULockUse(u) ==
  /\ pc[u] = "row"
  /\ lockX = None
  /\ lockX' = u
  /\ IF stX = "approved" /\ ~expX
     THEN /\ undo' = [undo EXCEPT ![u] = stX]
          /\ stX' = "used"
          /\ pc' = [pc EXCEPT ![u] = "write"]
     ELSE /\ UNCHANGED <<undo, stX>>
          /\ pc' = [pc EXCEPT ![u] = "fail"]   \* 409 approval_invalid -> rollback
  /\ UNCHANGED <<expX, stL, expL, revoked, loginShare, loginUpd, lockLUpd, lockLShare,
                 actions, badUse, elActs, endedAt>>

UFail(u) ==
  /\ pc[u] = "fail"
  /\ Finish(u, "aborted")
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, undo, actions, badUse, elActs, endedAt>>

UCommit(u) ==
  /\ pc[u] = "write"
  /\ actions' = actions + 1
  /\ badUse' = (badUse \/ revoked \/ undo[u] # "approved")
  /\ Finish(u, "done")
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, undo, elActs, endedAt>>

URollback(u) ==   \* the protected write failed: the whole transaction rolls back
  /\ pc[u] = "write"
  /\ stX' = undo[u]
  /\ Finish(u, "aborted")
  /\ UNCHANGED <<expX, stL, expL, revoked, undo, actions, badUse, elActs, endedAt>>

---------------------------------------------------------------------------
(* accountElevation: lockCliLogin, SELECT ... status='approved' and not   *)
(* expired FOR SHARE, then the protected write and COMMIT.                *)
ElStart ==
  /\ pc["el"] = "start"
  /\ pc' = [pc EXCEPT !["el"] = "login"]
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, loginShare, loginUpd, lockX, lockLUpd,
                 lockLShare, undo, actions, badUse, elActs, endedAt>>

ElCheck ==
  /\ pc["el"] = "row"
  /\ lockLUpd = None
  /\ IF stL = "approved" /\ ~expL
     THEN /\ lockLShare' = lockLShare \cup {"el"}
          /\ pc' = [pc EXCEPT !["el"] = "write"]
          /\ UNCHANGED <<loginShare, loginUpd, lockX, lockLUpd>>
     ELSE Finish("el", "aborted")   \* 403 elevation_required
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, undo, actions, badUse, elActs, endedAt>>

ElCommit ==
  /\ pc["el"] = "write"
  /\ elActs' = elActs + 1
  /\ Finish("el", "done")
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, undo, actions, badUse, endedAt>>

(* endElevation: SELECT ... FOR UPDATE OF a, then guarded UPDATE. *)
EndLock ==
  /\ pc["endEl"] = "start"
  /\ lockLUpd = None /\ lockLShare = {}
  /\ lockLUpd' = "endEl"
  /\ pc' = [pc EXCEPT !["endEl"] = "update"]
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, loginShare, loginUpd, lockX, lockLShare,
                 undo, actions, badUse, elActs, endedAt>>

EndUpdate ==
  /\ pc["endEl"] = "update"
  /\ IF stL \in {"pending", "approved"} /\ ~expL
     THEN stL' = "ended" /\ endedAt' = elActs /\ Finish("endEl", "done")
     ELSE UNCHANGED <<stL, endedAt>> /\ Finish("endEl", "aborted")
  /\ UNCHANGED <<stX, expX, expL, revoked, undo, actions, badUse, elActs>>

---------------------------------------------------------------------------
(* revokeCliLogin: UPDATE cli_logins (waits for FOR SHARE holders), then  *)
(* UPDATE cli_approvals ... status in (pending, approved) -> ended, which *)
(* waits for each row lock and re-evaluates; then COMMIT.                 *)
RevLogin ==
  /\ pc["revoke"] = "start"
  /\ loginUpd = None /\ loginShare = {}
  /\ loginUpd' = "revoke"
  /\ pc' = [pc EXCEPT !["revoke"] = "approvals"]
  /\ UNCHANGED <<stX, expX, stL, expL, revoked, loginShare, lockX, lockLUpd, lockLShare,
                 undo, actions, badUse, elActs, endedAt>>

RevApprovals ==
  /\ pc["revoke"] = "approvals"
  /\ lockX \in {None, "revoke"} /\ lockLUpd \in {None, "revoke"} /\ lockLShare = {}
  /\ stX' = IF stX \in {"pending", "approved"} /\ ~expX THEN "ended" ELSE stX
  /\ stL' = IF stL \in {"pending", "approved"} /\ ~expL THEN "ended" ELSE stL
  /\ revoked' = TRUE
  /\ endedAt' = IF endedAt = -1 /\ stL # "ended" THEN elActs ELSE endedAt
  /\ Finish("revoke", "done")
  /\ UNCHANGED <<expX, expL, undo, actions, badUse, elActs>>

Expire ==
  /\ \/ ~expX /\ expX' = TRUE /\ UNCHANGED expL
     \/ ~expL /\ expL' = TRUE /\ UNCHANGED expX
  /\ UNCHANGED <<stX, stL, revoked, loginShare, loginUpd, lockX, lockLUpd, lockLShare, pc,
                 undo, actions, badUse, elActs, endedAt>>

Next ==
  \/ \E p \in Deciders : DecRead(p) \/ LockLogin(p, "row") \/ DecLockRow(p) \/ DecUpdate(p)
  \/ \E u \in Users : UStart(u) \/ LockLogin(u, "row") \/ ULockUse(u) \/ UFail(u)
                      \/ UCommit(u) \/ URollback(u)
  \/ ElStart \/ LockLogin("el", "row") \/ ElCheck \/ ElCommit
  \/ EndLock \/ EndUpdate
  \/ RevLogin \/ RevApprovals
  \/ Expire

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
UsedAtMostOnce == actions <= 1
NeverUsedUnlessApprovedAndLive == ~badUse
(* A committed use leaves X `used`; a denied or ended X was never used. *)
UsedMeansUsed == actions = 1 => stX = "used"
DeniedNeverUsed == stX \in {"denied", "ended"} => actions = 0
(* Once endElevation or revoke committed, no write commits under L.     *)
NoElevatedWriteAfterEnd == endedAt # -1 => elActs = endedAt
(* Terminal states are terminal (checked as an action property). *)
Terminal == {"denied", "used", "ended"}
(* X's committed status: an in-flight `used` is undone on ROLLBACK. *)
CommittedX == IF \E u \in Users : pc[u] = "write" THEN "approved" ELSE stX
TerminalStays ==
  [][ (CommittedX \in Terminal => CommittedX' = CommittedX) /\ (stL \in Terminal => stL' = stL) ]_vars
=============================================================================
