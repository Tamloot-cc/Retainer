----------------------------- MODULE AgentCalls -----------------------------
\* A routine's call with one step that sends, through crashes, late results and
\* a member's settling (agents-rebuild-step-2 section 6). Each action is one
\* transaction under the assignment's lock, except Perform: the provider's side.
EXTENDS Naturals

CONSTANTS Attempts, Mutation
Fences == 1..Attempts

VARIABLES lease, fence, call, step, box, req, sent, inbox, batch, dropped, seen, role
vars == <<lease, fence, call, step, box, req, sent, inbox, batch, dropped, seen, role>>

\* lease: the fence that holds the run, or 0. box[f]: the sandbox of attempt f.
\* req[f]: the request of attempt f that sends. inbox: a delivery that starts a
\* run. batch: the one the run holds, which it gives back when it is lost.
\* role: whose call it is, a routine's or the model's. seen: this run read that its call is unknown.
Init == /\ role \in {"routine", "model"} /\ lease = 0 /\ fence = 0 /\ inbox = TRUE /\ batch = FALSE /\ seen = FALSE /\ dropped = FALSE /\ sent = 0
        /\ call = [status |-> "none", by |-> 0, stopped |-> 0]
        /\ step = [status |-> "none", by |-> 0]
        /\ box = [f \in Fences |-> "off"] /\ req = [f \in Fences |-> "off"]

\* A submitted step has no known result, whoever sent it. It holds the call.
Unknown == step.status \in {"submitted", "unknown"}
Abandoned(x) == IF x.status = "submitted" THEN [x EXCEPT !.status = "unknown"] ELSE x
LiveCall(f) == lease = f /\ call.status = "submitted" /\ call.by = f

\* A run starts for a delivery, or an attempt takes over one whose lease ran out.
Claim == /\ lease = 0 /\ (inbox \/ batch) /\ fence < Attempts
         /\ batch' = TRUE /\ seen' = FALSE /\ inbox' = (inbox /\ batch)
         /\ fence' = fence + 1 /\ lease' = fence + 1
         /\ call' = Abandoned(call) /\ step' = Abandoned(step)
         /\ UNCHANGED <<box, req, sent, dropped, role>>
LoseLease == /\ lease # 0 /\ lease' = 0
             /\ UNCHANGED <<fence, call, step, box, req, sent, inbox, batch, dropped, seen, role>>

GrantCall == LET f == lease IN
    /\ f # 0
    /\ call.status = "none" \/ (call.status = "unknown" /\ ~Unknown)
    /\ call' = [call EXCEPT !.status = "submitted", !.by = f]
    /\ box' = [box EXCEPT ![f] = "run"]
    /\ UNCHANGED <<lease, fence, step, req, sent, inbox, batch, dropped, seen, role>>

Ask(f) == /\ box[f] = "run" /\ LiveCall(f) /\ box' = [box EXCEPT ![f] = "asked"]
          /\ step' = IF step.status = "none" THEN [step EXCEPT !.status = "reserved"] ELSE step
          /\ UNCHANGED <<lease, fence, call, req, sent, inbox, batch, dropped, seen, role>>
\* The request that carries the step out holds the lease, not the call. A run may
\* also send a lost one again before it carries the call on, where the provider knows it by its ID.
GrantStep(f) == /\ lease = f /\ req[f] = "off"
                /\ step.status = "reserved" \/ (step.status = "unknown" /\ Mutation = "sendAgain")
                /\ step' = [status |-> "submitted", by |-> f] /\ req' = [req EXCEPT ![f] = "granted"]
                /\ UNCHANGED <<lease, fence, call, box, sent, inbox, batch, dropped, seen, role>>
Perform(f) == /\ req[f] = "granted" /\ req' = [req EXCEPT ![f] = "sent"] /\ sent' = sent + 1
              /\ UNCHANGED <<lease, fence, call, step, box, inbox, batch, dropped, seen, role>>
Die(f) == /\ req[f] \in {"granted", "sent"} /\ req' = [req EXCEPT ![f] = "dead"]
          /\ UNCHANGED <<lease, fence, call, step, box, sent, inbox, batch, dropped, seen, role>>
\* The provider does not answer in time. What it did may still come to light.
TimeOut(f) == /\ req[f] \in {"granted", "sent"} /\ step.by = f /\ step.status = "submitted"
              /\ step' = [step EXCEPT !.status = "unknown"]
              /\ UNCHANGED <<lease, fence, call, box, req, sent, inbox, batch, dropped, seen, role>>
\* The result, however late, by the nonce of its dispatch. The assignment is told when
\* somebody may have moved on already: the step was unknown, or its call stopped on it.
Record(f) == /\ req[f] = "sent" /\ req' = [req EXCEPT ![f] = "dead"]
             /\ LET mine == step.by = f /\ Unknown IN
                /\ step' = IF mine THEN [step EXCEPT !.status = "done"] ELSE step
                /\ inbox' = (inbox \/ (mine /\ ~dropped
                      /\ (step.status = "unknown"
                          \/ (call.status = "unknown" /\ role = "routine" /\ Mutation # "tellUnknownOnly"))))
             /\ UNCHANGED <<lease, fence, call, box, sent, batch, dropped, seen, role>>

\* The code reads the step. On an unknown one this attempt is over, whatever it does next.
Read(f) == /\ box[f] = "asked" /\ LiveCall(f)
           /\ \/ step.status \in {"done", "failed"} /\ box' = [box EXCEPT ![f] = "got"] /\ call' = call
              \/ step.status = "unknown" /\ box' = [box EXCEPT ![f] = "told"]
                 /\ call' = [call EXCEPT !.stopped = f]
           /\ UNCHANGED <<lease, fence, step, req, sent, inbox, batch, dropped, seen, role>>
\* The code returns or throws. The sandbox first waits for the steps it asked for, awaited or not.
Finish(f, ok) ==
    /\ box[f] \in {"got", "told"} \/ (box[f] = "asked" /\ Mutation = "noDrain")
    /\ LiveCall(f) /\ box' = [box EXCEPT ![f] = "off"]
    /\ LET stop == (call.stopped = f \/ Unknown) /\ Mutation # "ignoreStop" IN
       /\ call' = [call EXCEPT !.status = IF stop THEN "unknown" ELSE IF ok THEN "done" ELSE "failed"]
       /\ step' = IF ~stop /\ ~ok /\ step.status = "reserved"
                  THEN [step EXCEPT !.status = "failed"] ELSE step
    /\ seen' = (seen \/ call'.status = "unknown")
    /\ UNCHANGED <<lease, fence, req, sent, inbox, batch, dropped, role>>

Look == /\ lease # 0 /\ call.status = "unknown" /\ Unknown /\ seen' = TRUE
        /\ UNCHANGED <<lease, fence, call, step, box, req, sent, inbox, batch, dropped, role>>
\* The model settles the step in its own run. It gets no delivery for what it did itself,
\* unless a routine waits for it.
ModelSettles == /\ lease # 0 /\ call.status = "unknown" /\ step.status = "unknown"
                /\ \A f \in Fences : req[f] # "granted"
                /\ step' = [step EXCEPT !.status = IF sent > 0 THEN "done" ELSE "failed"]
                /\ inbox' = (inbox \/ role = "routine")
                /\ UNCHANGED <<lease, fence, call, box, req, sent, batch, dropped, seen, role>>
\* The run ends: with the call, or waiting for its unknown step.
Settle == /\ lease # 0 /\ call.status \in {"done", "failed", "unknown"}
          /\ call.status = "unknown" => seen
          \* The model's call goes on first if it can, unless a delivery already brings a run.
          /\ call.status = "unknown" /\ ~Unknown /\ role = "model"
                => inbox \/ Mutation = "endAnyway"
          /\ lease' = 0 /\ batch' = FALSE /\ step' = Abandoned(step)
          /\ UNCHANGED <<fence, call, box, req, sent, inbox, dropped, seen, role>>

\* A member says what happened, once nothing can still happen.
Member == /\ lease = 0 /\ step.status = "unknown" /\ \A f \in Fences : req[f] # "granted"
          /\ step' = [step EXCEPT !.status = IF sent > 0 THEN "done" ELSE "failed"]
          /\ inbox' = (inbox \/ ~dropped)
          /\ UNCHANGED <<lease, fence, call, box, req, sent, batch, dropped, seen, role>>
Drop == /\ lease = 0 /\ call.status = "unknown" /\ dropped' = TRUE /\ inbox' = TRUE
        /\ call' = [call EXCEPT !.status = "failed"]
        /\ step' = IF step.status = "reserved" THEN [step EXCEPT !.status = "failed"] ELSE step
        /\ UNCHANGED <<lease, fence, box, req, sent, batch, seen, role>>

\* Between claim and loss a heartbeat can only retain the current fence.
\* Time is abstract: a slow provider can stutter; a dead worker stops renewing.
Renew(f) == /\ f # 0 /\ f = lease /\ f = fence /\ UNCHANGED vars
Next == (\E f \in 1..Attempts : Renew(f)) \/ Claim \/ LoseLease \/ GrantCall \/ Look \/ ModelSettles \/ Settle \/ Member \/ Drop
        \/ \E f \in Fences : Ask(f) \/ GrantStep(f) \/ Perform(f) \/ Die(f) \/ TimeOut(f) \/ Record(f)
                             \/ Read(f) \/ Finish(f, TRUE) \/ Finish(f, FALSE)
Spec == Init /\ [][Next]_vars

SentOnce == sent <= 1
\* A call that ended by itself rests on a result that no longer changes.
EndedOnResult == call.status \in {"done", "failed"} /\ ~dropped => ~Unknown
NothingAfterTheEnd ==
    [][call.status \in {"done", "failed"} /\ ~dropped => step'.status # "submitted"]_vars
EndIsFinal == [][call.status \in {"done", "failed"} => call'.status = call.status]_vars
\* A call whose step has a result by now is carried on: something starts a run for it.
CarriedOn == lease = 0 /\ call.status = "unknown" /\ ~Unknown => inbox \/ batch
=============================================================================
