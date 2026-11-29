----------------------------- MODULE RoutineSchedule -----------------------------
(***************************************************************************)
(* A schedule routine's ticks. Time is discrete; the cron fires every unit *)
(* (nextInZone(after) = after + 1).                                        *)
(*                                                                         *)
(*  - fireSchedule (routines/matcher.ts:328-347): routine row FOR NO KEY    *)
(*    UPDATE SKIP LOCKED where active and next_fire_at <= now; next set to *)
(*    the occurrence after max(now, due); fireTick inserts the firing       *)
(*    (routine_firings PK, on conflict do nothing) and queues a run.        *)
(*    It holds the row for the whole transaction: one action.               *)
(*  - setTimeZone (routines/service.ts:889-903): a plain SELECT of active   *)
(*    schedule routines, then per routine an UPDATE of next_fire_at to the  *)
(*    occurrence after now, guarded by id only.                             *)
(*  - pause / resume (service.ts:649-695): resume sets next from now; the   *)
(*    spec says due times that passed while paused are not handled later.   *)
(*  - Missed ticks while the tick loop was late coalesce into one firing    *)
(*    (max(now, due)): by design, so not counted as lost.                   *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS T, Guarded   \* Guarded: setTimeZone keeps a due, unfired next_fire_at

NoOne == "none"

VARIABLES now, nextFire, rt, rowLock, fired, runs, tz, lost

vars == <<now, nextFire, rt, rowLock, fired, runs, tz, lost>>

Init == /\ now = 0 /\ nextFire = 1 /\ rt = "active" /\ rowLock = NoOne
        /\ fired = {} /\ runs = [d \in 0..T+1 |-> 0] /\ tz = "idle" /\ lost = FALSE

Max(a, b) == IF a > b THEN a ELSE b

Tick == /\ now < T /\ now' = now + 1
        /\ UNCHANGED <<nextFire, rt, rowLock, fired, runs, tz, lost>>

Fire ==
  /\ rowLock = NoOne /\ rt = "active" /\ nextFire <= now
  /\ nextFire' = Max(now, nextFire) + 1
  /\ IF nextFire \in fired
     THEN UNCHANGED <<fired, runs>>
     ELSE /\ fired' = fired \cup {nextFire}
          /\ runs' = [runs EXCEPT ![nextFire] = @ + 1]
  /\ UNCHANGED <<now, rt, rowLock, tz, lost>>

Pause == /\ rowLock = NoOne /\ rt = "active" /\ rt' = "paused"
         /\ UNCHANGED <<now, nextFire, rowLock, fired, runs, tz, lost>>
Resume == /\ rowLock = NoOne /\ rt = "paused" /\ rt' = "active" /\ nextFire' = now + 1
          /\ UNCHANGED <<now, rowLock, fired, runs, tz, lost>>

(* setTimeZone: :894-896 select (no lock), then :899 update ... where id. *)
Tz1 == /\ tz = "idle" /\ rt = "active" /\ tz' = "selected"
       /\ UNCHANGED <<now, nextFire, rt, rowLock, fired, runs, lost>>
Tz2 == /\ tz = "selected" /\ rowLock = NoOne
       /\ rowLock' = "tz"
       /\ IF Guarded /\ nextFire <= now THEN UNCHANGED <<nextFire, lost>>
          ELSE /\ nextFire' = now + 1
               \* a due tick, never fired, overwritten while the routine is active
               /\ lost' = (lost \/ (rt = "active" /\ nextFire <= now /\ nextFire \notin fired))
       /\ tz' = "updated"
       /\ UNCHANGED <<now, rt, fired, runs>>
Tz3 == /\ tz = "updated" /\ rowLock' = NoOne /\ tz' = "idle"
       /\ UNCHANGED <<now, nextFire, rt, fired, runs, lost>>

Next == Tick \/ Fire \/ Pause \/ Resume \/ Tz1 \/ Tz2 \/ Tz3
Spec == Init /\ [][Next]_vars

NoDoubleFire == \A d \in 0..T+1 : runs[d] <= 1
NoLostTick == ~lost
=============================================================================
