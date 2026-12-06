----------------------------- MODULE CalendarCopies -----------------------------
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Ordered, LinkLock
Members == {1, 2}
Tokens == 1..3
Contributors == {"live", "frozen"}
Hidden == {"busy", "private", "cancelledPrivate"}
Commands == {"live", "busy", "private", "withdrawn", "cancelled", "cancelledPrivate", "unmatched", "frozen"}
EmptyWork == [member |-> 0, action |-> "", token |-> 0, phase |-> "idle", matched |-> FALSE]

VARIABLES copies, clocks, highest, history, link, claimed, work, person
vars == <<copies, clocks, highest, history, link, claimed, work, person>>

Init ==
  /\ copies = [m \in Members |-> "absent"]
  /\ clocks = [m \in Members |-> 0]
  /\ highest = clocks
  /\ history = {}
  /\ link = "none"
  /\ claimed = FALSE
  /\ work = EmptyWork
  /\ person = "idle"

Begin(m, action, token) ==
  /\ work = EmptyWork
  /\ IF Ordered THEN token > clocks[m] ELSE TRUE
  /\ IF copies[m] \in {"cancelled", "cancelledPrivate"}
       THEN action \in {"live", "cancelledPrivate"}
       ELSE action # "cancelledPrivate"
  /\ action \in {"live", "busy", "private", "withdrawn"} \/
       (action = "cancelled" /\ m = 1 /\ copies[m] \in Contributors) \/
       (action = "cancelledPrivate" /\ copies[m] \in {"cancelled", "cancelledPrivate"}) \/
       (action \in {"frozen", "unmatched"} /\ copies[m] = "live")
  /\ work' = [member |-> m, action |-> action, token |-> token, phase |-> "read", matched |-> FALSE]
  /\ UNCHANGED <<copies, clocks, highest, history, link, claimed, person>>

CopyRead ==
  /\ work.phase = "read"
  /\ IF LinkLock THEN person = "idle" ELSE TRUE
  /\ work' = [work EXCEPT !.phase = "write", !.matched = claimed]
  /\ UNCHANGED <<copies, clocks, highest, history, link, claimed, person>>

Commit ==
  /\ work.phase = "write"
  /\ LET m == work.member IN
     /\ copies' = [copies EXCEPT ![m] = work.action]
     /\ clocks' = [clocks EXCEPT ![m] = work.token]
     /\ highest' = [highest EXCEPT ![m] = IF @ < work.token THEN work.token ELSE @]
     /\ LET eligible == { i \in Members : copies'[i] \in Contributors } IN
        /\ history' = IF work.action \in Hidden THEN eligible ELSE history \cup eligible
        /\ link' = IF eligible # {} THEN IF work.matched THEN "matched" ELSE "unmatched"
                    ELSE IF history' = {} THEN "none" ELSE link
  /\ work' = EmptyWork
  /\ UNCHANGED <<claimed, person>>

ClaimRead ==
  /\ ~claimed
  /\ person = "idle"
  /\ IF LinkLock THEN work.phase # "write" ELSE TRUE
  /\ person' = IF link = "unmatched" THEN "found" ELSE "missing"
  /\ UNCHANGED <<copies, clocks, highest, history, link, claimed, work>>

ClaimCommit ==
  /\ person # "idle"
  /\ claimed' = TRUE
  /\ link' = IF person = "found" /\ link = "unmatched" THEN "matched" ELSE link
  /\ person' = "idle"
  /\ UNCHANGED <<copies, clocks, highest, history, work>>

Next ==
  \/ \E m \in Members, action \in Commands, token \in Tokens : Begin(m, action, token)
  \/ CopyRead \/ Commit \/ ClaimRead \/ ClaimCommit

Spec == Init /\ [][Next]_vars

OrderSound == clocks = highest
NoLostLink == claimed => link # "unmatched"
Redacted == \A m \in Members : copies[m] \in Hidden => m \notin history
ParticipantShape == (link = "none") <=> (history = {})
===============================================================================
