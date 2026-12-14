------------------------------- MODULE Jobs -------------------------------
EXTENDS Naturals, Sequences

CONSTANTS MaxRuns, MaxAttempts, DeliveryCount, ModelEffects, MaxVersion, Mutation

WaitingStates == {"Waiting", "NeedsYou"}
LiveStates == WaitingStates \cup {"Running", "Stuck"}
TerminalStates == {"Done", "Stopped", "Expired"}
Endings == {"wait", "ask", "finish"}
DeadlineStates == {"Before", "Due", "FinalStarted"}
StartWindows == {"Immediate", "Before", "Open", "Closed"}
Tokens == 1..MaxAttempts
ExternalIds == 1..DeliveryCount
StartId == 0
TimerId(token) == DeliveryCount + token
TimerIds == {TimerId(token) : token \in Tokens}
DeliveryIds == {StartId} \cup ExternalIds \cup TimerIds

NoBatch == [id |-> 0, rows |-> {}]
NoEffect == [batch |-> 0, attempt |-> 0, outcome |-> "None"]
Versions == 1..MaxVersion

\* activeVersion is the shared plan's active version; an admin approval moves
\* it. recordMatches says whether the focus record matches the plan's stopWhen
\* rule; people and agents change the record at any time.
VARIABLES job, inbox, handled, notes, runLog, timerCandidate, effect,
          activeVersion, recordMatches
vars == <<job, inbox, handled, notes, runLog, timerCandidate, effect,
          activeVersion, recordMatches>>
env == <<activeVersion, recordMatches>>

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
        !.slotReserved = FALSE, !.timer = 0, !.question = FALSE,
        !.refused = FALSE]

\* A claim under the job's lock reads the active version. Approval takes the
\* same lock, so the claim sees the current value. The stale-read mutation
\* lets it see any value the active version has had.
ReadableVersions ==
    IF Mutation = "staleActiveVersion" THEN 1..activeVersion ELSE {activeVersion}

AbandonEffect ==
    IF effect.outcome = "Pending" /\ effect.attempt = job.lease
    THEN [effect EXCEPT !.outcome = "Unknown"]
    ELSE effect

InitWith(window) ==
    /\ job = [phase |-> "New", batch |-> NoBatch, lease |-> 0,
               lastToken |-> 0, runs |-> 0, slotReserved |-> FALSE,
               failures |-> 0, deadline |-> "Before", access |-> TRUE,
               timer |-> 0, question |-> FALSE, version |-> 1,
               runVersion |-> 1, refused |-> FALSE, stopRule |-> FALSE,
               startWindow |-> window, missedStart |-> FALSE]
    /\ inbox = {} /\ handled = {} /\ notes = 0 /\ runLog = <<>>
    /\ timerCandidate = 0 /\ effect = NoEffect
    /\ activeVersion = 1 /\ recordMatches = FALSE

Init == InitWith("Immediate")

Start ==
    /\ job.phase = "New"
    /\ job' = [job EXCEPT !.phase = "Waiting", !.version = activeVersion,
                   !.runVersion = activeVersion]
    /\ inbox' = {StartId}
    /\ UNCHANGED <<handled, notes, runLog, timerCandidate, effect, env>>

Deliver(id) ==
    /\ Live
    /\ id \notin inbox
    /\ inbox' = inbox \cup {id}
    /\ UNCHANGED <<job, handled, notes, runLog, timerCandidate, effect, env>>

\* A claim is a new run when no run holds the slot, and a recovery of the open
\* run otherwise. A new run first moves the job to the active version. A
\* recovered attempt finishes on the version its run started on.
NewRun == ~job.slotReserved
ClaimVersion(seen) ==
    IF NewRun \/ Mutation = "moveInFlight"
    THEN IF Mutation = "keepOldVersion" THEN job.version ELSE seen
    ELSE job.version

ClaimGuard(retry) ==
    /\ IF retry THEN job.phase = "Stuck" ELSE job.phase \in WaitingStates
    /\ job.access
    /\ Pending # {} \/ AtDeadline \/ retry \/ job.slotReserved
    /\ job.runs > 0 \/ job.startWindow \in {"Immediate", "Open"}
       \/ (Mutation = "earlyFirstClaim" /\ job.startWindow = "Before")
       \/ (Mutation = "lateFirstClaim" /\ job.startWindow = "Closed")

Claim(retry, seen) ==
    LET token == job.lastToken + 1
        version == ClaimVersion(seen)
        batch == IF job.batch = NoBatch
                 THEN [id |-> token, rows |-> Pending]
                 ELSE IF Mutation = "reclaimLateRows"
                      THEN [job.batch EXCEPT !.rows = Pending]
                      ELSE job.batch
    IN
    /\ ClaimGuard(retry)
    /\ ~recordMatches \/ Mutation = "ignoreStopRule"
    /\ token \in Tokens
    /\ job.slotReserved \/ job.runs < MaxRuns
    /\ job' = [job EXCEPT !.phase = "Running", !.lease = token,
                   !.lastToken = token, !.batch = batch,
                   !.runs = IF job.slotReserved THEN @ ELSE @ + 1,
                   !.slotReserved = TRUE,
                   !.deadline = IF AtDeadline THEN "FinalStarted" ELSE @,
                   !.failures = IF retry THEN 0 ELSE @,
                   !.version = version,
                   !.runVersion = IF NewRun \/ Mutation = "moveInFlight"
                                  THEN version ELSE @]
    /\ handled' = IF Mutation = "consumeOnClaim"
                  THEN handled \cup batch.rows ELSE handled
    /\ UNCHANGED <<inbox, notes, runLog, timerCandidate, effect, env>>

\* The same claim, when the focus record matches stopWhen: the job moves to
\* the active version if no run is open, then ends Stopped with the reason
\* stop_rule. No run starts and no token is issued.
StopAtClaim(retry, seen) ==
    LET moved == [job EXCEPT !.version = IF NewRun THEN seen ELSE @]
        stopped == IF Mutation = "stopRuleKeepsTimer"
                   THEN [Fence(moved) EXCEPT !.phase = "Stopped"]
                   ELSE EndJob(moved, "Stopped")
    IN
    /\ ClaimGuard(retry)
    /\ recordMatches
    /\ job' = [stopped EXCEPT !.stopRule = TRUE]
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, effect, env>>

LoseLease ==
    /\ job.phase = "Running"
    /\ job' = [Fence(job) EXCEPT !.phase = IdlePhase,
                   !.batch = IF Mutation = "forgetBatch" THEN NoBatch ELSE @,
                   !.slotReserved = IF Mutation = "forgetBatch" THEN FALSE ELSE @]
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, env>>

Settle(token, ending, setTimer) ==
    LET canFinish == Late = {}
                     \/ (Mutation = "finishWithLateRows" /\ ~FinalRun)
                     \/ (Mutation = "finishFinalWithLateRows" /\ FinalRun)
        stopByRule == job.refused /\ Mutation # "settleIgnoresRefusal"
        phase == IF ending = "finish" /\ canFinish THEN "Done"
                 ELSE IF FinalRun THEN "Expired"
                 ELSE IF stopByRule THEN "Stopped"
                 ELSE IF ending = "ask" THEN "NeedsYou" ELSE "Waiting"
        settled == [Fence(job) EXCEPT !.phase = phase, !.batch = NoBatch,
                        !.slotReserved = FALSE, !.failures = 0,
                        !.timer = IF setTimer THEN token ELSE @,
                        !.question = (ending = "ask"), !.refused = FALSE]
    IN
    /\ OwnsSettlement(token)
    /\ ~setTimer \/ (ending # "finish" /\ ~AtDeadline)
    /\ job' = IF phase \in TerminalStates
               THEN [EndJob(settled, phase) EXCEPT !.stopRule = (phase = "Stopped")]
               ELSE settled
    /\ inbox' = IF Mutation = "discardLateRows" /\ phase = "Expired"
                 THEN inbox \ Late ELSE inbox
    /\ handled' = handled \cup job.batch.rows
    /\ notes' = token
    /\ runLog' = Append(runLog, [attempt |-> token, ending |-> ending,
                                  requestedTimer |-> setTimer])
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<timerCandidate, env>>

Fail(token) ==
    LET failures == job.failures + 1
        failed == [Fence(job) EXCEPT !.failures = failures,
                       !.slotReserved = FALSE, !.question = FALSE,
                       !.refused = FALSE,
                       !.timer = IF job.timer = 0 THEN token ELSE @,
                       !.phase = IF failures = 2 THEN "Stuck" ELSE "Waiting"]
    IN
    /\ Current(token)
    /\ job' = IF FinalRun THEN EndJob(failed, "Expired") ELSE failed
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, env>>

ObserveTimer ==
    /\ timerCandidate = 0
    /\ job.timer # 0
    /\ timerCandidate' = job.timer
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, effect, env>>

FireTimer ==
    /\ Live
    /\ timerCandidate # 0
    /\ timerCandidate = job.timer \/ Mutation = "staleTimer"
    /\ TimerId(timerCandidate) \notin inbox
    /\ job' = [job EXCEPT !.timer = 0]
    /\ inbox' = inbox \cup {TimerId(timerCandidate)}
    /\ timerCandidate' = 0
    /\ UNCHANGED <<handled, notes, runLog, effect, env>>

DiscardTimerCandidate ==
    /\ timerCandidate # 0
    /\ timerCandidate # job.timer
    /\ timerCandidate' = 0
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, effect, env>>

Stop ==
    /\ Live
    /\ job' = EndJob(job, "Stopped")
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, env>>

AdvanceStartWindow ==
    /\ Live
    /\ job.startWindow \in {"Before", "Open"}
    /\ job' = [job EXCEPT !.startWindow = IF @ = "Before" THEN "Open" ELSE "Closed"]
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, effect, env>>

ExpireMissedStart ==
    /\ Live /\ job.startWindow = "Closed" /\ job.runs = 0
    /\ job' = [EndJob(job, "Expired") EXCEPT !.missedStart = TRUE]
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, effect, env>>

ReachDeadline ==
    LET due == [Fence(job) EXCEPT !.deadline = "Due"]
    IN
    /\ Live /\ ~AtDeadline
    /\ job.startWindow = "Immediate" \/ job.runs > 0
    /\ job' = IF job.phase = "Stuck" \/ job.runs = MaxRuns
               THEN EndJob(due, "Expired")
               ELSE [due EXCEPT !.phase = IdlePhase]
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, env>>

ExpireFinalWindow ==
    /\ Live /\ job.deadline = "FinalStarted"
    /\ job' = EndJob(job, "Expired")
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, env>>

RevokeAccess ==
    LET revoked == [Fence(job) EXCEPT !.access = FALSE, !.phase = "Stuck"]
    IN
    /\ Live /\ job.access
    /\ job' = IF AtDeadline THEN EndJob(revoked, "Expired") ELSE revoked
    /\ effect' = AbandonEffect
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, env>>

RestoreAccess ==
    /\ job.phase = "Stuck" /\ ~job.access
    /\ job' = [job EXCEPT !.access = TRUE]
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, effect, env>>

\* One representative logical intent with an immutable batch and admission
\* token. Resolving this row never writes the job or admits another effect.
AdmitEffect(token) ==
    /\ ModelEffects
    /\ IF Mutation = "unfencedEffect" THEN job.lease # 0 ELSE Current(token)
    /\ job.access
    /\ ~recordMatches \/ Mutation = "sendWhileMatching"
    /\ effect = NoEffect
    /\ effect' = [batch |-> job.batch.id, attempt |-> token, outcome |-> "Pending"]
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, timerCandidate, env>>

\* A send asked for while the record matches stopWhen is refused with
\* stop_rule and admits no intent. The run goes on, and its settlement stops
\* the job.
RefuseEffect(token) ==
    /\ ModelEffects
    /\ Current(token)
    /\ job.access
    /\ recordMatches
    /\ ~job.refused
    /\ job' = [job EXCEPT !.refused = TRUE]
    /\ UNCHANGED <<inbox, handled, notes, runLog, timerCandidate, effect, env>>

\* An admin approves a new version of the shared plan.
Approve ==
    /\ ~Terminal
    /\ activeVersion < MaxVersion
    /\ activeVersion' = activeVersion + 1
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, timerCandidate, effect,
                   recordMatches>>

\* A person or an agent changes the focus record so that it starts or stops
\* matching stopWhen. Nothing watches the record: the job sees it only at a
\* claim or a send.
ChangeRecord ==
    /\ ~Terminal
    /\ recordMatches' = ~recordMatches
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, timerCandidate, effect,
                   activeVersion>>

ResolveEffect(outcome) ==
    /\ effect.outcome \in {"Pending", "Unknown"}
    /\ effect' = [effect EXCEPT !.outcome = outcome]
    /\ UNCHANGED <<job, inbox, handled, notes, runLog, timerCandidate, env>>

Next ==
    \/ Start
    \/ \E id \in ExternalIds : Deliver(id)
    \/ \E retry \in BOOLEAN, seen \in ReadableVersions :
        Claim(retry, seen) \/ StopAtClaim(retry, seen)
    \/ LoseLease
    \/ \E token \in 1..job.lastToken :
        \/ \E ending \in Endings, setTimer \in BOOLEAN : Settle(token, ending, setTimer)
        \/ Fail(token)
        \/ AdmitEffect(token)
        \/ RefuseEffect(token)
    \/ ObserveTimer
    \/ FireTimer
    \/ DiscardTimerCandidate
    \/ Stop
    \/ AdvanceStartWindow
    \/ ExpireMissedStart
    \/ ReachDeadline
    \/ ExpireFinalWindow
    \/ RevokeAccess
    \/ RestoreAccess
    \/ \E outcome \in {"Done", "Failed"} : ResolveEffect(outcome)
    \/ Approve
    \/ ChangeRecord

Spec == Init /\ [][Next]_vars
ScheduledSpec == InitWith("Before") /\ [][Next]_vars

TypeOK ==
    /\ job \in [phase : {"New"} \cup LiveStates \cup TerminalStates,
              batch : [id : 0..MaxAttempts, rows : SUBSET DeliveryIds],
              lease : 0..MaxAttempts, lastToken : 0..MaxAttempts,
              runs : 0..MaxRuns, slotReserved : BOOLEAN, failures : 0..2,
              deadline : DeadlineStates, access : BOOLEAN, timer : 0..MaxAttempts,
              question : BOOLEAN, version : Versions, runVersion : Versions,
              refused : BOOLEAN, stopRule : BOOLEAN,
              startWindow : StartWindows, missedStart : BOOLEAN]
    /\ activeVersion \in Versions /\ recordMatches \in BOOLEAN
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

FirstLeaseInStartWindow ==
    [][job.runs = 0 /\ job'.runs > 0 => job.startWindow \in {"Immediate", "Open"}]_vars

MissedStartHasNoRun ==
    job.missedStart => job.phase = "Expired" /\ job.startWindow = "Closed"
        /\ job.runs = 0 /\ job.deadline = "Before" /\ effect = NoEffect

ClosingMissedStartPreservesInbox ==
    [][ExpireMissedStart => UNCHANGED <<inbox, handled, notes, runLog, effect>>]_vars

DoneHasNoPending == job.phase = "Done" => Pending = {}

\* A job the stop rule ended is Stopped and holds no lease, timer, batch or
\* run slot. A refused send belongs to the open run.
StopRuleEndsCleanly ==
    /\ job.stopRule => /\ job.phase = "Stopped" /\ job.lease = 0
                       /\ job.timer = 0 /\ job.batch = NoBatch
                       /\ ~job.slotReserved
    /\ job.refused => job.slotReserved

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

StartsRun == job.phase # "Running" /\ job'.phase = "Running"

NewRunUsesActiveVersion ==
    [][StartsRun /\ ~job.slotReserved =>
        job'.version = activeVersion /\ job'.runVersion = activeVersion]_vars

RecoveryKeepsRunVersion ==
    [][StartsRun /\ job.slotReserved =>
        job'.runVersion = job.runVersion /\ job'.version = job.version]_vars

VersionNeverGoesBack == [][job'.version >= job.version]_vars

ClaimRespectsStopRule == [][StartsRun => ~recordMatches]_vars

SendRespectsStopRule ==
    [][effect = NoEffect /\ effect' # NoEffect => ~recordMatches]_vars

RefusalStopsAtSettlement ==
    [][runLog' # runLog =>
        (job'.phase = "Stopped") <=> (job.refused /\ ~FinalRun /\ job'.phase # "Done")]_vars
=============================================================================
