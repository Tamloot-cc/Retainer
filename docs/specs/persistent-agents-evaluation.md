# Can Jobs run persistent agents directly?

**Status** · Run on 2026-12-30:
[all five cases pass](persistent-agents-evaluation-results.md). It is the
first task of [Agents, rebuilt](agents-rebuild.md#13-delivery) step 1, which
added the fifth case on 2026-12-30. The design it tests is in
[Agents, rebuilt §9](agents-rebuild.md#9-durability).

**Decision** — Can we remove plan code and predefined tool slots from the
agent path while retaining Jobs' recovery guarantees and simplifying the
implementation? Test Jobs first. No new runtime or subprocessor is needed
for this experiment.

## 1. Check the architecture before building

Trace one assignment from inbox to tool dispatch to settlement. Draw the
shortest proposed path alongside today's. Record what disappears, what only
fixed jobs still need, what both executors share and what we must add.

- Share [claim and settlement](../../packages/server/src/job-runtime/engine.ts),
  delivery receipts, leases, thread ownership, expiry, stop and spacing rules,
  and [action admission and recovery](../../packages/server/src/job-runtime/actions.ts).
- Bypass plan compilation, runner startup, the outer `agent.turn` action and
  slot selection for agents. Keep fixed automations on their existing executor.
- Check how an agent definition can supply real version and authority data.
  [Plan versions](../../packages/server/src/db/schema.ts) currently require
  source, digest, SDK version and declared steps. Identify how to isolate
  those fields without manufacturing a dummy program. Sketch how reminders
  and watches can settle under the same assignment lock.

Stop and reconsider the boundary if the design needs fake plans, a parallel
action log or copies of claim, settlement or authorization. Reusing table
names alone buys little.

## 2. Test one change on real Postgres

Persist a model decision before dispatch and restore it on recovery. Today's
[agent task key](../../packages/server/src/jobs/agent-bridge.ts) changes when
the worker lease changes. Today's [send identity](../../packages/shared/src/job-runtime.ts)
lasts across runs. A saved model tool-call ID alone cannot replace both.

Use the actual Jobs claim, dispatch and settlement paths, an isolated database
per test file, a scripted model and synthetic provider receipts stored outside
the worker. Kill the worker at controlled boundaries and recover in a fresh
process. Compare model calls, action rows, provider receipts and CRM records.

| Interruption | Required evidence |
| --- | --- |
| After saving the decision, before dispatch | A replacement lease executes the saved request once without asking the model again. The stale worker cannot dispatch |
| Email accepted, response lost | Recover by receipt or provider key. With neither, show Unknown and block another send |
| Appointment committed, result lost | Recover the original appointment ID. Exactly one appointment exists |
| Attempts exhausted, unfinished input delivered under a new run ID | The new run finds the earlier effect. On a later wake, a fresh tool-call ID cannot repeat an unresolved send. After resolution, a legitimate subsequent follow-up remains possible |
| Inside a custom function that books, then sends, then writes: the worker dies after the booking | The replacement runs the function again from its start. The booking returns its saved result and exactly one appointment exists. The send and the write happen once. A step that comes back with a different request under the same name is an error, not a second effect |

The fifth case tests [Agents, rebuilt §9](agents-rebuild.md#9-durability),
"Inside a function": each step that sends, books or writes is its own
action, saved under the calling action's ID and a name the code gives the
step.

## 3. Stop rule

Keep Jobs if all five cases pass **and** the agent path gets simpler. Report
the tested commit, commands, observed outcomes, remaining failure modes and
a before/after inventory of code removed, bypassed, shared and added.
Include the cost of preserving fixed jobs. A shorter agent prompt alone
doesn't count as a simpler implementation.

If recovering decisions requires building another execution engine, try
[Absurd](https://earendil-works.github.io/absurd/sdks/typescript/) on the same
cases. An uncertain provider response needs reconciliation whichever runtime
we use. Switching runtimes cannot settle it.

Leave Mastra's durable mode, DBOS and self-hosted Restate in reserve until
a specific gap justifies another comparison. Keep ordinary regression tests
and the [clinic acceptance test](persistent-agents.md#12-first-acceptance-test)
in implementation. This local experiment makes no claims about production
load, AWS deployment or vendor access.
