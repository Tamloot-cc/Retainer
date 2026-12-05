---------------------------- MODULE RecallIntake ----------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Mutant
Workers == {1,2}
Terminal == {"done", "discarded"}
VARIABLES status, provider, fence, lease, workers, signal, due, attached,
          objects, erasures, tombstones, cleanup, eventCount, staleCommit
v == <<status, provider, fence, lease, workers, signal, due, attached,
       objects, erasures, tombstones, cleanup, eventCount, staleCommit>>
Idle == [phase |-> "idle", fence |-> 0, signal |-> 0, result |-> "pending"]
Init ==
  /\ status = "open" /\ provider = "pending" /\ fence = 0 /\ lease = 0
  /\ workers = [w \in Workers |-> Idle]
  /\ signal = 0 /\ due = TRUE /\ attached = 0
  /\ objects = {} /\ erasures = {} /\ tombstones = {} /\ cleanup = FALSE
  /\ eventCount = 0 /\ staleCommit = FALSE
Provider(s) ==
  /\ provider = "pending" /\ s \in {"ready","failed"} /\ provider' = s
  /\ UNCHANGED <<status,fence,lease,workers,signal,due,attached,objects,
                 erasures,tombstones,cleanup,eventCount,staleCommit>>
Wake ==
  /\ status = "open" /\ signal < 2 /\ signal' = signal + 1 /\ due' = TRUE
  /\ UNCHANGED <<status,provider,fence,lease,workers,attached,objects,
                 erasures,tombstones,cleanup,eventCount,staleCommit>>
Claim(w) ==
  /\ status \in {"open","sealed"} /\ due /\ lease = 0 /\ fence < 3
  /\ workers[w].phase = "idle" /\ fence' = fence + 1 /\ lease' = w
  /\ workers' = [workers EXCEPT ![w] = [phase |-> status, fence |-> fence',
                                       signal |-> signal, result |-> "pending"]]
  /\ UNCHANGED <<status,provider,signal,due,attached,objects,erasures,
                 tombstones,cleanup,eventCount,staleCommit>>
Expire ==
  /\ lease # 0 /\ lease' = 0
  /\ UNCHANGED <<status,provider,fence,workers,signal,due,attached,objects,
                 erasures,tombstones,cleanup,eventCount,staleCommit>>
Own(w) == workers[w].fence = fence
Observe(w) ==
  /\ workers[w].phase = "open"
  /\ workers' = [workers EXCEPT ![w].phase = "observed", ![w].result = provider]
  /\ UNCHANGED <<status,provider,fence,lease,signal,due,attached,objects,
                 erasures,tombstones,cleanup,eventCount,staleCommit>>
Recheck(w) ==
  /\ workers[w].phase = "observed" /\ Own(w) /\ status = "open"
  /\ LET result == workers[w].result IN
       /\ status' = CASE result = "ready" -> "sealed"
                       [] result = "failed" -> "failed"
                       [] OTHER -> "open"
       /\ cleanup' = (cleanup \/ result = "failed")
       /\ due' = (result = "ready" \/ (Mutant # "wake" /\ signal > workers[w].signal))
  /\ workers' = [workers EXCEPT ![w] = Idle] /\ lease' = 0
  /\ staleCommit' = (staleCommit \/ (status' = "open" /\ signal > workers[w].signal /\ ~due'))
  /\ UNCHANGED <<provider,fence,signal,attached,objects,erasures,tombstones,eventCount>>
Poll ==
  /\ status = "open" /\ ~due /\ due' = TRUE
  /\ UNCHANGED <<status,provider,fence,lease,workers,signal,attached,objects,
                 erasures,tombstones,cleanup,eventCount,staleCommit>>
Reserve(w) ==
  /\ status = "sealed" /\ workers[w].phase = "sealed" /\ Own(w)
  /\ workers' = [workers EXCEPT ![w].phase = "copying"]
  /\ erasures' = IF attached = 0 THEN erasures ELSE erasures \cup {attached}
  /\ attached' = workers[w].fence
  /\ UNCHANGED <<status,provider,fence,lease,signal,due,objects,tombstones,
                 cleanup,eventCount,staleCommit>>
Upload(w) ==
  /\ workers[w].phase = "copying"
  /\ workers' = [workers EXCEPT ![w].phase = "copied"]
  /\ LET key == workers[w].fence IN
       objects' = IF key \in tombstones /\ Mutant # "tombstone" THEN objects
                  ELSE objects \cup {key}
  /\ UNCHANGED <<status,provider,fence,lease,signal,due,attached,erasures,
                 tombstones,cleanup,eventCount,staleCommit>>
Commit(w) ==
  /\ workers[w].phase = "copied"
  /\ LET key == workers[w].fence
         valid == (status = "sealed" /\ Own(w) /\ attached = key)
         accepts == (valid \/ (Mutant = "fence" /\ status = "sealed")
                          \/ (Mutant = "discard" /\ Own(w) /\ status = "discarded"))
     IN /\ status' = IF accepts THEN "joined" ELSE status
        /\ attached' = IF accepts THEN key ELSE attached
        /\ staleCommit' = (staleCommit \/ (accepts /\ ~valid))
        /\ erasures' = IF accepts THEN erasures ELSE erasures \cup {key}
        /\ cleanup' = (cleanup \/ accepts)
        /\ lease' = IF accepts THEN 0 ELSE lease
  /\ workers' = [workers EXCEPT ![w] = Idle]
  /\ UNCHANGED <<provider,fence,signal,due,objects,tombstones,eventCount>>
CopyFailed(w, exhaust) ==
  /\ status = "sealed" /\ workers[w].phase \in {"copying","copied"} /\ Own(w)
  /\ attached = workers[w].fence
  /\ attached' = 0 /\ erasures' = erasures \cup {attached}
  /\ status' = IF exhaust THEN "failed" ELSE "sealed"
  /\ lease' = 0 /\ workers' = [workers EXCEPT ![w] = Idle]
  /\ UNCHANGED <<provider,fence,signal,due,objects,tombstones,
                 cleanup,eventCount,staleCommit>>
RetryCopy ==
  /\ status = "failed" /\ ~cleanup /\ provider = "ready"
  /\ status' = "sealed" /\ due' = TRUE
  /\ UNCHANGED <<provider,fence,lease,workers,signal,attached,objects,
                 erasures,tombstones,cleanup,eventCount,staleCommit>>
Discard ==
  /\ status \in {"open","sealed","joined","failed"} /\ status' = "discarded"
  /\ erasures' = IF attached = 0 THEN erasures ELSE erasures \cup {attached}
  /\ attached' = 0 /\ cleanup' = TRUE /\ lease' = 0
  /\ UNCHANGED <<provider,fence,workers,signal,due,objects,tombstones,eventCount,staleCommit>>
Erase(k) ==
  /\ k \in erasures /\ erasures' = erasures \ {k} /\ objects' = objects \ {k}
  /\ tombstones' = tombstones \cup {k}
  /\ UNCHANGED <<status,provider,fence,lease,workers,signal,due,attached,
                 cleanup,eventCount,staleCommit>>
CleanProvider ==
  /\ cleanup /\ provider # "pending" /\ provider' = "deleted" /\ cleanup' = FALSE
  /\ UNCHANGED <<status,fence,lease,workers,signal,due,attached,objects,
                 erasures,tombstones,eventCount,staleCommit>>
Log ==
  /\ status = "joined" /\ status' = "done" /\ eventCount' = eventCount + 1
  /\ UNCHANGED <<provider,fence,lease,workers,signal,due,attached,objects,
                 erasures,tombstones,cleanup,staleCommit>>
Next == Wake \/ Poll \/ Expire \/ Discard \/ CleanProvider \/ Log \/ RetryCopy
     \/ (\E p \in {"ready","failed"}: Provider(p))
     \/ (\E k \in 1..3: Erase(k))
     \/ (\E w \in Workers: Claim(w) \/ Observe(w) \/ Recheck(w)
                             \/ Reserve(w) \/ Upload(w) \/ Commit(w)
                             \/ CopyFailed(w,TRUE) \/ CopyFailed(w,FALSE))
Spec == Init /\ [][Next]_v
NoStaleCommit == ~staleCommit
AudioAttached == status \in {"joined","done"} => (attached \in objects)
NoResurrection == objects \cap tombstones = {}
ProviderDeletionOwed == status \in {"joined","done","discarded"} => (cleanup \/ provider = "deleted")
EventOnce == eventCount \in 0..1 /\ (eventCount = 1 <=> status = "done")
DiscardSafe == status = "discarded" => (attached = 0 /\ eventCount = 0)
=============================================================================
