----------------------------- MODULE CleanupWake -----------------------------
EXTENDS Naturals
CONSTANT Guard
VARIABLES provider, cleanup, readPending, delivered
v == <<provider, cleanup, readPending, delivered>>
Init ==
  /\ provider = "pending" /\ cleanup = "due"
  /\ readPending = FALSE /\ delivered = FALSE
Claim ==
  /\ cleanup = "due" /\ ~readPending /\ cleanup' = "claimed"
  /\ readPending' = (provider = "pending")
  /\ UNCHANGED <<provider,delivered>>
Complete ==
  /\ provider = "pending" /\ provider' = "complete"
  /\ UNCHANGED <<cleanup,readPending,delivered>>
Wake ==
  /\ provider = "complete" /\ ~delivered
  /\ cleanup \in {"parked","claimed","due"} /\ cleanup' = "due"
  /\ delivered' = TRUE /\ UNCHANGED <<provider,readPending>>
Park ==
  /\ readPending
  /\ cleanup' = IF cleanup = "claimed" \/ ~Guard THEN "parked" ELSE cleanup
  /\ readPending' = FALSE /\ UNCHANGED <<provider,delivered>>
Erase ==
  /\ cleanup = "claimed" /\ provider = "complete" /\ ~readPending
  /\ cleanup' = "erased" /\ provider' = "erased"
  /\ UNCHANGED <<readPending,delivered>>
Next == Claim \/ Complete \/ Wake \/ Park \/ Erase
Spec == Init /\ [][Next]_v
DeliveryPreserved == delivered => cleanup # "parked"
=============================================================================
