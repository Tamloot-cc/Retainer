-------------------------- MODULE WebhookBindings --------------------------
(***************************************************************************)
(* webhook_bindings.state (pending/active/retired) for one registration    *)
(* and one route, installed in two workspaces (I1, I2) that can verify the *)
(* same provider accounts. The account hint is the provider identity, so  *)
(* both workspaces hash the same hint for the same account.               *)
(*                                                                         *)
(* Setup operations (prepare/bind/retire) run in a setup run's transaction *)
(* holding lockQueue(installation) exclusive and lockExtension shared      *)
(* (webhooks/service.ts:183-186, admission.ts:19); disconnect, uninstall   *)
(* and privacy erasure hold lockExtension exclusive (sources/service.ts:206)*)
(* or the privacy lock exclusive. So per installation every operation is   *)
(* one atomic step. Across installations only the partial unique indexes   *)
(* (schema.ts webhook_bindings_install_route_uq / _account_uq) interact;  *)
(* a unique violation aborts the whole transaction (23505 -> 409).         *)
(*                                                                         *)
(* Delivery is two steps: locate (retainer_webhook_candidate, outside any *)
(* transaction, webhooks/service.ts:312-334), verify, then accept in a    *)
(* transaction that re-checks the binding (webhooks/service.ts:357-406).  *)
(*                                                                         *)
(* UniqueHint = FALSE drops webhook_bindings_account_uq (mutation check).  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Insts, Accounts, MaxGen, MaxBindings, UniqueHint

NONE == "none"
NoSB == [acct |-> NONE, gen |-> 0]   \* no source_bindings row

VARIABLES
  b,        \* binding rows: [id |-> [inst, st, acct, gen]]
  nextId,
  gen,      \* extension_installations.generation
  istate,   \* "active" | "disabled" | "uninstalled"
  sb,       \* source_bindings: inst -> [acct, gen] or NONE
  dpc, dcand, dhint, \* one in-flight delivery
  accepted  \* TRUE once a delivery was accepted for the wrong account

vars == <<b, nextId, gen, istate, sb, dpc, dcand, dhint, accepted>>

Ids == 1..MaxBindings
Init ==
  /\ b = [i \in {} |-> NONE]
  /\ nextId = 1
  /\ gen = [i \in Insts |-> 1]
  /\ istate = [i \in Insts |-> "active"]
  /\ sb = [i \in Insts |-> NoSB]
  /\ dpc = "idle" /\ dcand = 0 /\ dhint = NONE
  /\ accepted = FALSE

Rows == DOMAIN b
NonRetired(i) == {x \in Rows : b[x].inst = i /\ b[x].st # "retired"}
ActiveFor(a) == {x \in Rows : b[x].st = "active" /\ b[x].acct = a}

\* account_uq: (registration, route, account_hint_hash) where active
HintOK(nb) ==
  UniqueHint =>
    \A a \in Accounts :
      Cardinality({x \in DOMAIN nb : nb[x].st = "active" /\ nb[x].acct = a}) <= 1

Upd(f, x, v) == [y \in DOMAIN f \cup {x} |-> IF y = x THEN v ELSE f[y]]

\* A setup run is admitted only while the installation is active
\* (admitRun generation check, admission.ts:35).
Admitted(i) == istate[i] = "active"

-----------------------------------------------------------------------------
\* sources/service.ts:140-197 verify(): bind the source account (same gen)
Verify(i, a) ==
  /\ Admitted(i) /\ sb[i] = NoSB
  /\ sb' = [sb EXCEPT ![i] = [acct |-> a, gen |-> gen[i]]]
  /\ UNCHANGED <<b, nextId, gen, istate, dpc, dcand, dhint, accepted>>

\* webhooks/service.ts:212-229 prepare()
Prepare(i) ==
  /\ Admitted(i)
  /\ IF NonRetired(i) # {}
     THEN LET x == CHOOSE y \in NonRetired(i) : TRUE IN
          /\ b' = IF b[x].st = "pending" THEN [b EXCEPT ![x].gen = gen[i]] ELSE b
          /\ UNCHANGED nextId
     ELSE /\ nextId <= MaxBindings
          /\ b' = Upd(b, nextId, [inst |-> i, st |-> "pending", acct |-> NONE, gen |-> gen[i]])
          /\ nextId' = nextId + 1
  /\ UNCHANGED <<gen, istate, sb, dpc, dcand, dhint, accepted>>

\* webhooks/service.ts:230-265 bind(): 233-242 source binding of this gen,
\* 253 retire an active row of another account, 254-262 activate/insert.
Bind(i) ==
  /\ Admitted(i) /\ sb[i] # NoSB /\ sb[i].gen = gen[i]
  /\ LET a == sb[i].acct
         b1 == [x \in Rows |->
                  IF b[x].inst = i /\ b[x].st = "active" /\ b[x].acct # a
                  THEN [b[x] EXCEPT !.st = "retired"] ELSE b[x]]
         ex == {x \in Rows : b1[x].inst = i /\ b1[x].st # "retired"}
     IN
     IF ex # {}
     THEN LET x == CHOOSE y \in ex : TRUE
              nb == [b1 EXCEPT ![x] = [inst |-> i, st |-> "active", acct |-> a, gen |-> gen[i]]]
          IN /\ IF HintOK(nb) THEN b' = nb ELSE b' = b   \* 23505 rolls back
             /\ UNCHANGED nextId
     ELSE /\ nextId <= MaxBindings
          /\ LET nb == Upd(b1, nextId, [inst |-> i, st |-> "active", acct |-> a, gen |-> gen[i]])
             IN IF HintOK(nb) THEN b' = nb /\ nextId' = nextId + 1
                ELSE b' = b /\ UNCHANGED nextId
  /\ UNCHANGED <<gen, istate, sb, dpc, dcand, dhint, accepted>>

\* webhooks/service.ts:267-274 retire()
Retire(i) ==
  /\ Admitted(i)
  /\ b' = [x \in Rows |-> IF b[x].inst = i /\ b[x].st # "retired"
                            THEN [b[x] EXCEPT !.st = "retired"] ELSE b[x]]
  /\ UNCHANGED <<nextId, gen, istate, sb, dpc, dcand, dhint, accepted>>

\* sources/service.ts:199-216 disconnect(): delete source_bindings, retire
\* all, disable, generation+1. extensions/service.ts:2306-2308 uninstall
\* also retires. Re-enable keeps the generation bump.
Disconnect(i) ==
  /\ istate[i] = "active" /\ gen[i] < MaxGen
  /\ sb' = [sb EXCEPT ![i] = NoSB]
  /\ b' = [x \in Rows |-> IF b[x].inst = i /\ b[x].st # "retired"
                            THEN [b[x] EXCEPT !.st = "retired"] ELSE b[x]]
  /\ gen' = [gen EXCEPT ![i] = gen[i] + 1]
  /\ istate' = [istate EXCEPT ![i] = "disabled"]
  /\ UNCHANGED <<nextId, dpc, dcand, dhint, accepted>>

Enable(i) ==
  /\ istate[i] = "disabled"
  /\ istate' = [istate EXCEPT ![i] = "active"]
  /\ UNCHANGED <<b, nextId, gen, sb, dpc, dcand, dhint, accepted>>

\* privacy/extension-erasure.ts:46-50: generation+1 for installation,
\* source_bindings and every non-retired webhook binding, in one tx.
Erase(i) ==
  /\ gen[i] < MaxGen
  /\ gen' = [gen EXCEPT ![i] = gen[i] + 1]
  /\ sb' = IF sb[i] = NoSB THEN sb ELSE [sb EXCEPT ![i].gen = gen[i] + 1]
  /\ b' = [x \in Rows |-> IF b[x].inst = i /\ b[x].st # "retired"
                            THEN [b[x] EXCEPT !.gen = gen[i] + 1] ELSE b[x]]
  /\ UNCHANGED <<nextId, istate, dpc, dcand, dhint, accepted>>

-----------------------------------------------------------------------------
\* drizzle 0070 retainer_webhook_candidate: active, installation state and
\* generation match, source binding for that account and generation.
Candidates(a) ==
  {x \in Rows : /\ b[x].st = "active" /\ b[x].acct = a
                /\ istate[b[x].inst] = "active" /\ b[x].gen = gen[b[x].inst]
                /\ sb[b[x].inst] # NoSB /\ sb[b[x].inst].acct = a
                /\ sb[b[x].inst].gen = b[x].gen}

\* Locate by account hint; rows.length must be exactly 1 (service.ts:332)
Locate(a) ==
  /\ dpc = "idle"
  /\ Cardinality(Candidates(a)) = 1
  /\ dcand' = CHOOSE x \in Candidates(a) : TRUE
  /\ dhint' = a
  /\ dpc' = "located"
  /\ UNCHANGED <<b, nextId, gen, istate, sb, accepted>>

\* accept(): service.ts:368-376 re-checks binding active, generation and
\* release, installation active, source binding, under lockExtension shared.
Accept ==
  /\ dpc = "located"
  /\ LET x == dcand IN
     IF /\ b[x].st = "active" /\ b[x].gen = gen[b[x].inst]
        /\ istate[b[x].inst] = "active"
        /\ sb[b[x].inst] # NoSB /\ sb[b[x].inst].gen = b[x].gen
        /\ sb[b[x].inst].acct = b[x].acct
     THEN accepted' = (accepted \/ b[x].acct # dhint \/ sb[b[x].inst].acct # dhint)
     ELSE UNCHANGED accepted   \* 410 binding_revoked
  /\ dpc' = "idle"
  /\ UNCHANGED <<b, nextId, gen, istate, sb, dcand, dhint>>

Next ==
  \/ \E i \in Insts, a \in Accounts : Verify(i, a)
  \/ \E i \in Insts : Prepare(i) \/ Bind(i) \/ Retire(i) \/ Disconnect(i)
                     \/ Enable(i) \/ Erase(i)
  \/ \E a \in Accounts : Locate(a)
  \/ Accept

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
AtMostOneActivePerHint == \A a \in Accounts : Cardinality(ActiveFor(a)) <= 1
OneNonRetiredPerInstallRoute == \A i \in Insts : Cardinality(NonRetired(i)) <= 1
ActiveHasAccount == \A x \in Rows : b[x].st = "active" => b[x].acct # NONE
\* a delivery is only accepted for the account its hint names, by the
\* installation that currently has that account verified
AcceptedForRightAccount == ~accepted
RetiredSticky ==
  [][(\A x \in Rows : b[x].st = "retired" => b'[x].st = "retired")]_vars
=============================================================================
