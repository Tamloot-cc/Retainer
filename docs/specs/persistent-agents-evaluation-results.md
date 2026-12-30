# Can Jobs run persistent agents directly? Results

**Status** · Run 2026-12-30 on branch `experiment/agent-crash-recovery`,
commit `f9dfb878a`. Results of the
[evaluation](persistent-agents-evaluation.md). The code is a prototype, not
the first step of the build.

**Answer** — Yes. All five crash cases pass on the real claim, dispatch and
settlement code. Nothing needed a fake plan, a second action log, a copy of
the core or another engine. Keep the Jobs core and write the build contract
on it. Absurd was not tried because nothing called for it.

Three things in the design need a decision before the contract (§5):
what counts as "the same" outside action, functions that read before they
act, and functions that fail halfway.

## 1. What ran

```sh
RETAINER_PG_PORT=55432 docker compose -f docker/compose.yml up -d postgres  # or docker start docker-postgres-1
pnpm install
pnpm --filter "@retainer/server^..." build   # only for pnpm db:generate
cd packages/server
pnpm exec vitest run --project integration test/db/agent-crash-recovery.test.ts
```

```text
 Test Files  1 passed (1)
      Tests  14 passed (14)
   Start at  05:01:41
   Duration  35.13s (tests 98%, import 1%, transform 1%)
```

**The kill is real.** Each worker is its own Node process
(`test/helpers/agent-worker.ts`). It claims with `JobEngine.claim`, and the
test ends it with `SIGKILL` at a named boundary. The replacement is a new
process with its own connections and engine, so nothing in memory carries over.

**The outside world survives it.** The scripted model and the mail and
booking providers live in the test process and are reached over IPC. They
record a request before its answer is lost.

**Time is mostly moved, not waited for.** The tests set a dead worker's lease
into the past, and do the same for the wait after a failed run. One test in case 1
waits for a real lease to run out (5 seconds plus the 15-second grace).

**What is synthetic.** The mail and booking services, the model, and the setup
of the agent version, which the fixture inserts because no service creates one
yet. Records are written by the real `jobRecordActions`, with history. Mail
goes through the real `claimJobThread` and `submitJobAction`, but not
through the Gmail extension or its queue.

## 2. The five cases

| Case | Result | Observed |
| --- | --- | --- |
| 1. Decision saved, not dispatched | Pass | 1 model call, 1 action row with the ID it was saved under, 1 mail, 1 charge. The run settles as attempt 2, fence 2. Of two replacements, one claims. A stale worker that wakes while the replacement holds the lease gets `stale_lease` and sends nothing |
| 2. Email accepted, answer lost | Pass | By receipt: 1 model call, 1 request, 1 mail. By provider key: 1 model call, 2 requests with one key, 1 mail. With neither: the action is `unknown`, the reworded send is refused with `effect_unresolved`, 1 mail, 1 charge |
| 3. Appointment committed, result lost | Pass | In the CRM: 1 record, and the action holds its ID. At a provider: 1 booking, and its original ID is recovered by lookup. 1 model call each |
| 4. Attempts exhausted, new run ID | Pass | The new run sees the first run's decision and its `unknown` send. Two fresh sends, in that run and on a later wake, are refused. After a receipt settles the first, a follow-up goes out: 2 mails, 2 charges. A call that was only saved is carried out by the new run without a model call |
| 5. Death inside a function | Pass | After the booking: 1 model call, 1 appointment, 1 mail, 1 write, 4 action rows (the call and 3 steps). A different request under the same name: `intent_conflict` on the assignment, still 1 appointment, 0 mails. An unknown send: the write does not run, a second call of the function is refused, and once the send is settled the first call finishes |

Two more boundaries in case 2: a dispatch that was granted but never reached
the provider is sent once when the provider knows the key. With only a
lookup it stays `unknown`, because no receipt does not prove that nothing was sent.

**Can the tests fail?** Six mechanisms were removed one at a time. Each
removal now fails at least one test: the hold on unresolved actions, the
lookup of failed runs, the check for unread input, the changed-request check,
the stop inside a function, and the lease fence. The fence was the
exception at first: the stale worker was being stopped by the closed job, not by its
fence. That test was rewritten.

**Regressions.** `jobs.test.ts`, the runtime, calls, pages, calendar, members,
shared-capabilities, upgrade, ingress and foreign-key tests pass, along with
the Jobs unit tests, types and the layer check. One type annotation in
`jobs.test.ts` changed. The full suite, the browser tests and the Compose tests were not run.

## 3. The architecture, traced

```text
Today:    inbox → claim → sandbox token → plan main() → agent.turn action (slots)
          → bridge poll → agent task and session → model → slot → broker
          → reserve → submit → provider → resolve → turn answer → plan report → settle

Direct:   inbox → claim → model → saved decision (reserves its calls)
          → submit → provider → resolve → model … → settle
```

**Bypassed by agents.** The line counts are whole files. They show what the
agent path no longer passes through, not what can be deleted today.

| Part | Lines |
| --- | --- |
| `jobs/agent-bridge.ts`: `agent.turn`, slots, polling for the turn | 724 |
| `runner/src/job.ts`, `worker/jobs.ts`, `extension-control/job-execution.ts`: running the plan's `main()` | 840 |
| `jobs/drafts.ts`, `previews.ts`, `check.ts`: compile, check and preview a plan | 559 |
| `agent-runtime/job-tasks.ts`: an agent session as a child of an action | 108 |

The sandbox stays for an agent's own functions, so part of the second row
returns in a smaller form.

**Shared, unchanged or nearly so.** `engine.ts` (767 lines, +6/−2),
`state.ts` (221, none), `delivery.ts` (413, none), `authority.ts` (261, +2),
`jobs/record-actions.ts` (292, none).

**Added.**

| File | Change | What for |
| --- | --- | --- |
| `job-runtime/decisions.ts` | 107, new | Save an answer, find open ones, list unresolved actions |
| `jobs/agent-run.ts` | 311, new | The loop, recovery, functions and their steps |
| `job-runtime/actions.ts` | +119/−22 | Two new identities, the hold on unresolved actions, `reopenAction`, `refuseReserved` |
| `job-runtime/types.ts` | +30/−3 | The types of the above |
| `db/schema.ts` | +74/−5 | One table, five columns on `job_actions`, one on versions |

**Fake plans: not needed.** `job_plan_versions.source`, `source_digest`,
`sdk_version` and `intent_steps` became nullable, and `definition` was added.
A check allows either a whole program or a definition, never a mix.

**Is it simpler?** For decision and recovery, yes: about 420 new lines
stand in for the bridge, the slots and the nested session. But the prototype has no
real model loop, reads, context or provider adapters, so this is not a final
line count.

**The cost of keeping fixed jobs.** Small in the core: one branch on
`definition` where an intent is admitted. The cost is outside it, in the
2,200 lines above plus the plan screens, until the switch deletes them.

**Reminders and watches: a sketch, not built.** One row per wake-up in a new
table, written under the job lock. `tickOne` already takes that lock. It would
deliver each due row through `routeJobDelivery` with the row's ID as the source ID,
so the receipt removes duplicates. `jobs.timer_at` becomes the earliest due time, and
the existing scan and index keep working.

## 4. What the design did not say, and the tests showed

1. **An ending can be out of date.** A decision may be saved with "finish" and
   then recovered by a new run that also holds a new message. Settling on it
   would mark a message handled that nobody read. A decision now stores the
   last delivery the model had read, and an older ending is ignored.
2. **An ending assumes its calls worked.** If a call in the same answer fails or
   stays unknown, the ending does not stand and the model is asked again.
3. **Reserving early widens the gap before dispatch.** A saved send may go out
   in a later run, so the stop rule has to be checked again at dispatch. The
   prototype does. No test covers it.
4. **An open function must block a second call of itself.** Otherwise the
   model calls it again and books twice. One open call per function name and
   assignment is allowed.
5. **Code can swallow the stop.** A function that catches the error of an unknown
   step would go on to the next. The runtime has to refuse every later step itself.
6. **A finished function outlives its decision.** When it completes on a later wake,
   its decision belongs to settled history. The model has to be told the result separately.

## 5. Remaining failure modes

Observed, or following directly from the code:

- **A false Unknown.** A worker that dies between the grant and the request
  leaves `unknown` though nothing was sent. Without a provider key, a person or a
  receipt has to settle it.
- **"The same" action is only as good as its target.** The hold compares targets
  such as `email:dana@…` within one assignment. A WhatsApp to the same person,
  or another email address, is not held. The tests supply the targets. The server must
  derive them, never the model.
- **A function that reads first can get stuck.** "Find a free slot, then book it"
  finds a different slot on the second run, because the first is now taken. The
  result is correct (an error, no second booking) but it repeats on every
  try, and there is no operation to drop the call.
- **A function that fails halfway keeps its finished steps.** The model is
  shown them, but nothing stops it from calling the function again and booking twice.
- **A settled action does not wake its assignment.** The tests send a note.
- **The model can be asked again if it dies before its answer is saved.** That repeats cost,
  not effects. The limit on answers is counted per process, not across attempts.

From reading the code, not tested:

- The request hash includes the account binding. Reconnecting an account
  between two tries would turn a finished step into a conflict.
- A new run may use a newer version of the agent's code, whose steps differ.
- The limit of 20 effects per visit does not apply to the new identities.

**Not tested at all:** the real Gmail, WhatsApp and voice adapters, functions in
the sandbox (they ran in the worker), saved reads, parallel steps, Pause and
Stop with a decision open, fixed jobs and agents under load, Lambda, and
creating or showing an agent version in the app.

## 6. The stop rule

It asks for five passes and a simpler agent path. The five pass. The path
is simpler in structure, with the limit on that claim stated in §3. **Keep
the Jobs core.** An unresolved provider answer would need the same hold and
the same reconciliation under Absurd.

## 7. For the build contract

**Tables**

- `job_decisions`: `id`, `job_id`, `run_id`, `number`, `message`, `report`,
  `inbox_seq`. One row per model answer. It holds no calls.
- `job_actions` adds `decision_id` and `position` for a call, `parent_id` and
  `step` for a step, and `targets`. New kind: `function`. The calls of an
  answer **are** action rows, so there is one log.
- If the agent gets its own version table, the nullable columns on
  `job_plan_versions` are not needed.
- Decide where reads go. They are not actions today. Saving their results
  keeps the model's transcript the same after a crash.

**Identity**

- A call is `["call", <action ID>]`. The server creates the ID when it saves the answer.
- A step is `["step", <call's action ID>, <name>]`.
- Neither contains a run or a lease, so both survive a new run ID.
- Require step names. A position as the default name, as
  [Agents, rebuilt §14](agents-rebuild.md#14-open-items-each-with-a-suggested-answer)
  item 2 suggests, breaks when a branch adds a step before it.

**Finding the decision again.** A run continues its own decisions and those of runs
that failed since one last settled. `failedRuns` already computes this.
Unresolved actions are looked up across all runs of the assignment.

**`actions.ts`**

- Admit the two identities for agents only. Plan code cannot name them.
- Hold back an action at dispatch when an unresolved one shares a target.
- Keep `reopenAction` for three cases only: a function, a turn, and a
  provider that recognizes the action ID.
- Recheck the stop rule and the channel at dispatch.
- `hasRecordAction` must not count a reserved entry as a finished write.

**`engine.ts`**

- Claim, lease, retry and settlement stay as they are.
- Compare `definition` when a live job moves to a new version.
- Replace the single timer with wake-up rows.
- Save the number of model answers on the run, so the limit covers all attempts.

**Provider adapters**

- Split each into *resolve* (account, recipients, targets; runs when the answer
  is saved) and *dispatch* (from a reserved row). Gmail's `queueReserved`
  already dispatches from a reserved row. Its `enqueue` does both.
- Each declares whether it can look a request up and whether it recognizes a repeated key.
- A lookup that finds nothing leaves the action Unknown.

**Decisions to make first, each with a suggested answer**

| Question | Suggested answer |
| --- | --- |
| What does an unresolved send hold back? | Every send to the same person on any channel, by the record the address belongs to, and by address when there is none |
| How does a function read before it acts? | Save reads made through `ctx` as steps, so a second run sees the same values |
| What happens after a function fails halfway? | Calling it again continues the same call, so finished steps are not repeated |
| How does a stuck call end? | A member, or their agent, can drop it. Its finished steps stay in the log |
| What wakes the assignment when an action is settled? | A delivery from `resolveJobAction`, with the action's ID as its source |
