----------------------------- MODULE AgentWakes -----------------------------
\* When an assignment waits, wakes and ends (agents-rebuild-step-2 sections 7 and 8).
\* A run is a routine's or the model's. Each action is one transaction. The
\* check of an ending and its settlement are two, so others can come between.
EXTENDS Naturals, FiniteSets

CONSTANTS MaxRuns, MaxEvents, Mutation

Live == {"waiting", "running"}
\* Deliveries: a member's message, a wake-up and a tick; m is read by the model, r calls the routine.
Deliveries == {"msg", "mWake", "rWake", "mTick", "rTick", "rResolved"}
RoutineOnes == {"rWake", "rTick", "rResolved"}

VARIABLES st, run, last, due, inbox, claimed, wakes, sched, before, step,
          everModel, ending, runs, events, excused, reports, finished, mcall
vars == <<st, run, last, due, inbox, claimed, wakes, sched, before, step,
          everModel, ending, runs, events, excused, reports, finished, mcall>>

\* sched: what the enabled schedule with key 'trigger' calls. before: its next
\* tick comes before the assignment expires. step: an unknown step of the
\* routine's call. last: this is the last run. due: the time is up. finished: the
\* model's latest run finished, and only a routine that waited its turn kept it live. mcall:
\* an open function call of the model, which goes on once its step is settled.
Standing == /\ st \in Live
            /\ Mutation = "tickOnLastRun" \/ (~last /\ ~due)
SchedComing == sched # "none" /\ Standing /\ (before \/ Mutation = "tickAfterExpiry")

ModelWakes == "mWake" \in wakes \/ (sched = "model" /\ SchedComing)
RoutineComing == "rWake" \in wakes \/ (sched = "routine" /\ SchedComing)
RoutineDue == RoutineComing \/ (Mutation # "dueIgnoresQueue"
                                /\ (inbox \cap RoutineOnes # {} \/ step = "unknown"))

\* What the model may wait for.
Accepts == (IF ModelWakes THEN {"wakeup"} ELSE {})
           \cup (IF RoutineDue /\ Mutation # "noHandBack" THEN {"routine"} ELSE {})

Over == /\ ~everModel \/ Mutation # "neverOverAfterModel"
        /\ wakes = {} /\ (~SchedComing \/ finished \/ Mutation = "overIgnoresSchedule")
        /\ step # "unknown" /\ mcall # "open"

Init == /\ st = "running" /\ run = "none" /\ last = FALSE /\ due = FALSE
        /\ sched \in {"none", "model", "routine"} /\ before \in BOOLEAN
        /\ inbox \in {{"rTick"}, {"mTick"}} /\ claimed = {} /\ wakes = {} /\ step = "none"
        /\ everModel = FALSE /\ ending = "none"
        /\ runs = 0 /\ events = 0 /\ excused = FALSE /\ reports = 0 /\ finished = FALSE /\ mcall = "none"

Deliver(d) == inbox' = inbox \cup {d}

Message == /\ st \in Live /\ events < MaxEvents /\ Deliver("msg") /\ events' = events + 1
           /\ UNCHANGED <<st, run, last, due, claimed, wakes, sched, before, step, everModel,
                          ending, runs, excused, reports, finished, mcall>>
\* The tick goes to the standing assignment. Without one it starts another, not modelled here.
Tick == /\ Standing /\ sched # "none" /\ before /\ events < MaxEvents
        /\ Deliver(IF sched = "model" THEN "mTick" ELSE "rTick") /\ events' = events + 1
        /\ before' \in BOOLEAN
        /\ UNCHANGED <<st, run, last, due, claimed, wakes, sched, step, everModel,
                       ending, runs, excused, reports, finished, mcall>>
FireWake(w) == /\ st \in Live /\ ~due /\ w \in wakes /\ wakes' = wakes \ {w} /\ Deliver(w)
               /\ UNCHANGED <<st, run, last, due, claimed, sched, before, step, everModel,
                              ending, runs, events, excused, reports, finished, mcall>>
\* A member turns the schedule off. What stood for it then waits for its time limit, by their word.
Unschedule == /\ sched # "none" /\ st \in Live /\ sched' = "none" /\ excused' = TRUE
              /\ UNCHANGED <<st, run, last, due, inbox, claimed, wakes, before, step, everModel,
                             ending, runs, events, reports, finished, mcall>>
\* Evidence or a member settles the step. The routine's call goes on by its own delivery. When a
\* member dropped the call, the step stays an open item and its result is the model's to read.
Settled == /\ st \in Live /\ step \in {"unknown", "orphan"} /\ step' = "none"
           /\ Deliver(IF step = "unknown" \/ Mutation = "orphanCallsRoutine"
                      THEN "rResolved" ELSE "msg")
           /\ reports' = IF step = "orphan" /\ Mutation = "orphanCallsRoutine"
                         THEN reports + 1 ELSE reports
           /\ UNCHANGED <<st, run, last, due, claimed, wakes, sched, before, everModel,
                          ending, runs, events, excused, finished, mcall>>
Drop == /\ st = "waiting" /\ run = "none" /\ step = "unknown" /\ step' = "orphan"
        /\ Deliver("rResolved") /\ reports' = reports + 1 /\ excused' = TRUE
        /\ UNCHANGED <<st, run, last, due, claimed, wakes, sched, before, everModel, ending,
                       runs, events, finished, mcall>>

Claim == /\ st \in Live /\ run = "none" /\ inbox # {} /\ runs < MaxRuns
         /\ \E kind \in {"model", "routine"} :
              LET mine == IF kind = "model" THEN inbox \ RoutineOnes ELSE inbox \cap RoutineOnes
              IN /\ mine # {}
                 /\ due /\ inbox \ RoutineOnes # {} => kind = "model"
                 /\ \E one \in mine :
                      LET take == IF kind = "model" THEN mine ELSE {one}
                      IN claimed' = take /\ inbox' = inbox \ take
                 /\ run' = kind
         /\ st' = "running" /\ runs' = runs + 1 /\ last' = (due \/ runs + 1 = MaxRuns)
         /\ ending' = "none"
         /\ UNCHANGED <<due, wakes, sched, before, step, everModel, events, excused,
                        reports, finished, mcall>>
\* The model calls a function, whose step ends unknown. Settled later, the call goes on.
ModelCalls == /\ run = "model" /\ ending = "none" /\ mcall = "none" /\ mcall' = "open"
              /\ finished' = FALSE \* What comes after a finish keeps the assignment again.
              /\ UNCHANGED <<st, run, last, due, inbox, claimed, wakes, sched, before, step,
                             everModel, ending, runs, events, excused, reports>>
CallSettled == /\ st \in Live /\ mcall = "open" /\ mcall' = "settled" /\ Deliver("msg")
               /\ UNCHANGED <<st, run, last, due, claimed, wakes, sched, before, step,
                              everModel, ending, runs, events, excused, reports, finished>>
\* The run is lost or fails and gives everything back. It spends nothing.
Lose == /\ run # "none" /\ inbox' = inbox \cup claimed /\ claimed' = {} /\ run' = "none"
        /\ st' = "waiting" /\ last' = due /\ runs' = runs - 1 /\ ending' = "none"
        /\ UNCHANGED <<due, wakes, sched, before, step, everModel, events, excused,
                       reports, finished, mcall>>
TimeUp == /\ st \in Live /\ ~due /\ due' = TRUE /\ run' = "none" /\ claimed' = {}
          /\ inbox' = inbox \cup claimed \cup {"msg"} /\ st' = "waiting" /\ ending' = "none"
          /\ runs' = IF run = "none" THEN runs ELSE runs - 1
          /\ last' = TRUE
          /\ UNCHANGED <<wakes, sched, before, step, everModel, events, excused,
                         reports, finished, mcall>>

SetWake(w) == /\ run = (IF w = "mWake" THEN "model" ELSE "routine") /\ ending = "none" /\ ~due
              /\ wakes' = wakes \cup {w} /\ events < MaxEvents /\ events' = events + 1
              /\ UNCHANGED <<st, run, last, due, inbox, claimed, sched, before, step, everModel,
                             ending, runs, excused, reports, finished, mcall>>
ReadMore == /\ run = "model" /\ ending = "none" /\ inbox \ RoutineOnes # {}
            /\ claimed' = claimed \cup (inbox \ RoutineOnes) /\ inbox' = inbox \cap RoutineOnes
            /\ UNCHANGED <<st, run, last, due, wakes, sched, before, step, everModel,
                           ending, runs, events, excused, reports, finished, mcall>>

ModelEnds == /\ run = "model" /\ ending = "none"
             /\ \E e \in Accepts \cup {"finish"} : ending' = e
             /\ everModel' = TRUE
             /\ UNCHANGED <<st, run, last, due, inbox, claimed, wakes, sched, before, step, runs,
                            events, excused, reports, finished, mcall>>
RoutineEnds == /\ run = "routine" /\ ending = "none"
               /\ \/ step' = step /\ excused' = excused
                     /\ ending' = IF Over THEN "over" ELSE "back"
                  \* One call with an unknown step is enough.
                  \/ step = "none" /\ reports = 0 /\ step' = "unknown" /\ ending' = "back"
                     /\ excused' = excused
                  \* It threw. The assignment stays and shows the error, with no retry (section 7).
                  \/ step' = step /\ excused' = TRUE /\ ending' = "threw"
               /\ UNCHANGED <<st, run, last, due, inbox, claimed, wakes, sched, before, everModel,
                              runs, events, reports, finished, mcall>>

Settle == /\ run # "none" /\ ending # "none"
          /\ LET late == inbox # {}
                 kept == ending = "finish" /\ late /\ inbox \subseteq RoutineOnes
                         /\ Mutation # "finishKeepsWakes"
                 next == IF ending \in {"finish", "over"} /\ ~late THEN "done"
                         ELSE IF due \/ (last /\ ending # "threw") THEN "expired"
                         ELSE IF late THEN "running" ELSE "waiting"
             IN /\ st' = next
                /\ wakes' = IF next \in Live /\ ~kept THEN wakes ELSE {}
                /\ finished' = IF run = "model" THEN kept ELSE finished
                /\ mcall' = IF kept /\ mcall = "open" /\ Mutation # "finishKeepsCalls"
                            THEN "none" ELSE mcall
          /\ run' = "none" /\ claimed' = {} /\ ending' = "none" /\ last' = due
          /\ UNCHANGED <<due, inbox, sched, before, step, everModel, runs, events,
                         excused, reports>>

Next == ModelCalls \/ CallSettled \/ Message \/ Tick \/ (\E w \in {"mWake", "rWake"} : FireWake(w) \/ SetWake(w))
        \/ Unschedule \/ Settled \/ Drop \/ Claim \/ Lose \/ TimeUp \/ ReadMore
        \/ ModelEnds \/ RoutineEnds \/ Settle
Spec == Init /\ [][Next]_vars

\* A live assignment that nobody runs has something to wake it, unless a member
\* took it away or its routine failed.
SomethingWakesIt ==
    st = "waiting" /\ run = "none" /\ ~excused /\ ~due /\ runs < MaxRuns
        => inbox # {} \/ wakes # {} \/ SchedComing \/ step = "unknown" \/ mcall = "open"

\* With a routine still due, the model has an ending that leaves the assignment as it was.
CanHandBack ==
    run = "model" /\ ending = "none"
        /\ ("rWake" \in wakes \/ inbox \cap RoutineOnes # {} \/ step = "unknown"
            \/ (sched = "routine" /\ before /\ ~last /\ ~due))
        => "routine" \in Accepts

\* A tick never goes to an assignment that is in its last run: it would end without it.
TickReachesALiveOne == [][Tick => ~last /\ ~due]_vars

\* A routine does not end an assignment that its schedule or a wake-up comes back to.
RoutineKeepsIt ==
    [][RoutineEnds /\ ending' = "over"
        => wakes = {} /\ (finished \/ ~(sched # "none" /\ before /\ ~last /\ ~due))]_vars

\* Once the model finished, what it had set is gone and the routine that was left ends the
\* assignment, unless that routine set something itself.
FinishHolds ==
    [][/\ (Settle /\ ending = "finish" /\ st' \in Live /\ inbox \subseteq RoutineOnes => wakes' = {})
       /\ (RoutineEnds /\ finished /\ wakes = {} /\ step = "none" /\ step' = "none"
             => ending' \in {"over", "threw"})]_vars

\* Nor does a function the model had started go on after it.
NoCallOutlivesFinish == finished => mcall # "open"

\* What an accepted wait names comes while the assignment lives.
WaitIsTrue ==
    [][ModelEnds /\ ending' = "wakeup"
        => "mWake" \in wakes \/ (sched = "model" /\ before)]_vars

\* The end of one call is reported once.
ReportedOnce == reports <= 1

EndIsFinal == [][st \notin Live => UNCHANGED <<st, run, wakes>>]_vars
=============================================================================
