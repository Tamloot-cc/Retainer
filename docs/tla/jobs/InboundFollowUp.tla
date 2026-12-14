--------------------------- MODULE InboundFollowUp ---------------------------
EXTENDS Integers

CONSTANTS Calls, MaxGeneration

VARIABLES generation, enabled, paused, attached, calls, captured, delivered, live, starts
vars == <<generation, enabled, paused, attached, calls, captured, delivered, live, starts>>

Init ==
  /\ generation = 0
  /\ enabled = FALSE
  /\ paused = FALSE
  /\ attached = TRUE
  /\ calls = [c \in Calls |-> [created |-> -1, status |-> "absent", settled |-> FALSE,
                              customer |-> TRUE]]
  /\ captured = [c \in Calls |-> -1]
  /\ delivered = [c \in Calls |-> 0]
  /\ live = FALSE
  /\ starts = 0

Enable ==
  /\ attached /\ ~enabled /\ generation < MaxGeneration
  /\ generation' = generation + 1 /\ enabled' = TRUE
  /\ UNCHANGED <<paused, attached, calls, captured, delivered, live, starts>>

Disable ==
  /\ enabled
  /\ enabled' = FALSE
  /\ UNCHANGED <<generation, paused, attached, calls, captured, delivered, live, starts>>

Detach ==
  /\ attached
  /\ attached' = FALSE /\ enabled' = FALSE
  /\ UNCHANGED <<generation, paused, calls, captured, delivered, live, starts>>

SetPaused ==
  /\ paused' = ~paused
  /\ UNCHANGED <<generation, enabled, attached, calls, captured, delivered, live, starts>>

Receive(c) ==
  /\ calls[c].status = "absent"
  /\ calls' = [calls EXCEPT ![c].created = generation, ![c].status = "open"]
  /\ UNCHANGED <<generation, enabled, paused, attached, captured, delivered, live, starts>>

LogCall(c, settled) ==
  /\ calls[c].status = "open"
  /\ calls' = [calls EXCEPT ![c].status = "logged", ![c].settled = settled]
  /\ UNCHANGED <<generation, enabled, paused, attached, captured, delivered, live, starts>>

LoseCustomer(c) ==
  /\ calls[c].status = "logged" /\ calls[c].customer
  /\ calls' = [calls EXCEPT ![c].customer = FALSE]
  /\ UNCHANGED <<generation, enabled, paused, attached, captured, delivered, live, starts>>

Capture(c) ==
  /\ enabled /\ captured[c] = -1
  /\ calls[c].status = "logged" /\ ~calls[c].settled /\ calls[c].customer
  /\ calls[c].created = generation
  /\ captured' = [captured EXCEPT ![c] = generation]
  /\ UNCHANGED <<generation, enabled, paused, attached, calls, delivered, live, starts>>

Dispatch(c) ==
  /\ enabled /\ attached /\ ~paused
  /\ captured[c] = generation /\ delivered[c] = 0 /\ calls[c].customer
  /\ delivered' = [delivered EXCEPT ![c] = @ + 1]
  /\ live' = TRUE
  /\ starts' = IF live THEN starts ELSE starts + 1
  /\ UNCHANGED <<generation, enabled, paused, attached, calls, captured>>

Next ==
  \/ Enable \/ Disable \/ Detach \/ SetPaused
  \/ \E c \in Calls :
    Receive(c) \/ (\E settled \in BOOLEAN : LogCall(c, settled))
      \/ LoseCustomer(c) \/ Capture(c) \/ Dispatch(c)

Spec == Init /\ [][Next]_vars

ReceiptIsUnique == \A c \in Calls : delivered[c] \leq 1
StaysWithOriginatingJob == \A c \in Calls : calls[c].settled => delivered[c] = 0
CaptureRespectsBoundary == \A c \in Calls : captured[c] # -1 => captured[c] = calls[c].created
OneLiveJob == starts \leq 1
DispatchChecksCurrentEvidence == [][(\A c \in Calls :
  delivered'[c] > delivered[c] => enabled /\ attached /\ ~paused /\
    captured[c] = generation /\ calls[c].customer)]_vars

=============================================================================
