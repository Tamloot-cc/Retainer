---------------------------- MODULE RecallContent ----------------------------
EXTENDS FiniteSets
CONSTANT Mutant
VARIABLES phase, content, event
v == <<phase, content, event>>
Content == {"initial", "edited"}
Init == /\ phase = "sealed" /\ content = "initial" /\ event = "none"
Patch ==
  /\ phase \in {"sealed", "joined"}
  /\ content' = "edited"
  /\ UNCHANGED <<phase, event>>
CopyCommit ==
  /\ phase = "sealed"
  /\ phase' = "joined"
  /\ UNCHANGED <<content, event>>
Log ==
  /\ phase = "joined"
  /\ phase' = "done" /\ event' = content
  /\ UNCHANGED content
Discard ==
  /\ phase \in {"sealed", "joined"}
  /\ phase' = "discarded"
  /\ content' = IF Mutant THEN content ELSE "none"
  /\ UNCHANGED event
Next == Patch \/ CopyCommit \/ Log \/ Discard
Spec == Init /\ [][Next]_v
DiscardRedacts == phase = "discarded" => content = "none" /\ event = "none"
LogKeepsDetails == phase = "done" => event = content /\ content \in Content
=============================================================================
