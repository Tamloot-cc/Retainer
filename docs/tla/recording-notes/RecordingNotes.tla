--------------------------- MODULE RecordingNotes ---------------------------
EXTENDS Naturals, TLC
CONSTANT Workers, MaxAttempts, CheckFence, ReuseAnswer
VARIABLES state, fence, owner, started, reserved, attempts, saved, writes, live,
          enabled, localFence, callCount, writeSafe, localCalls, savedAt
vars == <<state, fence, owner, started, reserved, attempts, saved, writes, live,
          enabled, localFence, callCount, writeSafe, localCalls, savedAt>>
None == "none"
Init ==
  /\ state = "off" /\ fence = 0 /\ owner = None /\ started = FALSE
  /\ reserved = FALSE /\ attempts = 0 /\ saved = FALSE /\ writes = 0
  /\ live = TRUE /\ enabled = TRUE
  /\ localFence = [w \in Workers |-> 0] /\ callCount = 0 /\ writeSafe = TRUE
  /\ localCalls = [w \in Workers |-> 0] /\ savedAt = 0
Enqueue ==
  /\ state = "off" /\ live /\ enabled /\ attempts = 0
  /\ state' = "pending"
  /\ UNCHANGED <<fence, owner, started, reserved, attempts, saved, writes, live,
                 enabled, localFence, callCount, writeSafe, localCalls, savedAt>>
Claim(w) ==
  /\ state = "pending" /\ owner = None /\ fence < 4
  /\ owner' = w /\ fence' = fence + 1 /\ started' = FALSE /\ reserved' = FALSE
  /\ localFence' = [localFence EXCEPT ![w] = fence + 1]
  /\ localCalls' = [localCalls EXCEPT ![w] = 0]
  /\ UNCHANGED <<state, attempts, saved, writes, live, enabled, callCount, writeSafe, savedAt>>
Held(w) == state = "pending" /\ owner = w /\ localFence[w] = fence
Invoke(w) ==
  /\ Held(w) /\ ~started
  /\ started' = TRUE
  /\ UNCHANGED <<state, fence, owner, reserved, attempts, saved, writes, live,
                 enabled, localFence, callCount, writeSafe, localCalls, savedAt>>
Reserve(w) ==
  /\ Held(w) /\ started /\ (~ReuseAnswer \/ ~saved) /\ ~reserved /\ attempts < MaxAttempts /\ live /\ enabled
  /\ reserved' = TRUE /\ attempts' = attempts + 1 /\ callCount' = callCount + 1
  /\ localCalls' = [localCalls EXCEPT ![w] = attempts + 1]
  /\ UNCHANGED <<state, fence, owner, started, saved, writes, live, enabled, localFence, writeSafe, savedAt>>
Save(w) ==
  /\ state = "pending" /\ localCalls[w] > 0 /\ ~saved
  /\ (~CheckFence \/ Held(w))
  /\ saved' = TRUE /\ savedAt' = localCalls[w]
  /\ UNCHANGED <<state, fence, owner, started, reserved, attempts, writes, live,
                 enabled, localFence, callCount, writeSafe, localCalls>>
Publish(w) ==
  /\ Held(w) /\ started /\ saved /\ live /\ enabled
  /\ state' = "ready" /\ saved' = FALSE /\ writes' = writes + 1 /\ owner' = None
  /\ writeSafe' = (live /\ enabled)
  /\ UNCHANGED <<fence, started, reserved, attempts, live, enabled, localFence, callCount, localCalls, savedAt>>
Release ==
  /\ state = "pending" /\ owner # None
  /\ owner' = None
  /\ UNCHANGED <<state, fence, started, reserved, attempts, saved, writes, live,
                 enabled, localFence, callCount, writeSafe, localCalls, savedAt>>
Fail(w) ==
  /\ Held(w) /\ started /\ ~saved /\ attempts = MaxAttempts
  /\ state' = "failed" /\ owner' = None
  /\ UNCHANGED <<fence, started, reserved, attempts, saved, writes, live, enabled,
                 localFence, callCount, writeSafe, localCalls, savedAt>>
Cancel ==
  /\ live /\ enabled
  /\ \/ /\ live' = FALSE /\ enabled' = enabled
     \/ /\ enabled' = FALSE /\ live' = live
  /\ state' = IF state = "pending" THEN "off" ELSE state
  /\ saved' = FALSE /\ owner' = None
  /\ UNCHANGED <<fence, started, reserved, attempts, writes, localFence, callCount, writeSafe, localCalls, savedAt>>
Next ==
  \/ Enqueue \/ Release \/ Cancel
  \/ \E w \in Workers : Claim(w) \/ Invoke(w) \/ Reserve(w) \/ Save(w) \/ Publish(w) \/ Fail(w)
Spec == Init /\ [][Next]_vars
WrittenOnce == writes <= 1 /\ (state = "ready" <=> writes = 1)
SafeWrite == writeSafe
QueuedAnswer == saved => (state = "pending" /\ savedAt = attempts)
AttemptsBounded == callCount = attempts /\ attempts <= MaxAttempts
=============================================================================
