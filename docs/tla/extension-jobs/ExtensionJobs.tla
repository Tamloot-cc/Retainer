---------------------------- MODULE ExtensionJobs ----------------------------
(***************************************************************************)
(* The extension job lifecycle (extension_jobs) with leases, fences,      *)
(* attempts, the installation generation, the connection generation, and  *)
(* the agent `{ wait }` hand-off. See README.md for the transition table   *)
(* and the code behind each action.                                        *)
(*                                                                         *)
(* Granularity. Every queue transaction (claim, complete, release, renew,  *)
(* admission, sweep, dispatch, retry, reconnect) holds the registration    *)
(* advisory lock (exclusive or shared) and the queue lock, so each is one  *)
(* atomic action. The two writers that are NOT under the registration      *)
(* lock -- completeTask (agent-runtime/tasks.ts) and the row-lock phases   *)
(* of cancelRuns (extension-runtime/locks.ts) -- are split per statement.  *)
(* A worker's handler runs outside any transaction, so claim, each admitted *)
(* write, and the final complete are separate actions.                     *)
(*                                                                         *)
(* IncludeChange / IncludeTool leave P (and K) or T absent, so the two     *)
(* independent halves are checked separately and the state space stays small. *)
(* Jobs: "P" a connection-scoped change job that may return { wait },      *)
(*       "K" P's agent-result child (absent until the task completes),     *)
(*       "T" a tool call started by a routine run (caller_run_id set).     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Workers, IncludeChange, IncludeTool, MaxCycle, MaxBumps, MaxReconnects, MaxRetries, FreeReleases,
          \* Each flag switches on the suggested fix for one confirmed bug.
          FixCoalesce, FixReconnect, FixAgentLock, FixCallerStopped

Jobs     == {"P", "K", "T"}
Live     == {"queued", "running", "waiting"}
Terminal == {"succeeded", "failed", "cancelled"}
None     == "none"

VARIABLES
  instGen, connGen,        \* extension_installations.generation, extension_connections.generation
  bumps, reconnects,       \* bounds on control operations
  job,                     \* job[j]: the columns of extension_jobs row j (+ ghost fields)
  callerLive,              \* T's routine run is still running
  task,                    \* P's agent task: none | live | done | cancelled
  agentPc,                 \* completeTask's progress: idle | lockedTask | updatedParent
  bumpPc, bumpSnap, bumpRows, \* cancelRuns + generation bump, statement by statement
  wst, wd, wj, wf, wg,     \* worker: state, discovered job, claimed job, fence, generation
  doubleComplete, staleWrite \* ghosts

vars == <<instGen, connGen, bumps, reconnects, job, callerLive, task, agentPc,
          bumpPc, bumpSnap, bumpRows, wst, wd, wj, wf, wg, doubleComplete, staleWrite>>
workerVars == <<wst, wd, wj, wf, wg>>
ctlVars == <<instGen, connGen, bumps, reconnects, bumpPc, bumpSnap, bumpRows>>

NewRow(st, g, cg, isChild) ==
  [st |-> st, gen |-> g, cgen |-> cg, fence |-> 0, owner |-> None, lease |-> FALSE,
   cycle |-> 0, att |-> 0, open |-> FALSE, exp |-> FALSE,
   child |-> isChild,       \* carries dedupe_key 'agent-result:<task>' (the agent answer)
   retries |-> 0, rel |-> 0,
   done |-> 0]              \* highest fence completed so far (fences only grow)

Init ==
  /\ instGen = 1 /\ connGen = 1 /\ bumps = 0 /\ reconnects = 0
  /\ job = [j \in Jobs |-> IF j = "K" \/ (j = "T" /\ ~IncludeTool) \/ (j = "P" /\ ~IncludeChange)
                             THEN NewRow("absent", 0, 0, j = "K")
                             ELSE NewRow("queued", 1, 1, FALSE)]
  /\ callerLive = TRUE /\ task = "none" /\ agentPc = "idle"
  /\ bumpPc = "idle" /\ bumpSnap = {} /\ bumpRows = {}
  /\ wst = [w \in Workers |-> "idle"] /\ wd = [w \in Workers |-> None]
  /\ wj = [w \in Workers |-> None] /\ wf = [w \in Workers |-> 0] /\ wg = [w \in Workers |-> 0]
  /\ doubleComplete = FALSE /\ staleWrite = FALSE

\* No control transaction holds the registration lock exclusively.
ExtFree == bumpPc = "idle"
\* With the fix, completeTask holds the registration lock shared, which
\* conflicts with exclusive holders (claim, complete, release, bumps, reconnect).
AgentFree == ~FixAgentLock \/ agentPc = "idle"

Claimable(j) == job[j].st = "queued" \/ (job[j].st = "running" /\ ~job[j].lease)

\* withLease's WHERE clause (queue.ts:1300-1302) plus its connection checks (1304-1311).
LeaseOk(w) ==
  /\ wst[w] = "busy"
  /\ LET j == wj[w] IN
       /\ job[j].st = "running" /\ job[j].owner = w /\ job[j].fence = wf[w]
       /\ job[j].gen = instGen /\ job[j].lease /\ job[j].cgen = connGen

Close(r, st) == [r EXCEPT !.st = st, !.open = FALSE, !.owner = None, !.lease = FALSE]

---------------------------------------------------------------------------
(* Executor *)

\* retainer_extension_jobs_due (drizzle/0122_extension_tool_lane.sql:5-47).
Discover(w) ==
  /\ ExtFree /\ wst[w] = "idle" /\ wd[w] = None
  /\ \E j \in Jobs :
       /\ Claimable(j) /\ job[j].gen = instGen /\ job[j].cgen = connGen
       /\ wd' = [wd EXCEPT ![w] = j]
  /\ UNCHANGED <<ctlVars, job, callerLive, task, agentPc, wst, wj, wf, wg, doubleComplete, staleWrite>>

\* ExtensionQueue.claim (queue.ts:1067-1281), one transaction.
Claim(w) ==
  /\ wst[w] = "idle" /\ wd[w] # None /\ ExtFree /\ AgentFree
  /\ LET j == wd[w]  r == job[j] IN
     /\ wd' = [wd EXCEPT ![w] = None]
     /\ IF ~Claimable(j) THEN                                 \* for update skip locked: no row
          UNCHANGED <<job, wst, wj, wf, wg>>
        ELSE IF r.gen # instGen THEN                          \* 1079-1088
          /\ job' = [job EXCEPT ![j] = Close(r, "cancelled")]
          /\ UNCHANGED <<wst, wj, wf, wg>>
        ELSE IF r.cgen # connGen THEN                         \* 1113-1122
          /\ job' = [job EXCEPT ![j] = Close(r, "cancelled")]
          /\ UNCHANGED <<wst, wj, wf, wg>>
        ELSE IF j = "T" /\ ~callerLive THEN                   \* 1127-1137: no attempts update
          /\ job' = [job EXCEPT ![j] = [Close(r, "cancelled") EXCEPT
                                          !.open = IF FixCallerStopped THEN FALSE ELSE r.open]]
          /\ UNCHANGED <<wst, wj, wf, wg>>
        ELSE IF r.exp \/ r.cycle >= MaxCycle THEN             \* 1138-1145
          /\ job' = [job EXCEPT ![j] = Close(r, "failed")]
          /\ UNCHANGED <<wst, wj, wf, wg>>
        ELSE                                                  \* 1234-1251
          /\ job' = [job EXCEPT ![j] = [r EXCEPT !.st = "running", !.owner = w,
                       !.fence = r.fence + 1, !.lease = TRUE, !.cycle = r.cycle + 1,
                       !.att = r.att + 1, !.open = TRUE]]
          /\ wst' = [wst EXCEPT ![w] = "busy"]
          /\ wj' = [wj EXCEPT ![w] = j]
          /\ wf' = [wf EXCEPT ![w] = r.fence + 1]
          /\ wg' = [wg EXCEPT ![w] = r.gen]
  /\ UNCHANGED <<ctlVars, callerLive, task, agentPc, doubleComplete, staleWrite>>

\* An admitted CRM/KV write by the running handler (admission.ts:11-46, for share).
Admit(w) ==
  /\ ExtFree /\ LeaseOk(w)
  /\ staleWrite' = (staleWrite \/ wg[w] # instGen \/ wf[w] # job[wj[w]].fence)
  /\ UNCHANGED <<ctlVars, job, callerLive, task, agentPc, workerVars, doubleComplete>>

\* ExtensionQueue.complete / completeTool (queue.ts:1485-1597), one transaction.
Complete(w, outcome) ==
  /\ ExtFree /\ AgentFree /\ LeaseOk(w)
  /\ LET j == wj[w]  r == job[j] IN
     /\ outcome = "wait" => (j = "P" /\ task = "none")
     /\ LET st == CASE outcome = "succeeded" -> "succeeded"
                    [] outcome = "failed"    -> "failed"
                    [] outcome = "wait"      -> "waiting"
                    [] outcome = "retry"     -> IF j = "T" \/ r.cycle >= MaxCycle
                                                THEN "failed" ELSE "queued"
        IN job' = [job EXCEPT ![j] = [Close(r, st) EXCEPT
                     !.fence = IF outcome = "wait" THEN r.fence + 1 ELSE r.fence,
                     !.done = wf[w]]]
     /\ doubleComplete' = (doubleComplete \/ wf[w] <= r.done)
     /\ task' = IF outcome = "wait" THEN "live" ELSE task
  /\ wst' = [wst EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<ctlVars, callerLive, agentPc, wd, wj, wf, wg, staleWrite>>

\* ExtensionQueue.release (queue.ts:1598-1613): graceful shutdown, attempt refunded.
Release(w) ==
  /\ ExtFree /\ AgentFree /\ LeaseOk(w)
  /\ LET j == wj[w]  r == job[j] IN
     /\ r.rel < FreeReleases
     /\ job' = [job EXCEPT ![j] = [Close(r, "queued") EXCEPT !.cycle = r.cycle - 1, !.rel = r.rel + 1]]
  /\ wst' = [wst EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<ctlVars, callerLive, task, agentPc, wd, wj, wf, wg, doubleComplete, staleWrite>>

\* complete/release/renew throws lease_expired or installation_disabled (worker/extensions.ts:178-191).
Fenced(w) ==
  /\ wst[w] = "busy" /\ ExtFree /\ ~LeaseOk(w)
  /\ wst' = [wst EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<ctlVars, job, callerLive, task, agentPc, wd, wj, wf, wg, doubleComplete, staleWrite>>

\* The process dies mid-run; the lease is left to expire.
Crash(w) ==
  /\ wst[w] = "busy"
  /\ wst' = [wst EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<ctlVars, job, callerLive, task, agentPc, wd, wj, wf, wg, doubleComplete, staleWrite>>

---------------------------------------------------------------------------
(* Time *)

LeaseExpires(j) ==
  /\ job[j].st = "running" /\ job[j].lease
  /\ job' = [job EXCEPT ![j].lease = FALSE]
  /\ UNCHANGED <<ctlVars, callerLive, task, agentPc, workerVars, doubleComplete, staleWrite>>

JobExpires(j) ==
  /\ job[j].st \in Live /\ ~job[j].exp
  /\ job' = [job EXCEPT ![j].exp = TRUE]
  /\ UNCHANGED <<ctlVars, callerLive, task, agentPc, workerVars, doubleComplete, staleWrite>>

CallerStops ==
  /\ callerLive
  /\ callerLive' = FALSE
  /\ UNCHANGED <<ctlVars, job, task, agentPc, workerVars, doubleComplete, staleWrite>>

\* Expiry sweep (worker/changes.ts:146-176): queued, or running with a dead lease.
Sweep(j) ==
  /\ ExtFree /\ job[j].exp /\ Claimable(j)
  /\ job' = [job EXCEPT ![j] = Close(job[j], "failed")]
  /\ UNCHANGED <<ctlVars, callerLive, task, agentPc, workerVars, doubleComplete, staleWrite>>

---------------------------------------------------------------------------
(* API *)

\* POST retry of a failed run (queue.ts:1824-1902).
RetryApi ==
  /\ ExtFree /\ AgentFree
  /\ LET r == job["P"] IN
     /\ r.st = "failed" /\ r.gen = instGen /\ r.cgen = connGen /\ r.retries < MaxRetries
     /\ job' = [job EXCEPT !["P"] = [r EXCEPT !.st = "queued", !.cycle = 0, !.fence = r.fence + 1,
                                      !.exp = FALSE, !.retries = r.retries + 1]]
  /\ UNCHANGED <<ctlVars, callerLive, task, agentPc, workerVars, doubleComplete, staleWrite>>

\* A later change to the same record (queue.ts:424-475): the newest live change
\* job for the record is reused when queued, attempt 0, same generation/release.
\* Reuse rewrites input and dedupe_key, so a child loses 'agent-result:<task>'.
Coalesce ==
  /\ ExtFree
  /\ LET newest == IF job["K"].st \in {"queued", "running"} THEN "K"
                   ELSE IF job["P"].st \in {"queued", "running"} THEN "P" ELSE None
     IN /\ newest # None
        /\ job[newest].st = "queued" /\ job[newest].att = 0 /\ job[newest].gen = instGen
        /\ (FixCoalesce => ~job[newest].child)
        /\ job' = [job EXCEPT ![newest].child = FALSE, ![newest].exp = FALSE]
  /\ UNCHANGED <<ctlVars, callerLive, task, agentPc, workerVars, doubleComplete, staleWrite>>

\* Member reconnect (extensions/connections.ts:615-627), registration lock exclusive.
Reconnect ==
  /\ ExtFree /\ AgentFree /\ reconnects < MaxReconnects
  \* With the fix the UPDATE also matches waiting rows, so it would wait on P's row
  \* while completeTask holds it (the same snapshot race as BumpStart/BumpResume;
  \* not explored here: we never let a statement read an uncommitted value).
  /\ FixReconnect => agentPc # "updatedParent"
  /\ LET hit == {j \in Jobs : job[j].st \in ({"queued", "running"} \cup
                                  (IF FixReconnect THEN {"waiting"} ELSE {}))} IN
     /\ job' = [j \in Jobs |-> IF j \in hit THEN Close(job[j], "cancelled") ELSE job[j]]
     /\ task' = IF FixReconnect /\ "P" \in hit /\ task = "live" THEN "cancelled" ELSE task
  /\ connGen' = connGen + 1 /\ reconnects' = reconnects + 1
  /\ UNCHANGED <<instGen, bumps, bumpPc, bumpSnap, bumpRows, callerLive, agentPc,
                 workerVars, doubleComplete, staleWrite>>

---------------------------------------------------------------------------
(* Agent task completion: completeTask (agent-runtime/tasks.ts:262-340).
   It takes no registration or queue lock, only privacy (shared) and rows. *)

\* select * from agent_tasks ... for update (tasks.ts:275-276).
AgentLockTask ==
  /\ task = "live" /\ agentPc = "idle"
  /\ bumpPc \notin {"tasksDone"}               \* the task row is free
  /\ FixAgentLock => ExtFree
  /\ agentPc' = "lockedTask"
  /\ UNCHANGED <<ctlVars, job, callerLive, task, workerVars, doubleComplete, staleWrite>>

\* update extension_jobs set status='succeeded' where status='waiting' (tasks.ts:315-317).
AgentUpdateParent ==
  /\ agentPc = "lockedTask"
  /\ "P" \notin bumpRows                       \* the parent row is not locked by cancelRuns
  /\ IF job["P"].st = "waiting"
     THEN /\ job' = [job EXCEPT !["P"].st = "succeeded"]
          /\ agentPc' = "updatedParent"
          /\ UNCHANGED task
     ELSE /\ agentPc' = "idle" /\ task' = "done" /\ UNCHANGED job   \* answer dropped
  /\ UNCHANGED <<ctlVars, callerLive, workerVars, doubleComplete, staleWrite>>

\* insert the child with the PARENT's generations, then commit (tasks.ts:320-339).
AgentCommit ==
  /\ agentPc = "updatedParent"
  /\ job' = [job EXCEPT !["K"] = NewRow("queued", job["P"].gen, job["P"].cgen, TRUE)]
  /\ task' = "done" /\ agentPc' = "idle"
  /\ UNCHANGED <<ctlVars, callerLive, workerVars, doubleComplete, staleWrite>>

---------------------------------------------------------------------------
(* A release, settings or state change: cancelRuns (locks.ts:22-57) then the
   generation bump, in one transaction under the exclusive registration lock.
   The jobs UPDATE (locks.ts:47-50) is a READ COMMITTED statement: it waits on a
   row another transaction holds, then re-checks that row only; rows inserted
   by a transaction that commits after the statement began stay invisible. *)

CancelSet(S) == {j \in S : job[j].st \in Live}
CancelRows(S) == [j \in Jobs |-> IF j \in CancelSet(S) THEN Close(job[j], "cancelled") ELSE job[j]]

BumpStart ==
  /\ bumpPc = "idle" /\ bumps < MaxBumps
  /\ FixAgentLock => agentPc = "idle"
  /\ IF agentPc = "updatedParent"              \* P's row is locked by completeTask: wait
     THEN /\ bumpPc' = "waitRow"
          /\ bumpSnap' = {j \in Jobs : job[j].st # "absent"}
          /\ UNCHANGED <<job, bumpRows>>
     ELSE /\ job' = CancelRows(Jobs)
          /\ bumpRows' = CancelSet(Jobs)
          /\ bumpPc' = "jobsDone"
          /\ UNCHANGED bumpSnap
  /\ UNCHANGED <<instGen, connGen, bumps, reconnects, callerLive, task, agentPc,
                 workerVars, doubleComplete, staleWrite>>

BumpResume ==
  /\ bumpPc = "waitRow" /\ agentPc = "idle"
  /\ job' = CancelRows(bumpSnap)
  /\ bumpRows' = CancelSet(bumpSnap)
  /\ bumpPc' = "jobsDone"
  /\ UNCHANGED <<instGen, connGen, bumps, reconnects, bumpSnap, callerLive, task, agentPc,
                 workerVars, doubleComplete, staleWrite>>

\* cancelJobTasks -> cancelTask: update agent_tasks (tasks.ts:342-349, locks.ts:53-56).
BumpTasks ==
  /\ bumpPc = "jobsDone"
  /\ IF "P" \in bumpRows /\ task = "live"
     THEN /\ agentPc \notin {"lockedTask", "updatedParent"}   \* needs the task row
          /\ task' = "cancelled"
     ELSE UNCHANGED task
  /\ bumpPc' = "tasksDone"
  /\ UNCHANGED <<instGen, connGen, bumps, reconnects, bumpSnap, bumpRows, job, callerLive,
                 agentPc, workerVars, doubleComplete, staleWrite>>

BumpCommit ==
  /\ bumpPc = "tasksDone"
  /\ instGen' = instGen + 1 /\ bumps' = bumps + 1
  /\ bumpPc' = "idle" /\ bumpRows' = {} /\ bumpSnap' = {}
  /\ UNCHANGED <<connGen, reconnects, job, callerLive, task, agentPc, workerVars,
                 doubleComplete, staleWrite>>

---------------------------------------------------------------------------
Next ==
  \/ \E w \in Workers : Discover(w) \/ Claim(w) \/ Admit(w) \/ Release(w) \/ Fenced(w) \/ Crash(w)
                        \/ \E o \in {"succeeded", "failed", "retry", "wait"} : Complete(w, o)
  \/ \E j \in Jobs : LeaseExpires(j) \/ JobExpires(j) \/ Sweep(j)
  \/ CallerStops \/ RetryApi \/ Coalesce \/ Reconnect
  \/ AgentLockTask \/ AgentUpdateParent \/ AgentCommit
  \/ BumpStart \/ BumpResume \/ BumpTasks \/ BumpCommit

Spec == Init /\ [][Next]_vars

Perms == Permutations(Workers)

---------------------------------------------------------------------------
(* Invariants *)

\* At most one worker can pass the lease check for a job.
OneLeaseHolder ==
  \A w1, w2 \in Workers : (w1 # w2 /\ LeaseOk(w1) /\ LeaseOk(w2)) => wj[w1] # wj[w2]

\* No claim (fence) is completed twice.
NoDoubleComplete == ~doubleComplete

\* No admitted write from an old generation or a superseded fence.
FencedWrites == ~staleWrite

\* Attempts per cycle are bounded (cycle_attempt <= 10 in code).
CycleBounded == \A j \in Jobs : job[j].cycle <= MaxCycle

\* A terminal job has no attempt row left open (finished_at is null).
AttemptsClosed == \A j \in Jobs : job[j].st \in Terminal => ~job[j].open

\* Outside a bump transaction, every live job belongs to the current
\* installation and connection generation. A live job from an old generation is
\* never discovered (0122_extension_tool_lane.sql:16,26) and only the expiry
\* sweep can end it: it sits queued until expires_at.
NoStaleLiveJob ==
  bumpPc = "idle" =>
    \A j \in Jobs : job[j].st \in Live => (job[j].gen = instGen /\ job[j].cgen = connGen)

\* An agent-result child still carries its answer (dedupe_key 'agent-result:<task>',
\* which worker/extensions.ts:180-187 needs to pass invocation.agentResult).
AgentAnswerKept == job["K"].st # "absent" => job["K"].child

\* cancelRuns holds P's row and waits for the task row while completeTask holds
\* the task row and waits for P's row: Postgres aborts one with 40P01.
NoLockCycle ==
  ~(bumpPc = "jobsDone" /\ "P" \in bumpRows /\ task = "live" /\ agentPc = "lockedTask")

(* Temporal: a terminal job only leaves its state through the retry API. *)
TerminalStays ==
  [][\A j \in Jobs : job[j].st \in Terminal =>
        (job'[j].st = job[j].st \/
         (job[j].st = "failed" /\ job'[j].st = "queued" /\ job'[j].retries = job[j].retries + 1))]_vars
=============================================================================
