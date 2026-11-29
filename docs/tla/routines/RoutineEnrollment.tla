----------------------------- MODULE RoutineEnrollment -----------------------------
EXTENDS Naturals, FiniteSets, Sequences

CONSTANT Mutation
VARIABLES enrollment, run, routine, depth

Enrollments == {1, 2}
Runs == {1, 2}
Actors == {"recordWriter", "claim", "task"}
Reasons == {"start", "answer", "event", "timer"}
LiveStatuses == {"active", "asking", "stuck"}
Runnable == {"active", "asking"}
Priority == [start |-> 1, answer |-> 2, event |-> 3, timer |-> 4, none |-> 5]
MergeWake(old, new) == IF Priority[old] < Priority[new] THEN old ELSE new
Live(e) == enrollment[e].status \in LiveStatuses
Outstanding(e) == {r \in Runs : run[r].owner = e /\ run[r].stage # "idle"}
EmptyEnrollment == [status |-> "empty", wake |-> "none", question |-> FALSE, misses |-> 0]
IdleRun == [owner |-> 0, stage |-> "idle", trigger |-> "none", ending |-> FALSE]
Closed(e, status) == [enrollment[e] EXCEPT !.status = status, !.wake = "none", !.question = FALSE]
Drop(e) == [r \in Runs |-> IF run[r].owner = e THEN IdleRun ELSE run[r]]

Init ==
  /\ enrollment = [e \in Enrollments |-> EmptyEnrollment]
  /\ run = [r \in Runs |-> IdleRun]
  /\ routine = "active"
  /\ depth = [a \in Actors |-> 0]

\* Both enrollment slots are for the same record. Starts take the routine lock
\* before checking live slots and committing the insert.
Start(e) ==
  /\ routine = "active" /\ enrollment[e].status = "empty"
  /\ Mutation = "duplicateStart" \/ ~ (\E other \in Enrollments : Live(other))
  /\ enrollment' = [enrollment EXCEPT ![e].status = "active", ![e].wake = "start"]
  /\ UNCHANGED <<run, routine>>

Event(e) ==
  /\ routine = "active" /\ enrollment[e].status \in Runnable
  /\ enrollment' = [enrollment EXCEPT ![e].wake = MergeWake(@, "event")]
  /\ UNCHANGED <<run, routine>>

Answer(e) ==
  /\ enrollment[e].status = "asking" /\ enrollment[e].question
  /\ enrollment' = [enrollment EXCEPT ![e].status = "active", ![e].question = FALSE,
                                       ![e].wake = MergeWake(@, "answer")]
  /\ UNCHANGED <<run, routine>>

\* A queued run does not take the timer, answer, event, or start. Approval
\* can discard the queued run while the enrollment still has the wake-up.
Queue(e, r) ==
  /\ routine = "active" /\ enrollment[e].status \in Runnable
  /\ enrollment[e].wake \in Reasons /\ run[r].stage = "idle"
  /\ Mutation = "duplicateRun" \/ Outstanding(e) = {}
  /\ run' = [run EXCEPT ![r] = [IdleRun EXCEPT !.owner = e, !.stage = "queued"]]
  /\ enrollment' = IF Mutation = "earlyConsume"
                    THEN [enrollment EXCEPT ![e].wake = "none"] ELSE enrollment
  /\ UNCHANGED routine

Claim(r) ==
  LET e == run[r].owner IN
  /\ routine = "active" /\ run[r].stage = "queued"
  /\ enrollment[e].status \in Runnable /\ enrollment[e].wake \in Reasons
  /\ run' = [run EXCEPT ![r].stage = "running", ![r].trigger = enrollment[e].wake]
  /\ enrollment' = [enrollment EXCEPT ![e].wake = "none"]
  /\ UNCHANGED routine

Park(r) ==
  /\ run[r].stage = "running" /\ ~run[r].ending
  /\ run' = [run EXCEPT ![r].stage = "waiting"]
  /\ UNCHANGED <<enrollment, routine>>

Replay(r, from, to) ==
  /\ routine = "active" /\ run[r].stage = from /\ ~run[r].ending
  /\ run' = [run EXCEPT ![r].stage = to]
  /\ UNCHANGED <<enrollment, routine>>

Ending(r, ending) ==
  LET e == run[r].owner IN
  /\ run[r].stage = "running" /\ ~run[r].ending
  /\ run' = [run EXCEPT ![r].ending = TRUE]
  /\ enrollment' = [enrollment EXCEPT ![e] =
       IF ending = "finish" THEN [Closed(e, "finished") EXCEPT !.misses = 0]
       ELSE [@ EXCEPT !.misses = 0, !.wake = MergeWake(@, "timer"),
         !.status = IF ending = "ask" THEN "asking" ELSE enrollment[e].status,
         !.question = ending = "ask" \/ enrollment[e].question]]
  /\ UNCHANGED routine

Settle(r) ==
  LET e == run[r].owner IN
  /\ run[r].stage \in {"running", "waiting", "replay"}
  /\ enrollment' = IF run[r].ending THEN enrollment
       ELSE [enrollment EXCEPT ![e] =
         IF enrollment[e].misses = 1 THEN [Closed(e, "stuck") EXCEPT !.misses = 2]
         ELSE [@ EXCEPT !.misses = 1, !.wake = MergeWake(@, "timer")]]
  /\ run' = [run EXCEPT ![r] = IdleRun]
  /\ UNCHANGED routine

Close(e, status) ==
  /\ Live(e)
  /\ enrollment' = [enrollment EXCEPT ![e] = Closed(e, status)]
  /\ run' = IF Mutation = "unfencedEnd" THEN run ELSE Drop(e)
  /\ UNCHANGED routine

Pause ==
  /\ routine = "active" /\ routine' = "paused"
  /\ enrollment' = [e \in Enrollments |->
       LET owned == Outstanding(e) IN
       IF owned = {} THEN enrollment[e]
       ELSE LET r == CHOOSE i \in owned : TRUE IN
            IF run[r].stage = "queued" \/ run[r].ending THEN enrollment[e]
            ELSE [enrollment[e] EXCEPT !.wake = MergeWake(@, run[r].trigger)]]
  /\ run' = [r \in Runs |-> IdleRun]

Resume ==
  /\ routine = "paused" /\ routine' = "active"
  /\ UNCHANGED <<enrollment, run>>

Approve ==
  /\ routine \in {"active", "paused"} /\ routine' = "active"
  /\ run' = [r \in Runs |-> IF run[r].stage = "queued" THEN IdleRun ELSE run[r]]
  /\ UNCHANGED enrollment

Archive ==
  /\ routine # "archived" /\ routine' = "archived"
  /\ enrollment' = [e \in Enrollments |-> IF Live(e) THEN Closed(e, "stopped") ELSE enrollment[e]]
  /\ run' = [r \in Runs |-> IdleRun]

Next ==
  /\ Pause \/ Resume \/ Approve \/ Archive
     \/ (\E e \in Enrollments : Start(e) \/ Event(e) \/ Answer(e) \/ Close(e, "stopped") \/ Close(e, "expired"))
     \/ (\E e \in Enrollments, r \in Runs : Queue(e, r))
     \/ (\E r \in Runs : Claim(r) \/ Park(r) \/ Settle(r)
          \/ Replay(r, "waiting", "replay") \/ Replay(r, "replay", "running")
          \/ (\E ending \in {"ask", "wake", "finish"} : Ending(r, ending)))
  /\ UNCHANGED depth

OneLive == Cardinality({e \in Enrollments : Live(e)}) <= 1
OneRun == \A e \in Enrollments : Cardinality(Outstanding(e)) <= 1
HasNextStep == \A e \in Enrollments :
  /\ (enrollment[e].status \in Runnable => enrollment[e].wake # "none" \/ Outstanding(e) # {})
  /\ (enrollment[e].status = "stuck" => enrollment[e].wake = "none" /\ Outstanding(e) = {})
  /\ (\A r \in Outstanding(e) : run[r].stage = "queued" => enrollment[e].wake # "none")
EndedIsFenced == \A e \in Enrollments :
  ~Live(e) => (\A r \in Outstanding(e) : enrollment[e].status = "finished" /\ run[r].ending)
QuestionMatchesState == \A e \in Enrollments : (enrollment[e].status = "asking") = enrollment[e].question

\* Separate lock model. Each acquisition can interleave. The claim's reverse
\* record lookup is SKIP LOCKED except in the blocking-claim mutant.
Path ==
  [recordWriter |-> <<"record", "routine", "enrollment", "run", "task">>,
   claim |-> <<"routine", "enrollment", "run", "record">>,
   task |-> <<"routine", "enrollment", "run", "task">>]
Owns(a, key) == \E i \in 1..depth[a] : Path[a][i] = key
WaitingFor(a, b) ==
  /\ a # b /\ depth[a] < Len(Path[a])
  /\ ~(a = "claim" /\ depth[a] = 3 /\ Mutation # "blockingClaim")
  /\ Owns(b, Path[a][depth[a] + 1])

Acquire(a) ==
  /\ depth[a] < Len(Path[a])
  /\ ~ (\E b \in Actors : Owns(b, Path[a][depth[a] + 1]))
  /\ depth' = [depth EXCEPT ![a] = @ + 1]
Release(a) ==
  /\ depth[a] = Len(Path[a])
     \/ (a = "claim" /\ depth[a] = 3 /\ Mutation # "blockingClaim"
         /\ (\E b \in Actors : Owns(b, "record")))
  /\ depth' = [depth EXCEPT ![a] = 0]
LockNext ==
  /\ \E a \in Actors : Acquire(a) \/ Release(a)
  /\ UNCHANGED <<enrollment, run, routine>>
NoLockCycle ==
  \A a, b, c \in Actors :
    ~ (WaitingFor(a, b) /\ (WaitingFor(b, a) \/ (WaitingFor(b, c) /\ WaitingFor(c, a))))

=============================================================================
