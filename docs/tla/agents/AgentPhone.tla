----------------------------- MODULE AgentPhone -----------------------------
\* One assignment and its phone calls (agents-rebuild-step-3 section 6): a run of the
\* model and a call each hold a lease of their own, and a function may outlast the call.
\* Each action is one transaction under the assignment's lock. Twilio is outside.
EXTENDS Naturals

CONSTANTS MaxCalls, MaxRuns, Mutation

VARIABLES job, run, runs, call, calls, dialing, phone, asked, unread, told, saw,
          fn, holders, bad
vars == <<job, run, runs, call, calls, dialing, phone, asked, unread, told, saw,
          fn, holders, bad>>

\* job: "live", "done" by the model, "stopped" by a member, or "expired" by its run limit. run: "none", "open",
\* "finishing" (it saved a finish and has not settled), "dialing" (it was granted a dial and
\* waits for Twilio) or "lost" (its worker died). call: "none", "ringing", "open". calls: how many
\* there were, the last being the current one. dialing: whether the current call is one a run
\* placed. phone: what Twilio has of it, "none", "asked", "placed" or "refused". asked: how often
\* Twilio was asked to place the current call. unread: ended calls whose event no run has read.
\* told: events made for the current call. saw: whether the open run was told a call is going on.
\* fn: the voice's function, "none", "running", "stopped" or "done". holders: the leases at work
\* on it. bad: rules broken by an action.

OnCall == call \in {"ringing", "open"}
Rows == <<fn, holders>>
\* One run more than the limit may read a call.
RunLeft == runs < MaxRuns \/ (unread > 0 /\ (runs = MaxRuns \/ Mutation = "extraAgain"))
\* How a run that waits leaves the assignment: the last one closes it, unless a call keeps it.
AfterRun == IF runs >= MaxRuns /\ ~OnCall /\ (~(unread > 0 /\ RunLeft) \/ Mutation = "expireUnread")
            THEN "expired" ELSE job

Init == /\ job = "live" /\ run = "none" /\ runs = 0 /\ call = "none" /\ calls = 0
        /\ dialing = FALSE /\ phone = "none" /\ asked = 0 /\ unread = 1 /\ told = 0
        /\ saw = FALSE /\ fn = "none" /\ holders = {} /\ bad = {}

\* A run starts for what is unread. Never beside a call.
Claim == /\ job = "live" /\ run = "none" /\ unread > 0 /\ RunLeft
         /\ ~OnCall \/ Mutation = "claimOnCall"
         /\ run' = "open" /\ runs' = runs + 1 /\ unread' = 0 /\ saw' = FALSE
         /\ bad' = IF OnCall THEN bad \cup {"ran during a call"} ELSE bad
         \* What a call's function left is carried on first, by this run.
         /\ fn' = IF fn = "stopped" THEN "running" ELSE fn
         /\ holders' = IF fn = "stopped" THEN {"run"} ELSE holders
         /\ UNCHANGED <<job, call, calls, dialing, phone, asked, told>>

\* The run looks for functions to carry on between its steps. The call's own are not its.
Recover == /\ run = "open" /\ fn = "running" /\ holders = {"call"} /\ Mutation = "takeOver"
           /\ holders' = {"call", "run"}
           /\ UNCHANGED <<job, run, runs, call, calls, dialing, phone, asked, unread, told, saw,
                          fn, bad>>

\* What a call left half done during the run is carried on before the run may end.
Carry == /\ run = "open" /\ fn = "stopped" /\ fn' = "running" /\ holders' = {"run"}
         /\ UNCHANGED <<job, run, runs, call, calls, dialing, phone, asked, unread, told, saw, bad>>

\* Between steps the run reads what came. During a call it is told only that one goes on.
Read == /\ run = "open"
        /\ IF OnCall /\ Mutation # "readOnCall"
           THEN saw' = TRUE /\ UNCHANGED <<unread, bad>>
           ELSE /\ unread > 0 /\ unread' = 0 /\ UNCHANGED saw
                /\ bad' = IF OnCall THEN bad \cup {"read during a call"} ELSE bad
        /\ UNCHANGED <<job, run, runs, call, calls, dialing, phone, asked, told, Rows>>

\* The model finishes. The check comes before the settlement, which checks again.
Finish == /\ run = "open" /\ unread = 0 /\ ~OnCall /\ "run" \notin holders
          /\ fn # "stopped" \/ Mutation = "leaveIt"
          /\ run' = "finishing"
          /\ UNCHANGED <<job, runs, call, calls, dialing, phone, asked, unread, told, saw, Rows, bad>>
Settle == /\ run = "finishing"
          /\ \/ /\ unread = 0 /\ (~OnCall \/ Mutation = "finishAnyway")
                /\ job' = "done" /\ run' = "none"
             \/ /\ (OnCall \/ unread > 0) /\ run' = "open" /\ UNCHANGED job
          /\ UNCHANGED <<runs, call, calls, dialing, phone, asked, unread, told, saw, Rows, bad>>
\* It waits, for the call or for whatever wakes it.
Wait == /\ run = "open" /\ "run" \notin holders /\ fn # "stopped" /\ (OnCall => saw)
        /\ run' = "none" /\ job' = AfterRun
        /\ UNCHANGED <<runs, call, calls, dialing, phone, asked, unread, told, saw, Rows, bad>>

\* The dial's grant marks the call live before Twilio is asked.
Dial == /\ run = "open" /\ unread = 0 /\ ~OnCall /\ fn # "running" /\ calls < MaxCalls
        /\ run' = "dialing" /\ call' = "ringing" /\ calls' = calls + 1 /\ dialing' = TRUE
        /\ phone' = "asked" /\ asked' = 1 /\ told' = 0
        /\ UNCHANGED <<job, runs, unread, saw, Rows, bad>>
Twilio == /\ phone = "asked" /\ phone' \in {"placed", "refused"}
          /\ UNCHANGED <<job, run, runs, call, calls, dialing, asked, unread, told, saw, Rows, bad>>
\* Its answer arrives. An accepted dial ends the run. Of a refused one nothing is left.
Accepted == /\ run = "dialing" /\ phone = "placed" /\ run' = "none" /\ job' = AfterRun
            /\ UNCHANGED <<runs, call, calls, dialing, phone, asked, unread, told, saw, Rows, bad>>
Refused == /\ run = "dialing" /\ phone = "refused" /\ run' = "open" /\ phone' = "none"
           /\ call' = "none" /\ dialing' = FALSE
           /\ UNCHANGED <<job, runs, calls, asked, unread, told, saw, Rows, bad>>
\* The answer is lost: the run ends, and nothing says whether a phone rings.
NoAnswer == /\ run = "dialing" /\ run' = "none" /\ job' = AfterRun
            /\ UNCHANGED <<runs, call, calls, dialing, phone, asked, unread, told, saw, Rows, bad>>
Die == /\ run = "dialing" /\ run' = "lost"
       /\ UNCHANGED <<job, runs, call, calls, dialing, phone, asked, unread, told, saw, Rows, bad>>
\* The next claim takes the dead run up. The dial was granted, so it only settles as a wait.
Resume == /\ run = "lost" /\ job = "live"
          /\ IF Mutation = "dialAgain" /\ ~OnCall
             THEN asked' = asked + 1 /\ UNCHANGED <<run, job>>
             ELSE ~OnCall /\ run' = "none" /\ job' = AfterRun /\ UNCHANGED asked
          /\ asked < 3
          /\ UNCHANGED <<runs, call, calls, dialing, phone, unread, told, saw, Rows, bad>>

\* Somebody calls. While a call goes on they hear that nobody is available.
Ring == /\ job = "live" /\ ~OnCall /\ run # "dialing" /\ calls < MaxCalls
        /\ call' = "ringing" /\ calls' = calls + 1 /\ dialing' = FALSE /\ phone' = "placed"
        /\ asked' = 0 /\ told' = 0
        /\ UNCHANGED <<job, run, runs, unread, saw, Rows, bad>>
\* The voice takes the call. For a dial this can come before Twilio's answer.
Answer == /\ call = "ringing" /\ phone = "placed" /\ call' = "open"
          /\ UNCHANGED <<job, run, runs, calls, dialing, phone, asked, unread, told, saw, Rows, bad>>

\* The one transaction that ends a call: its lease, its function's worker and its event.
Close == /\ call' = "none" /\ told' = told + 1 /\ unread' = unread + 1
         /\ fn' = IF "call" \in holders THEN "stopped" ELSE fn
         /\ holders' = holders \ {"call"}
\* The stream's finish.
HangUp == /\ call = "open" /\ Close
          /\ UNCHANGED <<job, run, runs, calls, dialing, phone, asked, saw, bad>>
\* A status callback ends only a call the voice has not taken: its finish has the transcript.
Status == /\ phone = "placed" /\ (call = "ringing" \/ (call = "open" /\ Mutation = "statusEnds"))
          /\ Close
          /\ bad' = IF call = "open" THEN bad \cup {"lost what was said"} ELSE bad
          /\ UNCHANGED <<job, run, runs, calls, dialing, phone, asked, saw>>
\* The sweep: nobody took it in time, or the stream was lost.
Sweep == /\ OnCall /\ run # "dialing" /\ Close
         /\ UNCHANGED <<job, run, runs, calls, dialing, phone, asked, saw, bad>>
\* The same evidence comes again, after the call has ended.
Late == /\ call = "none" /\ told = 1 /\ Mutation = "closeAgain" /\ job = "live" /\ Close
        /\ UNCHANGED <<job, run, runs, calls, dialing, phone, asked, saw, bad>>

\* The voice starts a function, and its worker ends it.
Function == /\ call = "open" /\ fn = "none" /\ fn' = "running" /\ holders' = {"call"}
            /\ UNCHANGED <<job, run, runs, call, calls, dialing, phone, asked, unread, told, saw, bad>>
Done == /\ fn = "running" /\ fn' = "done" /\ holders' = {}
        /\ UNCHANGED <<job, run, runs, call, calls, dialing, phone, asked, unread, told, saw, bad>>

\* A member stops the assignment, which hangs up. Its event has nobody to read it.
Stop == /\ job = "live" /\ job' = "stopped" /\ run' = "none"
        /\ call' = "none" /\ holders' = {} /\ fn' = IF fn = "running" THEN "done" ELSE fn
        /\ told' = IF OnCall THEN told + 1 ELSE told
        /\ UNCHANGED <<runs, calls, dialing, phone, asked, unread, saw, bad>>

Next == \/ Claim \/ Recover \/ Carry \/ Read \/ Finish \/ Settle \/ Wait
        \/ Dial \/ Twilio \/ Accepted \/ Refused \/ NoAnswer \/ Die \/ Resume
        \/ Ring \/ Answer \/ HangUp \/ Status \/ Sweep \/ Late \/ Function \/ Done \/ Stop
Spec == Init /\ [][Next]_vars

\* No run starts, and none reads what came, while a call goes on. No callback loses a transcript.
RulesHold == bad = {}
\* An assignment does not end under the person on its line.
OpenDuringCall == OnCall => job = "live"
\* However a call ends, and however often that is reported, there is one event.
OneEvent == told <= 1
\* A granted dial is never repeated.
DialedOnce == asked <= 1
\* A function has one worker, of the call or of the run after it.
OneHolder == holders \in {{}, {"call"}, {"run"}}
\* The model does not finish with a call it has not read about, or a function left half done.
FinishKnows == job = "done" => unread = 0 /\ fn # "stopped"
\* No call goes unread for want of a run, but for one after the run given to read it.
CallsRead == job = "expired" => unread = 0 \/ runs > MaxRuns
\* That run is given once, or an assignment that calls each time would never end. The last day
\* is such a limit too, of one run.
ExtraOnce == runs <= MaxRuns + 1
=============================================================================
