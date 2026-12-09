------------------------------- MODULE Jobs -------------------------------
EXTENDS Naturals, Sequences

CONSTANTS MaxRuns, MaxAttempts, DeliveryCount, ModelEffects, Mutation

WaitingStates == {"Waiting", "NeedsYou"}
LiveStates == WaitingStates \cup {"Running", "Stuck"}
TerminalStates == {"Done", "Stopped", "Expired"}
Endings == {"wait", "ask", "finish"}
DeadlineStates == {"Before", "Due", "FinalStarted"}
Tokens == 1..MaxAttempts
ExternalIds == 1..DeliveryCount
StartId == 0
TimerId(token) == DeliveryCount + token
TimerIds == {TimerId(token) : token \in Tokens}
DeliveryIds == {StartId} \cup ExternalIds \cup TimerIds

NoBatch == [id |-> 0, rows |-> {}]
NoEffect == [batch |-> 0, attempt |-> 0, outcome |-> "None"]

VARIABLES job, inbox, handled, notes, runLog, timerCandidate, effect
vars == <<job, inbox, handled, notes, runLog, timerCandidate, effect>>

Live == job.phase \in LiveStates
Terminal == job.phase \in TerminalStates
Pending == inbox \ handled
Late == Pending \ job.batch.rows
AtDeadline == job.deadline # "Before"
FinalRun == AtDeadline \/ job.runs = MaxRuns
Current(token) == Live /\ job.lease = token
OwnsSettlement(token) ==
    Current(token)
    \/ (Mutation = "unfencedSettlement" /\ job.lease # 0)
    \/ (Mutation = "unfencedTerminal" /\ Terminal)

IdlePhase == IF job.question THEN "NeedsYou" ELSE "Waiting"

Fence(j) == [j EXCEPT !.lease = 0]
EndJob(j, phase) ==
    [Fence(j) EXCEPT !.phase = phase, !.batch = NoBatch,
        !.slotReserved = FALSE, !.timer = 0, !.question = FALSE]

AbandonEffect ==
    IF effect.outcome = "Pending" /\ effect.attempt = job.lease
    THEN [effect EXCEPT !.outcome = "Unknown"]
    ELSE effect

Init ==
    /\ job = [phase |-> "New", batch |-> NoBatch, lease |-> 0,
               lastToken |-> 0, runs |-> 0, slotReserved |-> FALSE,
               failures |-> 0, deadline |-> "Before", access |-> TRUE,
               timer |-> 0, question |-> FALSE]
    /\ inbox = {} /\ handled = {} /\ notes = 0 /\ runLog = <<>>
    /\ timerCandidate = 0 /\ effect = NoEffect

Start ==
    /\ job.phase = "New"
    /\ job' = [job EXCEPT !.phase = "Waiting"]
    /\ inbox' = {StartId}
    /\ UNCHANGED <<handled, notes, runLog, timerCandidate, effect>>

Deliver(id) ==
    /\ Live
    /\ id \notin inbox
    /\ inbox' = inbox \cup {id}
    /\ UNCHANGED <<job, handled, notes, runLog, timerCandidate, effect>>

Claim(retry) ==
    LET token == job.lastToken + 1
        batch == IF job.batch = NoBatch
                 THEN [id |-> token, rows |-> Pending]
                 ELSE IF Mutation = "reclaimLateRows"
                      THEN [job.batch EXCEPT !.rows = Pending]
                      ELSE job.batch
    IN
    /\ IF retry THEN job.phase = "Stuck" ELSE job.phase \in WaitingStates
    /\ job.access
    /\ Pending # {} \/ AtDeadline \/ retry \/ job.slotReserved
    /\ token \in Tokens
    /\ job.slotReserved \/ job.runs < MaxRuns
    /\ job' = [job EXCEPT !.phase = "Running", !.lease = token,
                   !.lastToken = token, !.batch = batch,
                   !.runs = IF job.slotReserved THEN @ ELSE @ + 1,
                   !.slotReserved = TRUE,
                   !.deadline = IF AtDeadline THEN "FinalStarted" ELSE @,
                   !.failures = IF retry THEN 0 ELSE @]
    /\ handled' = IF Mutation = "consumeOnClaim"
                  THEN handled \cup batch.rows ELSE handled
    /\ UNCHANGED <<inbox, notes, runLog, timerCandidate, effect>>

LoseLease ==
    /\ job.phase = "Running"
    /\ job' = [Fence(job) EXCEPT !.phase = IdlePhase,
                   !.batch = IF Mutation = "forgetBatch" THEN NoBatch ELSE @,
                   !.slotReserved = IF Mutation = "forgetBatch" THEN FALSE ELSE @]
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate>>

Settle(token, ending, setTimer) ==
    LET canFinish == Late = {}
                     \/ (Mutation = "finishWithLateRows" /\ ~FinalRun)
                     \/ (Mutation = "finishFinalWithLateRows" /\ FinalRun)
        phase == IF ending = "finish" /\ canFinish THEN "Done"
                 ELSE IF FinalRun THEN "Expired"
                 ELSE IF ending = "ask" THEN "NeedsYou" ELSE "Waiting"
        settled == [Fence(job) EXCEPT !.phase = phase, !.batch = NoBatch,
                        !.slotReserved = FALSE, !.failures = 0,
                        !.timer = IF setTimer THEN token ELSE @,
                        !.question = (ending = "ask")]
    IN
    /\ OwnsSettlement(token)
    /\ ~setTimer \/ (ending # "finish" /\ ~AtDeadline)
    /\ job' = IF phase \in TerminalStates THEN EndJob(settled, phase)
               ELSE settled
    /\ inbox' = IF Mutation = "discardLateRows" /\ phase = "Expired"
                 THEN inbox \ Late ELSE inbox
    /\ handled' = handled \cup job.batch.rows
    /\ notes' = token
    /\ runLog' = Append(runLog, [attempt |-> token, ending |-> ending,
                                  requestedTimer |-> setTimer])
    /\ effect' = AbandonEffect
    /\ UNCHANGED timerCandidate

Fail(token) ==
    LET failures == job.failures + 1
        failed == [Fence(job) EXCEPT !.failures = failures,
                       !.slotReserved = FALSE, !.question = FALSE,
                       !.timer = IF job.timer = 0 THEN token ELSE @,
                       !.phase = IF failures = 2 THEN "Stuck" ELSE "Waiting"]
    IN
    /\ Current(token)
    /\ job' = IF FinalRun THEN EndJob(failed, "Expired") ELSE failed
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate>>

ObserveTimer ==
    /\ timerCandidate = 0
    /\ job.timer # 0
    /\ timerCandidate' = job.timer
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, effect>>

FireTimer ==
    /\ Live
    /\ timerCandidate # 0
    /\ timerCandidate = job.timer \/ Mutation = "staleTimer"
    /\ TimerId(timerCandidate) \notin inbox
    /\ job' = [job EXCEPT !.timer = 0]
    /\ inbox' = inbox \cup {TimerId(timerCandidate)}
    /\ timerCandidate' = 0
    /\ UNCHANGED <<handled, notes, runLog, effect>>

DiscardTimerCandidate ==
    /\ timerCandidate # 0
    /\ timerCandidate # job.timer
    /\ timerCandidate' = 0
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, effect>>

Stop ==
    /\ Live
    /\ job' = EndJob(job, "Stopped")
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate>>

ReachDeadline ==
    LET due == [Fence(job) EXCEPT !.deadline = "Due"]
    IN
    /\ Live /\ ~AtDeadline
    /\ job' = IF job.phase = "Stuck" \/ job.runs = MaxRuns
               THEN EndJob(due, "Expired")
               ELSE [due EXCEPT !.phase = IdlePhase]
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate>>

ExpireFinalWindow ==
    /\ Live /\ job.deadline = "FinalStarted"
    /\ job' = EndJob(job, "Expired")
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate>>

RevokeAccess ==
    LET revoked == [Fence(job) EXCEPT !.access = FALSE, !.phase = "Stuck"]
    IN
    /\ Live /\ job.access
    /\ job' = IF AtDeadline THEN EndJob(revoked, "Expired") ELSE revoked
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate>>

RestoreAccess ==
    /\ job.phase = "Stuck" /\ ~job.access
    /\ job' = [job EXCEPT !.access = TRUE]
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, effect>>

\* One representative logical intent with an immutable batch and admission
\* token. Resolving this row never writes the job or admits another effect.
AdmitEffect(token) ==
    /\ ModelEffects
    /\ IF Mutation = "unfencedEffect" THEN job.lease # 0 ELSE Current(token)
    /\ job.access
    /\ effect = NoEffect
    /\ effect' = [batch |-> job.batch.id, attempt |-> token, outcome |-> "Pending"]
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, timerCandidate>>

ResolveEffect(outcome) ==
    /\ effect.outcome \in {"Pending", "Unknown"}
    /\ effect' = [effect EXCEPT !.outcome = outcome]
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, timerCandidate>>

Next ==
    \/ Start
    \/ \E id \in ExternalIds : Deliver(id)
    \/ \E retry \in BOOLEAN : Claim(retry)
    \/ LoseLease
    \/ \E token \in 1..job.lastToken :
        \/ \E ending \in Endings, setTimer \in BOOLEAN : Settle(token, ending, setTimer)
        \/ Fail(token)
        \/ AdmitEffect(token)
    \/ ObserveTimer
    \/ FireTimer
    \/ DiscardTimerCandidate
    \/ Stop
    \/ ReachDeadline
    \/ ExpireFinalWindow
    \/ RevokeAccess
    \/ RestoreAccess
    \/ \E outcome \in {"Done", "Failed"} : ResolveEffect(outcome)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ job \in [phase : {"New"} \cup LiveStates \cup TerminalStates,
              batch : [id : 0..MaxAttempts, rows : SUBSET DeliveryIds],
              lease : 0..MaxAttempts, lastToken : 0..MaxAttempts,
              runs : 0..MaxRuns, slotReserved : BOOLEAN, failures : 0..2,
              deadline : DeadlineStates, access : BOOLEAN, timer : 0..MaxAttempts,
              question : BOOLEAN]
    /\ inbox \subseteq DeliveryIds /\ handled \subseteq inbox
    /\ notes \in 0..MaxAttempts /\ timerCandidate \in 0..MaxAttempts
    /\ Len(runLog) <= MaxRuns
    /\ \A i \in 1..Len(runLog) :
        runLog[i] \in [attempt : Tokens, ending : Endings, requestedTimer : BOOLEAN]
    /\ effect \in [batch : 0..MaxAttempts, attempt : 0..MaxAttempts,
                  outcome : {"None", "Pending", "Unknown", "Done", "Failed"}]

LeaseAndBatchAgree ==
    /\ (job.lease # 0) <=> (job.phase = "Running")
    /\ job.lease # 0 => job.lease = job.lastToken /\ job.slotReserved /\ job.access
    /\ job.slotReserved => job.batch # NoBatch
    /\ job.batch.rows \subseteq Pending
    /\ job.batch.id <= job.lastToken
    /\ Live /\ job.runs = MaxRuns => job.slotReserved

TimerAndEffectAgree ==
    /\ job.timer # 0 => TimerId(job.timer) \notin inbox
    /\ effect.outcome = "Pending" =>
        job.lease = effect.attempt /\ job.batch.id = effect.batch

TerminalCleanup ==
    Terminal => job.lease = 0 /\ job.timer = 0 /\ job.batch = NoBatch
                /\ ~job.slotReserved /\ ~job.question

DoneHasNoPending == job.phase = "Done" => Pending = {}

TerminalAbsorbs ==
    [][Terminal => UNCHANGED <<job, inbox, handled, notes, runLog>>]_vars

InboxRowsPersist ==
    [][inbox \subseteq inbox' /\ handled \subseteq handled']_vars

ClaimKeepsBatch ==
    [][job.phase # "Running" /\ job'.phase = "Running" =>
        IF job.batch = NoBatch THEN job'.batch.rows = Pending
        ELSE job'.batch = job.batch]_vars

FencingKeepsBatch ==
    [][job.phase = "Running" /\ job'.phase \in LiveStates /\ job'.lease = 0
        /\ runLog' = runLog =>
        /\ job'.batch = job.batch
        /\ job'.failures = job.failures => job'.slotReserved]_vars

ClaimHonorsRunBudget ==
    [][job.phase # "Running" /\ job'.phase = "Running" =>
        job'.runs = (IF job.slotReserved THEN job.runs ELSE job.runs + 1)]_vars

FencedSettlement ==
    [][runLog' # runLog =>
        job.phase = "Running" /\ runLog'[Len(runLog')].attempt = job.lease]_vars

AtomicSettlement ==
    [][IF runLog' = runLog
       THEN UNCHANGED <<notes, handled>>
       ELSE /\ Len(runLog') = Len(runLog) + 1
            /\ LET result == runLog'[Len(runLog')]
               IN /\ runLog' = Append(runLog, result)
                  /\ notes' = result.attempt
            /\ handled' \ handled = job.batch.rows
            /\ job'.lease = 0 /\ job'.batch = NoBatch]_vars

SettlementState ==
    [][runLog' # runLog =>
        LET ending == runLog'[Len(runLog')].ending
        IN /\ (job'.phase = "Done") <=> (ending = "finish" /\ Late = {})
           /\ (job'.phase = "Expired") <=> (FinalRun /\ job'.phase # "Done")
           /\ job'.phase \notin TerminalStates =>
               IF ending = "ask" THEN job'.phase = "NeedsYou" /\ job'.question
               ELSE job'.phase = "Waiting" /\ ~job'.question]_vars

SettlementTimer ==
    [][runLog' # runLog /\ job'.phase \notin TerminalStates =>
        LET result == runLog'[Len(runLog')]
        IN job'.timer = (IF result.requestedTimer THEN result.attempt ELSE job.timer)]_vars

TimerAdmissionIsCurrent ==
    [][(inbox' \ inbox) \cap TimerIds # {} =>
        /\ Live /\ job.timer # 0 /\ job'.timer = 0
        /\ inbox' \ inbox = {TimerId(job.timer)}]_vars

EffectAdmissionIsFenced ==
    [][effect = NoEffect /\ effect' # NoEffect =>
        /\ job.phase = "Running" /\ job.access
        /\ effect'.attempt = job.lease /\ effect'.batch = job.batch.id]_vars

EffectIdentityPersists ==
    [][effect # NoEffect =>
        effect'.attempt = effect.attempt /\ effect'.batch = effect.batch]_vars
=============================================================================
