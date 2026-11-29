-------------------------- MODULE ExtensionInstalls --------------------------
(***************************************************************************)
(* One hosted, member-connection extension installation in one workspace,  *)
(* with one member (owner), its connections and its OAuth handshakes.      *)
(*                                                                         *)
(* Granularity. Every control path in the code (install/upgrade commit,    *)
(* enable, disable, uninstall, settings, source disconnect, workspace      *)
(* deletion, member connect/reconnect/disconnect, authorize, the connect    *)
(* transaction of a callback) and every job completion takes the exclusive *)
(* registration advisory lock (lockExtension) and re-reads the row inside  *)
(* one transaction, so each is ONE atomic action here. The only unlocked   *)
(* read is the first transaction of completeAuthorization (CallbackRead),  *)
(* which is a separate action from its connect transaction                *)
(* (CallbackConnect). Job claim and job completion are separate actions:   *)
(* the handler runs in between, and anything can interleave.               *)
(*                                                                         *)
(* Jobs are modelled abstractly (kind, generation, connection fence,       *)
(* status); leases, retries with backoff and partial-release jobs are left *)
(* to the extension_jobs audit.                                            *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS MaxGen, MaxJobs, MaxConn, MaxAuth,
          WithSourceDisconnect,  \* TRUE: POST /source/disconnect exactly as coded (bug 1)
          FixDisconnectFinish    \* TRUE: a disconnect job finishes an uninstall only
                                 \* after an uninstall job of that generation succeeded (fix for bug 2)

Conns == 1..MaxConn

VARIABLES
  st,        \* extension_installations.state, or "none" before the row exists
  gen,       \* extension_installations.generation
  err,       \* last_error is not null
  skind,     \* setup_kind: "install" | "upgrade"
  deleted,   \* workspaces.deletion_scheduled_at is not null
  jobs,      \* extension_jobs (sequence of records)
  conns,     \* extension_connections, one slot per row
  auths,     \* extension_authorizations rows (set of records)
  nAuth,     \* id counter for handshakes
  cb,        \* the callback's local state: 0, or the handshake id its first tx read
  \* ghosts
  lastAct,   \* name of the action that produced this state
  via,       \* how the installation last became uninstalled
  actGen,    \* generation of the install job that last activated the installation
  superseded \* ids of handshakes deleted by a later authorize

vars == <<st, gen, err, skind, deleted, jobs, conns, auths, nAuth, cb,
          lastAct, via, actGen, superseded>>

Live(c) == conns[c].state \notin {"none", "disconnected"}
LiveConns == {c \in Conns : Live(c)}
Pending == {"queued", "running"}

Job(k, g, c, cg) ==
  [kind |-> k, gen |-> g, conn |-> c, cgen |-> cg, status |-> "queued"]

\* cancelRuns(tx, id) without a cleanup generation (locks.ts:22-57): every
\* queued/running job is cancelled.
CancelAll(js) ==
  [i \in DOMAIN js |-> IF js[i].status \in Pending
                         THEN [js[i] EXCEPT !.status = "cancelled"] ELSE js[i]]

\* cancelRuns(tx, id, g) (locks.ts:23-51): disconnect cleanup is carried to g
\* and requeued with a new fence; everything else is cancelled.
CarryCleanup(js, g) ==
  [i \in DOMAIN js |->
     IF js[i].status \in Pending
       THEN IF js[i].kind = "disconnect"
              THEN [js[i] EXCEPT !.gen = g, !.status = "queued"]
              ELSE [js[i] EXCEPT !.status = "cancelled"]
       ELSE js[i]]

\* Cancels the queued/running jobs of connection c (connections.ts:18-23,
\* extensions/connections.ts:618-621).
CancelConn(js, c) ==
  [i \in DOMAIN js |-> IF js[i].conn = c /\ js[i].status \in Pending
                         THEN [js[i] EXCEPT !.status = "cancelled"] ELSE js[i]]

\* disconnectConnection (extension-runtime/connections.ts:8-44) for the live
\* connection, if any: generation+1, disconnected, jobs cancelled, a disconnect
\* job at the installation generation g. At most one live connection exists
\* (invariant OneLiveConnection), so CHOOSE is exact.
DisconnectLive(js, cs, g) ==
  IF LiveConns = {} THEN <<js, cs>>
  ELSE LET c == CHOOSE x \in LiveConns : TRUE IN
       << CancelConn(js, c) \o <<Job("disconnect", g, c, cs[c].gen + 1)>>,
          [cs EXCEPT ![c] = [state |-> "disconnected", gen |-> cs[c].gen + 1]] >>

\* queue.ts:1450-1465: on setup success every non-disconnected connection goes
\* back to connecting (no connection generation bump) with a new connect job.
ReconnectAllAfterSetup(js, cs, g) ==
  IF LiveConns = {} THEN <<js, cs>>
  ELSE LET c == CHOOSE x \in LiveConns : TRUE IN
       << js \o <<Job("connect", g, c, cs[c].gen)>>,
          [cs EXCEPT ![c].state = "connecting"] >>

\* What a job may run and complete with: discovery
\* (drizzle/0122_extension_tool_lane.sql:16-35), claim (queue.ts:1101-1123) and
\* withLease (queue.ts:1278-1323, generation + runnable() at queue.ts:149-166).
Runnable(j) ==
  /\ j.gen = gen
  /\ CASE j.kind = "install"    -> st \in {"installing", "upgrading"}
       [] j.kind = "uninstall"  -> st = "uninstalling"
       [] j.kind = "connect"    -> st = "active" /\ conns[j.conn].state = "connecting"
                                   /\ conns[j.conn].gen = j.cgen
       [] j.kind = "sync"       -> st = "active" /\ conns[j.conn].state = "active"
                                   /\ conns[j.conn].gen = j.cgen
       [] j.kind = "disconnect" -> conns[j.conn].state = "disconnected"
                                   /\ conns[j.conn].gen = j.cgen /\ st # "uninstalled"
  /\ (deleted => j.kind \in {"uninstall", "disconnect"})

NoAuthChange == UNCHANGED <<auths, nAuth, cb, superseded>>

Init ==
  /\ st = "none" /\ gen = 1 /\ err = FALSE /\ skind = "install"
  /\ deleted = FALSE /\ jobs = <<>>
  /\ conns = [c \in Conns |-> [state |-> "none", gen |-> 0]]
  /\ auths = {} /\ nAuth = 0 /\ cb = 0
  /\ lastAct = "Init" /\ via = "none" /\ actGen = 0 /\ superseded = {}

(***************************************************************************)
(* Admin / control actions (extensions/service.ts)                         *)
(***************************************************************************)
CleanupPending == \E i \in DOMAIN jobs : jobs[i].kind = "disconnect" /\ jobs[i].status \in Pending

\* commitPlan (service.ts:1290-1640), fresh install or reinstall after uninstall.
\* plan(): no installationId and existing.state = 'uninstalled' (service.ts:732).
Reinstall ==
  /\ ~deleted /\ st \in {"none", "uninstalled"} /\ ~CleanupPending
  /\ st' = "installing" /\ gen' = gen + 1 /\ err' = FALSE /\ skind' = "install"
  /\ jobs' = CancelAll(jobs) \o <<Job("install", gen + 1, 0, 0)>>
  /\ lastAct' = "Reinstall" /\ via' = "none"
  /\ UNCHANGED <<deleted, conns, actGen>> /\ NoAuthChange

\* commitPlan as an upgrade (admin, or auto-upgrade from active only).
\* plan() refuses uninstalled/uninstalling (service.ts:731); cleanupPending (1305).
Upgrade ==
  /\ ~deleted /\ st \in {"active", "disabled", "setup_failed", "installing", "upgrading"}
  /\ ~CleanupPending
  /\ st' = "upgrading" /\ gen' = gen + 1 /\ err' = FALSE /\ skind' = "upgrade"
  /\ jobs' = CancelAll(jobs) \o <<Job("install", gen + 1, 0, 0)>>
  /\ lastAct' = "Upgrade"
  /\ UNCHANGED <<deleted, conns, via, actGen>> /\ NoAuthChange

\* enable (service.ts:2217-2257).
Enable ==
  /\ ~deleted /\ st \in {"disabled", "setup_failed"}
  /\ st' = "installing" /\ gen' = gen + 1 /\ err' = FALSE /\ skind' = "install"
  /\ jobs' = CarryCleanup(jobs, gen + 1) \o <<Job("install", gen + 1, 0, 0)>>
  /\ lastAct' = "Enable"
  /\ UNCHANGED <<deleted, conns, via, actGen>> /\ NoAuthChange

\* transition(..., 'disabled') (service.ts:2259-2327).
Disable ==
  /\ ~deleted /\ st \notin {"none", "uninstalled", "uninstalling", "configuring"}
  /\ LET g == gen + (IF st = "disabled" /\ ~err THEN 0 ELSE 1) IN
       /\ gen' = g /\ jobs' = CarryCleanup(jobs, g)
  /\ st' = "disabled" /\ err' = FALSE
  /\ lastAct' = "Disable"
  /\ UNCHANGED <<skind, deleted, conns, via, actGen>> /\ NoAuthChange

\* transition(..., 'uninstalled') for a hosted release with an active
\* executable: uninstalling, connections disconnected, uninstall job queued,
\* all in one transaction (service.ts:2276-2318).
Uninstall ==
  /\ ~deleted /\ st \notin {"none", "uninstalled", "uninstalling"}
  /\ LET g == gen + 1
         r == DisconnectLive(CarryCleanup(jobs, g), conns, g) IN
       /\ gen' = g /\ conns' = r[2]
       /\ jobs' = r[1] \o <<Job("uninstall", g, 0, 0)>>
  /\ st' = "uninstalling" /\ err' = FALSE
  /\ lastAct' = "Uninstall"
  /\ UNCHANGED <<skind, deleted, via, actGen>> /\ NoAuthChange

\* updateSettings (service.ts:2108-2215), executable deployed.
UpdateSettings ==
  /\ ~deleted /\ st \in {"active", "installing", "upgrading", "disabled", "setup_failed"}
  /\ LET running == st \in {"active", "installing", "upgrading"}
         next == IF ~running THEN st ELSE IF st = "installing" THEN "installing" ELSE "upgrading"
         js == CarryCleanup(jobs, gen + 1) IN
       /\ st' = next /\ gen' = gen + 1
       /\ skind' = IF next = "upgrading" THEN "upgrade" ELSE skind
       /\ err' = IF running THEN FALSE ELSE err
       /\ jobs' = IF running THEN js \o <<Job("install", gen + 1, 0, 0)>> ELSE js
  /\ lastAct' = "UpdateSettings"
  /\ UNCHANGED <<deleted, conns, via, actGen>> /\ NoAuthChange

\* POST /extensions/:id/source/disconnect -> Sources.disconnect
\* (sources/service.ts:199-216). Note: no guard on the current state.
SourceDisconnect ==
  /\ WithSourceDisconnect
  /\ ~deleted /\ st # "none"   \* a missing row is 404
  /\ st' = "disabled" /\ gen' = gen + 1 /\ err' = FALSE
  /\ jobs' = CarryCleanup(jobs, gen + 1)
  /\ lastAct' = "SourceDisconnect"
  /\ UNCHANGED <<skind, deleted, conns, via, actGen>> /\ NoAuthChange

\* Workspace deletion (extension-runtime/workspace-deletion.ts:33-77): same
\* as an admin uninstall, but queues NO uninstall job (maintenance does).
WorkspaceDelete ==
  /\ ~deleted
  /\ deleted' = TRUE
  /\ IF st \in {"none", "uninstalling", "uninstalled"}
       THEN UNCHANGED <<st, gen, err, jobs, conns>>
       ELSE LET g == gen + 1
                r == DisconnectLive(CarryCleanup(jobs, g), conns, g) IN
              /\ st' = "uninstalling" /\ gen' = g /\ err' = FALSE
              /\ jobs' = r[1] /\ conns' = r[2]
  /\ lastAct' = "WorkspaceDelete"
  /\ UNCHANGED <<skind, via, actGen>> /\ NoAuthChange

(***************************************************************************)
(* Executor maintenance (queue.ts:908-1000)                                *)
(***************************************************************************)
\* startCleanup: an uninstalling installation with no uninstall job at its
\* generation gets one (queue.ts:982-994).
MaintainStartCleanup ==
  /\ st = "uninstalling"
  /\ ~\E i \in DOMAIN jobs : jobs[i].kind = "uninstall" /\ jobs[i].gen = gen
  /\ jobs' = jobs \o <<Job("uninstall", gen, 0, 0)>>
  /\ lastAct' = "MaintainStartCleanup"
  /\ UNCHANGED <<st, gen, err, skind, deleted, conns, via, actGen>> /\ NoAuthChange

\* The 24-hour cleanup deadline passes (queue.ts:943-949).
CleanupDeadline ==
  /\ st = "uninstalling"
  /\ st' = "uninstalled" /\ gen' = gen + 1 /\ err' = TRUE
  /\ jobs' = CancelAll([i \in DOMAIN jobs |->
               IF jobs[i].kind = "disconnect" /\ jobs[i].status \in Pending
                 THEN [jobs[i] EXCEPT !.status = "failed"] ELSE jobs[i]])
  /\ via' = "deadline" /\ lastAct' = "CleanupDeadline"
  /\ UNCHANGED <<skind, deleted, conns, actGen>> /\ NoAuthChange

(***************************************************************************)
(* Jobs                                                                    *)
(***************************************************************************)
Claim(i) ==
  /\ jobs[i].status = "queued" /\ Runnable(jobs[i])
  /\ jobs' = [jobs EXCEPT ![i].status = "running"]
  /\ lastAct' = "Claim"
  /\ UNCHANGED <<st, gen, err, skind, deleted, conns, via, actGen>> /\ NoAuthChange

\* complete(succeeded) -> finishLifecycle (queue.ts:1324-1476), under the
\* exclusive lock, after withLease re-checks generation and runnable().
Succeed(i) ==
  /\ jobs[i].status = "running" /\ Runnable(jobs[i])
  /\ LET j == jobs[i]
         js == [jobs EXCEPT ![i].status = "succeeded"]
         notDone(k) == {x \in DOMAIN js : js[x].gen = gen /\ js[x].kind = k
                                          /\ js[x].status # "succeeded"} IN
     CASE j.kind = "install" ->
            IF notDone("install") # {}
              THEN /\ jobs' = js /\ UNCHANGED <<st, err, conns, via, actGen>>
              ELSE LET r == ReconnectAllAfterSetup(js, conns, gen) IN
                   /\ st' = "active" /\ err' = FALSE /\ actGen' = j.gen
                   /\ jobs' = r[1] /\ conns' = r[2]
                   /\ UNCHANGED via
       [] j.kind = "uninstall" ->               \* queue.ts:1469-1475
            /\ jobs' = js /\ UNCHANGED <<conns, actGen>>
            /\ IF notDone("disconnect") # {}
                 THEN UNCHANGED <<st, err, via>>
                 ELSE st' = "uninstalled" /\ err' = FALSE /\ via' = "uninstall_job"
       [] j.kind = "disconnect" ->              \* queue.ts:1359-1367
            /\ jobs' = js /\ UNCHANGED <<conns, actGen>>
            /\ IF /\ st = "uninstalling" /\ notDone("uninstall") = {} /\ notDone("disconnect") = {}
                  /\ FixDisconnectFinish =>
                       \E x \in DOMAIN js : js[x].kind = "uninstall" /\ js[x].gen = gen
                 THEN st' = "uninstalled" /\ err' = FALSE /\ via' = "disconnect_job"
                 ELSE UNCHANGED <<st, err, via>>
       [] j.kind = "connect" ->                 \* queue.ts:1356
            /\ jobs' = js
            /\ conns' = [conns EXCEPT ![j.conn].state = "active"]
            /\ UNCHANGED <<st, err, via, actGen>>
       [] j.kind = "sync" ->
            /\ jobs' = js /\ UNCHANGED <<st, err, conns, via, actGen>>
  /\ lastAct' = "Succeed_" \o jobs[i].kind
  /\ UNCHANGED <<gen, skind, deleted>> /\ NoAuthChange

\* failInstallation (extension-runtime/lifecycle.ts:138-193) with the effects
\* that change a state column. For a sync job the code is provider_unauthorized
\* (a token refresh the provider refused), which means needs_reconnect.
FailEffects(i, js) ==
  LET j == jobs[i] IN
  CASE j.kind = "install" ->                    \* lifecycle.ts:185-188
         IF j.gen = gen /\ st \in {"installing", "upgrading"}
           THEN /\ st' = IF skind = "upgrade" THEN "disabled" ELSE "setup_failed"
                /\ err' = TRUE /\ jobs' = js /\ UNCHANGED conns
           ELSE /\ jobs' = js /\ UNCHANGED <<st, err, conns>>
    [] j.kind = "connect" ->                    \* lifecycle.ts:166-174
         IF j.gen = gen /\ conns[j.conn].gen = j.cgen
           THEN /\ conns' = [conns EXCEPT ![j.conn] = [state |-> "setup_failed",
                                                      gen |-> conns[j.conn].gen + 1]]
                /\ jobs' = [x \in DOMAIN js |->
                              IF js[x].conn = j.conn /\ js[x].kind = "connect"
                                 /\ js[x].cgen = j.cgen /\ js[x].status \in Pending
                                THEN [js[x] EXCEPT !.status = "cancelled"] ELSE js[x]]
                /\ UNCHANGED <<st, err>>
           ELSE /\ jobs' = js /\ UNCHANGED <<st, err, conns>>
    [] j.kind = "sync" ->                       \* lifecycle.ts:175-182
         /\ jobs' = js /\ UNCHANGED <<st, err>>
         /\ IF j.gen = gen /\ conns[j.conn].gen = j.cgen /\ conns[j.conn].state = "active"
              THEN conns' = [conns EXCEPT ![j.conn].state = "needs_reconnect"]
              ELSE UNCHANGED conns
    [] OTHER -> /\ jobs' = js /\ UNCHANGED <<st, err, conns>>

\* complete(failed) through withLease (re-checks runnable first).
Fail(i) ==
  /\ jobs[i].status = "running" /\ Runnable(jobs[i])
  /\ FailEffects(i, [jobs EXCEPT ![i].status = "failed"])
  /\ lastAct' = "Fail_" \o jobs[i].kind
  /\ UNCHANGED <<gen, skind, deleted, via, actGen>> /\ NoAuthChange

\* The expiry sweep (worker/changes.ts:136-176): shared registration lock and
\* queue lock, then failInstallation WITHOUT the runnable() check.
Expire(i) ==
  /\ jobs[i].status \in Pending
  /\ FailEffects(i, [jobs EXCEPT ![i].status = "failed"])
  /\ lastAct' = "Expire_" \o jobs[i].kind
  /\ UNCHANGED <<gen, skind, deleted, via, actGen>> /\ NoAuthChange

\* Admin retry of a failed setup job (queue.ts:1817-1898): no generation bump.
Retry(i) ==
  /\ ~deleted
  /\ jobs[i].kind = "install" /\ jobs[i].status = "failed" /\ jobs[i].gen = gen
  /\ \/ st = "setup_failed"
     \/ st = "disabled" /\ err /\ skind = "upgrade"
  /\ st' = IF skind = "upgrade" THEN "upgrading" ELSE "installing"
  /\ err' = FALSE
  /\ jobs' = [jobs EXCEPT ![i].status = "queued"]
  /\ lastAct' = "Retry"
  /\ UNCHANGED <<gen, skind, deleted, conns, via, actGen>> /\ NoAuthChange

\* A schedule or trigger queues ordinary work for an active connection.
EnqueueSync(c) ==
  /\ ~deleted /\ st = "active" /\ conns[c].state = "active"
  /\ jobs' = jobs \o <<Job("sync", gen, c, conns[c].gen)>>
  /\ lastAct' = "EnqueueSync"
  /\ UNCHANGED <<st, gen, err, skind, deleted, conns, via, actGen>> /\ NoAuthChange

(***************************************************************************)
(* Member connections (extensions/connections.ts)                          *)
(***************************************************************************)
Free == {c \in Conns : conns[c].state = "none"}

\* connect() with a key, new connection (extensions/connections.ts:486-657).
KeyConnect ==
  /\ ~deleted /\ st = "active" /\ LiveConns = {} /\ Free # {}
  /\ LET c == CHOOSE x \in Free : TRUE IN
       /\ conns' = [conns EXCEPT ![c] = [state |-> "connecting", gen |-> 1]]
       /\ jobs' = jobs \o <<Job("connect", gen, c, 1)>>
  /\ lastAct' = "KeyConnect"
  /\ UNCHANGED <<st, gen, err, skind, deleted, via, actGen>> /\ NoAuthChange

\* connect() with a key as a reconnect (extensions/connections.ts:615-627).
KeyReconnect(c) ==
  /\ ~deleted /\ st = "active" /\ Live(c)
  /\ conns' = [conns EXCEPT ![c] = [state |-> "connecting", gen |-> conns[c].gen + 1]]
  /\ jobs' = CancelConn(jobs, c) \o <<Job("connect", gen, c, conns[c].gen + 1)>>
  /\ lastAct' = "KeyReconnect"
  /\ UNCHANGED <<st, gen, err, skind, deleted, via, actGen>> /\ NoAuthChange

\* disconnect() (extensions/connections.ts:659-674), any installation state.
MemberDisconnect(c) ==
  /\ ~deleted /\ Live(c)
  /\ jobs' = CancelConn(jobs, c) \o <<Job("disconnect", gen, c, conns[c].gen + 1)>>
  /\ conns' = [conns EXCEPT ![c] = [state |-> "disconnected", gen |-> conns[c].gen + 1]]
  /\ lastAct' = "MemberDisconnect"
  /\ UNCHANGED <<st, gen, err, skind, deleted, via, actGen>> /\ NoAuthChange

\* authorize() (extensions/connections.ts:282-345). c = 0 starts a new connection.
\* Deletes every unconsumed handshake of this owner and installation.
Authorize(c) ==
  /\ ~deleted /\ st = "active" /\ nAuth < MaxAuth
  /\ IF c = 0 THEN LiveConns = {} ELSE Live(c)
  /\ LET old == {a \in auths : ~a.consumed} IN
       /\ auths' = (auths \ old) \cup
                   {[id |-> nAuth + 1, conn |-> c,
                     egen |-> IF c = 0 THEN 0 ELSE conns[c].gen, consumed |-> FALSE]}
       /\ superseded' = superseded \cup {a.id : a \in old}
  /\ nAuth' = nAuth + 1
  /\ lastAct' = "Authorize"
  /\ UNCHANGED <<st, gen, err, skind, deleted, jobs, conns, cb, via, actGen>>

\* completeAuthorization, first transaction: reads the handshake, no lock
\* (extensions/connections.ts:367-384).
CallbackRead(a) ==
  /\ cb = 0 /\ a \in auths /\ ~a.consumed
  /\ cb' = a.id
  /\ lastAct' = "CallbackRead"
  /\ UNCHANGED <<st, gen, err, skind, deleted, jobs, conns, auths, nAuth, via, actGen, superseded>>

\* completeAuthorization -> connect(): consumes the handshake under the lock
\* (extensions/connections.ts:507-519) then reconnects or creates. Any later throw rolls
\* the whole transaction back, consumption included.
CallbackConnect ==
  /\ cb # 0
  /\ cb' = 0
  /\ LET live == {a \in auths : a.id = cb /\ ~a.consumed}
         ok == /\ ~deleted /\ st = "active" /\ live # {}
               /\ LET a == CHOOSE x \in live : TRUE IN
                    IF a.conn = 0 THEN LiveConns = {} /\ Free # {}
                    ELSE Live(a.conn) /\ conns[a.conn].gen = a.egen IN
     IF ~ok
       THEN UNCHANGED <<jobs, conns, auths>>
       ELSE LET a == CHOOSE x \in live : TRUE
                c == IF a.conn = 0 THEN CHOOSE x \in Free : TRUE ELSE a.conn
                g == IF a.conn = 0 THEN 1 ELSE conns[c].gen + 1 IN
            /\ auths' = (auths \ {a}) \cup {[a EXCEPT !.consumed = TRUE]}
            /\ conns' = [conns EXCEPT ![c] = [state |-> "connecting", gen |-> g]]
            /\ jobs' = CancelConn(jobs, c) \o <<Job("connect", gen, c, g)>>
  /\ lastAct' = "CallbackConnect"
  /\ UNCHANGED <<st, gen, err, skind, deleted, nAuth, via, actGen, superseded>>

Next ==
  \/ Reinstall \/ Upgrade \/ Enable \/ Disable \/ Uninstall \/ UpdateSettings
  \/ SourceDisconnect \/ WorkspaceDelete
  \/ MaintainStartCleanup \/ CleanupDeadline
  \/ \E i \in DOMAIN jobs : Claim(i) \/ Succeed(i) \/ Fail(i) \/ Expire(i) \/ Retry(i)
  \/ \E c \in Conns : EnqueueSync(c) \/ KeyReconnect(c) \/ MemberDisconnect(c)
  \/ KeyConnect
  \/ \E c \in {0} \cup Conns : Authorize(c)
  \/ \E a \in auths : CallbackRead(a)
  \/ CallbackConnect

Spec == Init /\ [][Next]_vars

StateBound == gen <= MaxGen /\ Len(jobs) <= MaxJobs

(***************************************************************************)
(* Invariants                                                              *)
(***************************************************************************)
TypeOK ==
  /\ st \in {"none", "configuring", "installing", "active", "setup_failed", "disabled",
             "upgrading", "uninstalling", "uninstalled"}
  /\ \A c \in Conns : conns[c].state \in
       {"none", "connecting", "active", "setup_failed", "needs_reconnect", "disconnected"}

\* The partial unique index extension_connections_owner_uq (schema.ts:1789).
OneLiveConnection == Cardinality(LiveConns) <= 1

\* An installation that finished uninstalling through its jobs ran its
\* uninstall hook at that generation.
UninstallHookRan ==
  (st = "uninstalled" /\ via \in {"uninstall_job", "disconnect_job"}) =>
    \E i \in DOMAIN jobs : jobs[i].kind = "uninstall" /\ jobs[i].status = "succeeded"
                           /\ jobs[i].gen = gen

\* An active connection got there through a connect job at its current fence.
ActiveConnectionWasConnected ==
  \A c \in Conns : conns[c].state = "active" =>
    \E i \in DOMAIN jobs : jobs[i].kind = "connect" /\ jobs[i].conn = c
                           /\ jobs[i].cgen = conns[c].gen /\ jobs[i].status = "succeeded"

Invariants == TypeOK /\ OneLiveConnection /\ UninstallHookRan /\ ActiveConnectionWasConnected

(***************************************************************************)
(* Action properties                                                       *)
(***************************************************************************)
\* Leaving `uninstalled` takes a reviewed reinstall (spec: "An uninstalled
\* installation is not upgraded; it is reinstalled").
NoResurrection == [][st = "uninstalled" /\ st' # "uninstalled" => lastAct' = "Reinstall"]_vars

\* Nothing cancels cleanup or reverses an uninstall (extensions.md:424, 464;
\* service.ts:2269 "Disable must never reverse an uninstall").
UninstallingOnlyFinishes == [][st = "uninstalling" /\ st' # st => st' = "uninstalled"]_vars

\* A stale setup result never activates: activation comes from an install job
\* of the current generation.
ActivationIsFresh ==
  [][st' = "active" /\ st # "active" => lastAct' = "Succeed_install" /\ actGen' = gen']_vars

GenerationMonotonic == [][gen' >= gen]_vars

\* Every admin/control state change advances the generation (job-driven
\* completions are fenced by state + generation and keep it, by design).
ControlBumpsGeneration ==
  [][(st' # st /\ lastAct' \in {"Reinstall", "Upgrade", "Enable", "Disable", "Uninstall",
       "UpdateSettings", "SourceDisconnect", "WorkspaceDelete"}) => gen' > gen]_vars

DisconnectedIsFinal ==
  [][\A c \in Conns : conns[c].state = "disconnected" => conns'[c].state = "disconnected"]_vars

NeedsReconnectOnlyFromActive ==
  [][\A c \in Conns : conns'[c].state = "needs_reconnect" /\ conns[c].state # "needs_reconnect"
       => conns[c].state = "active"]_vars

\* A callback for a superseded handshake changes no connection.
SupersededCallbackInert ==
  [][lastAct' = "CallbackConnect" /\ conns' # conns => cb \notin superseded]_vars
=============================================================================
