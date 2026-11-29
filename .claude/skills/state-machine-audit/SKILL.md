---
name: state-machine-audit
description: Find the implicit state machines in Retainer (status/state columns, flags, nullable timestamps, leases, generations, retries), make them explicit, check that every state and event is specified, model the concurrent ones in TLA+, and run TLC to find interleavings that break an invariant. Use when asked to audit a lifecycle for races or missing cases, to "find bugs with TLA+", before changing a status column or its transitions, or after a concurrency bug report.
---

# State machine audit (TLA+)

Most Retainer bugs that survive review are not in a single function: they are
in the gaps between two writers that move the same row through its lifecycle,
or in a state nobody decided what to do with. Every `status`/`state` column,
every lease (`lease_until`, `lease_owner`), every fencing counter
(`generation`, `fence`) is a state machine that nobody drew. This skill draws
it, checks that every case is specified, then lets TLC try every interleaving.

The method is Tobi Lütke's (David Senra's podcast, 22 Nov 2026, 43:06–45:19):
"find all implicit state machines in this code base… make them explicit",
then "make a TLA model for it to make sure that all the cases are specified",
because "every single possible state the system can get into" should be
"thought through and… tested and… specified". He follows it with a security
scan (Vercel's DeepSec) and, eventually, a rewrite checked against the model,
tests and production traffic. Those two are separate jobs; see step 8.

## 1. Find the machines

- `grep -n "status\|state" packages/server/src/db/schema.ts`: each `check(...
  in (...))` lists a machine's states.
- Implicit ones have no status column. Look for:
  - booleans and nullable timestamps that together act as a state
    (`deleted_at`, `merged_into_id`, `finished_at is null`);
  - leases, attempt counters, `generation`/`fence`;
  - a row that exists or not;
  - pairs of rows that must agree (a run and its result, a file and its
    deletion job, a job and its agent task);
  - in-memory flags in workers.
- Rank by risk: more than one writer (API, worker, sweeper, `forget`),
  retries, leases and timeouts, cross-row invariants, external side effects.

## 2. Make it explicit

Write the machine down in `docs/tla/<machine>/README.md` before modelling
anything:

- **States.** For an implicit machine, list every combination of its flags
  and columns, then mark which ones are valid. Three booleans make 8
  combinations; if only 5 are valid, the code must make the other 3
  unreachable. Each invalid one the code can reach is a finding.
- **Transitions, from the code, not the docs.** Find every write to the
  state (`grep -rn "status: '" packages/server/src`, `set({ status`, raw SQL
  `update ... set status`). Record each one as:

  | from (the WHERE guard) | to | actor (API, worker, sweeper, cron, forget) | other columns written | locks held first | in the same transaction as |

  The WHERE clause is the guard. A write without a guard on the current
  state is a transition from *every* state: check it first. Note whether the
  read that decided the transition was in the same statement, the same
  transaction, or under `for update`/`for share`.

If an implicit machine keeps causing bugs, propose making it explicit in the
schema (one status column with a `check` constraint) as a separate change.
Don't fold that refactor into a bug fix.

## 3. Check that every case is specified

Draw the matrix of states × events, where the events are every request,
job, sweep and erasure that can touch the row. Each cell must be one of:
a transition, a deliberate refusal (an error or a no-op the code chooses),
or impossible (say why).

An empty cell is a question for the code. What happens to a `waiting` job
when the connection reconnects? To an `uninstalling` installation when its
source is disconnected? Several bugs found this way were cells nobody had
filled: a cancel that covered `queued` and `running` but not `waiting`, or a
disconnect that ran from any state.

## 4. Model it

Write `docs/tla/<machine>/<Machine>.tla` and a `.cfg`:

- One variable per piece of shared state (the columns that matter), and one
  per actor's local state (what it read, where it is in its function).
- One action per *database statement*, not per function. A function that
  reads, then awaits, then writes is two actions, because another actor can
  run in between.
- Model what Postgres actually does under READ COMMITTED:
  - Each statement sees a snapshot taken at its start.
  - An `update` or `for update` that waits on a row re-checks its WHERE only
    if that row was *updated*, not if it was only locked.
  - A row inserted after a statement's snapshot is invisible to it.
- Model locks as variables. That includes advisory locks (privacy, schema,
  extension) and every lock the *callers* take before the function you're
  looking at. Many deadlocks come from a lock taken one level up, such as the
  turn row locked by `closeTurn` before it calls `completeTask`.
- Model time as nondeterminism: a lease may expire at any step, and a worker
  may crash between any two statements.
- Keep constants tiny (2 workers, 1–2 rows, attempts ≤ 2). TLC finds races
  with small models.
- Invariants are what must never be seen: two holders of a lease, a terminal
  state left, a side effect done twice, a row pointing to an erased one, a
  lock cycle (`NoLockCycle`), or derived data that disagrees with its source.
  Use liveness (`<>[]`, `~>`) only with fairness, and only when stuck states
  are the question.

## 5. Run TLC

```
scripts/tlc.sh docs/tla/<machine>/<Machine>.tla
```

It needs Java (`brew install openjdk`) and downloads `tla2tools.jar` once.
It passes `-deadlock`, so terminal states aren't reported as deadlocks; model
lock cycles as an invariant instead.

A model that passes proves only what it checks. Before you trust a pass,
remove each guard the invariants rely on, one at a time, and confirm TLC
fails. Keep these mutants next to the model (`Mut<Guard>.tla`).

## 6. Triage every counterexample

A trace is a hypothesis, not a bug. For each one:

1. Find the code for each step of the trace: file, line, guard, locks. If a
   step can't happen in the code, the model is wrong. Fix it and rerun.
2. If every step can happen, it is a bug. Write it down in the README: the
   trace in plain words, the file:line of each step, the impact, and which
   invariant it breaks.
3. Put the fix in the model too, and check that TLC passes with it before
   you change the code.

Expect a few real bugs per machine and more false traces than real ones.
The triage is the work.

## 7. Reproduce, then fix

CLAUDE.md requires a test that runs the competing operations concurrently.
Make the race deterministic rather than looping and hoping:

1. A holder transaction locks the contested row (`for update` or
   `for share`) and waits on a promise.
2. Start the first operation. Wait until `pg_stat_activity` shows one
   session with `wait_event_type = 'Lock'`.
3. Start the second operation. Wait for two waiting sessions.
4. Release the holder, then assert the outcome.

Then:

- Run the test without the fix and confirm it fails. A test that passes
  without the fix proves nothing.
- Drive the test through the production entry point (the HTTP route, or the
  worker's `tick`), not only the inner function. The entry point's own locks
  are part of the race.
- If a race can't be forced, because its window is inside one statement or
  request, say so in the README and the PR. Don't ship a loop that never
  hits the window.

## 8. Afterwards

- Run a security scan of the touched code, for example Vercel's DeepSec or
  `/security-review`, as a separate pass.
- Keep the spec next to the code it models. When the transitions change,
  update the spec and rerun TLC in the same PR.
- A rewrite against the model, tests and production traffic is a separate
  project, not part of an audit.
