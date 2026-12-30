----------------------------- MODULE AgentChats -----------------------------
\* One person's WhatsApp chat with two assignments (agents-rebuild-step-3 section 5):
\* who owns the address, when a run starts and which answer may still go out.
\* Each action is one transaction. A message is received in two: the owner is read
\* first, then checked again under the locks.
EXTENDS Naturals, FiniteSets

CONSTANTS MaxTime, MaxMessages, MaxSends, Quiet, Longest, Mutation

Jobs == {"a", "b"}
None == "none"

VARIABLES now, live, owner, viaSend, reading, expected, got, first, latest, run, seen,
          asked, messages, sends, stale, wrong, early
vars == <<now, live, owner, viaSend, reading, expected, got, first, latest, run, seen,
          asked, messages, sends, stale, wrong, early>>

\* owner: the assignment of the address row, live or not. viaSend: a send took the address and
\* nothing else has used it. got: messages delivered to an assignment. first, latest: when the
\* oldest and newest that no run has claimed came, or 0. seen: got when the answer was decided.
\* asked: the owner as it was when the answer was decided.
\* stale, wrong and early record what must never happen.

Owner == IF owner \in live THEN owner ELSE None

Init == /\ now = 1 /\ live = {"b"} /\ owner = None /\ viaSend = FALSE
        /\ reading = FALSE /\ expected = None
        /\ got = [j \in Jobs |-> 0] /\ first = [j \in Jobs |-> 0] /\ latest = [j \in Jobs |-> 0]
        /\ run = [j \in Jobs |-> IF j = "b" THEN "open" ELSE "none"]
        /\ seen = [j \in Jobs |-> 0] /\ asked = [j \in Jobs |-> None]
        /\ messages = 0 /\ sends = 0 /\ stale = FALSE /\ wrong = FALSE /\ early = FALSE

Tick == /\ now < MaxTime /\ now' = now + 1
        /\ UNCHANGED <<live, owner, viaSend, reading, expected, got, first, latest, run, seen,
                       asked, messages, sends, stale, wrong, early>>

\* The hook reads who owns the chat before it takes the locks.
Arrive == /\ ~reading /\ messages < MaxMessages /\ reading' = TRUE /\ expected' = Owner
          /\ messages' = messages + 1
          /\ UNCHANGED <<now, live, owner, viaSend, got, first, latest, run, seen, asked, sends,
                         stale, wrong, early>>

Give(j) == /\ got' = [got EXCEPT ![j] = @ + 1]
           /\ latest' = [latest EXCEPT ![j] = now]
           /\ first' = [first EXCEPT ![j] = IF @ = 0 THEN now ELSE @]

\* It moved: everything rolls back and the hook reads again.
Again == /\ reading /\ expected # Owner /\ Mutation # "noRecheck" /\ expected' = Owner
         /\ UNCHANGED <<now, live, owner, viaSend, reading, got, first, latest, run, seen, asked,
                        messages, sends, stale, wrong, early>>
Route == /\ reading /\ (expected = Owner \/ Mutation = "noRecheck") /\ reading' = FALSE
         /\ \/ /\ expected # None /\ Give(expected)
               /\ wrong' = (wrong \/ expected # Owner)
               /\ viaSend' = FALSE /\ UNCHANGED <<live, owner>>
            \* The trigger starts "a", once in this model, and gives it the address.
            \/ /\ expected = None /\ "a" \notin live /\ got["a"] = 0 /\ Give("a")
               /\ live' = live \cup {"a"} /\ owner' = "a" /\ viaSend' = FALSE
               /\ wrong' = (wrong \/ Owner # None)
            \* Nobody answers. The message is only kept.
            \/ /\ expected = None /\ ("a" \in live \/ got["a"] > 0)
               /\ UNCHANGED <<live, owner, viaSend, got, first, latest, wrong>>
         /\ UNCHANGED <<now, expected, run, seen, asked, messages, sends, stale, early>>

\* When the person has finished writing, or has written long enough.
Min(x, y) == IF x < y THEN x ELSE y
Due(j) == IF Mutation = "noLimit" THEN latest[j] + Quiet
          ELSE Min(latest[j] + Quiet, first[j] + Longest)
Claim(j) == /\ j \in live /\ run[j] = "none" /\ first[j] # 0
            /\ now >= Due(j) \/ Mutation = "claimEarly"
            /\ early' = (early \/ now < Min(latest[j] + Quiet, first[j] + Longest))
            /\ run' = [run EXCEPT ![j] = "open"]
            /\ first' = [first EXCEPT ![j] = 0] /\ latest' = [latest EXCEPT ![j] = 0]
            /\ UNCHANGED <<now, live, owner, viaSend, reading, expected, got, seen, asked,
                           messages, sends, stale, wrong>>
\* Between steps the run reads what is new, and then decides an answer.
Decide(j) == /\ j \in live /\ run[j] = "open" /\ run' = [run EXCEPT ![j] = "decided"]
             /\ seen' = [seen EXCEPT ![j] = got[j]] /\ asked' = [asked EXCEPT ![j] = Owner]
             /\ first' = [first EXCEPT ![j] = 0] /\ latest' = [latest EXCEPT ![j] = 0]
             /\ UNCHANGED <<now, live, owner, viaSend, reading, expected, got, messages, sends,
                            stale, wrong, early>>

\* The grant, under the chat's and the address's locks.
Mine(j) == (IF Mutation = "ownerAtDecision" THEN asked[j] ELSE Owner) \in {None, j}
Read(j) == got[j] = seen[j] \/ Mutation = "noUnreadCheck"
Grant(j) == /\ j \in live /\ run[j] = "decided" /\ sends < MaxSends /\ Mine(j) /\ Read(j)
            /\ run' = [run EXCEPT ![j] = "sent"] /\ sends' = sends + 1
            /\ stale' = (stale \/ got[j] # seen[j])
            /\ wrong' = (wrong \/ Owner \notin {None, j})
            /\ owner' = j /\ viaSend' = IF Owner = j THEN viaSend ELSE TRUE
            /\ UNCHANGED <<now, live, reading, expected, got, first, latest, seen, asked,
                           messages, early>>
Refuse(j) == /\ j \in live /\ run[j] = "decided" /\ ~(Mine(j) /\ Read(j))
             /\ run' = [run EXCEPT ![j] = "open"]
             /\ UNCHANGED <<now, live, owner, viaSend, reading, expected, got, first, latest, seen,
                            asked, messages, sends, stale, wrong, early>>
\* Twilio takes it, or the answer is lost: the address stays.
Accepted(j) == /\ run[j] = "sent" /\ run' = [run EXCEPT ![j] = "open"]
               /\ viaSend' = IF owner = j THEN FALSE ELSE viaSend
               /\ UNCHANGED <<now, live, owner, reading, expected, got, first, latest, seen, asked,
                              messages, sends, stale, wrong, early>>
\* Twilio refuses it: an address taken for it alone is free again.
Rejected(j) == /\ run[j] = "sent" /\ run' = [run EXCEPT ![j] = "open"]
               /\ LET free == owner = j /\ (viaSend \/ Mutation = "releaseAnyway")
                  IN /\ owner' = IF free THEN None ELSE owner
                     /\ viaSend' = IF free THEN FALSE ELSE viaSend
               /\ UNCHANGED <<now, live, reading, expected, got, first, latest, seen, asked,
                              messages, sends, stale, wrong, early>>
Wait(j) == /\ j \in live /\ run[j] = "open" /\ run' = [run EXCEPT ![j] = "none"]
           /\ UNCHANGED <<now, live, owner, viaSend, reading, expected, got, first, latest, seen,
                          asked, messages, sends, stale, wrong, early>>
\* A member stops it, at any time.
Stop(j) == /\ j \in live /\ live' = live \ {j}
           /\ run' = [run EXCEPT ![j] = IF @ = "sent" THEN @ ELSE "over"]
           /\ UNCHANGED <<now, owner, viaSend, reading, expected, got, first, latest, seen, asked,
                          messages, sends, stale, wrong, early>>

Next == Tick \/ Arrive \/ Again \/ Route
        \/ \E j \in Jobs : Claim(j) \/ Decide(j) \/ Grant(j) \/ Refuse(j) \/ Accepted(j)
                           \/ Rejected(j) \/ Wait(j) \/ Stop(j)
Spec == Init /\ [][Next]_vars

\* A message or a send never belongs to an assignment while another one owns the chat.
OneOwner == ~wrong
\* Whoever the person wrote to keeps the chat for as long as it lives.
WrittenToKeepsIt == \A j \in live : got[j] > 0 => owner = j
\* No answer goes out once the person has written something it does not take in.
NoStaleAnswer == ~stale
\* No run starts while they are writing.
NotEarly == ~early
\* However long they go on, the wait has an end.
WaitEnds == \A j \in Jobs : first[j] # 0 => Due(j) <= first[j] + Longest
=============================================================================
