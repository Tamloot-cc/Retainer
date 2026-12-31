# Assignments of agents: wakes, endings and calls

What [step 2 of the agents rebuild](../../specs/agents-rebuild-step-2.md) adds to
the lifecycle in [`jobs/`](../jobs/README.md): runs of routines beside runs of
the model, schedules that keep a standing assignment, and function calls whose
steps outlive a run. Claiming, fencing and settlement themselves are modelled
there. Line numbers are of the commit that added this file, under
`packages/server/src`.

| Model | Question |
| --- | --- |
| `AgentWakes.tla` | Does a live assignment always have something to wake it, and does each ending mean what it says? |
| `AgentCalls.tla` | Does a call survive lost leases, late results and a member's settling, with each send made once? |
| `AgentChats.tla` | Does a WhatsApp chat have one owner, does a run wait until the person finished writing, and is no answer older than their last message? ([step 3](../../specs/agents-rebuild-step-3.md) §5) |
| `AgentPhone.tla` | Do a call and a run beside it keep to their own work, is each call told once, and is no phone rung twice? ([step 3](../../specs/agents-rebuild-step-3.md) §6) |

Run one with `scripts/tlc.sh docs/tla/agents/AgentWakes.tla`, and a mutant with
`-config MutTickOnLastRun.cfg` after it.

## States

An assignment (`jobs`) is `running`, `waiting`, `needs_you`, `done`, `stopped`
or `expired`. Three things decide what comes next and are not in `state`:

- **Its last run**: `final_run_id` (the run limit) or `final_due_at` (the time
  limit). It ends in this run, whatever the run says.
- **What will wake it**: an unclaimed `job_inbox` row, a pending wake-up, watch
  or question, a thread, a sent email, an action with an unknown result, or the
  next tick of the schedule it stands for. Valid: at least one of these on every
  `waiting` assignment, except those under "Decided cases".
- **Whose run it is**: the routine's or the model's, by its oldest delivery.

A call or step (`job_actions`) is `reserved`, `submitted`, `pending`,
`unknown`, `done` or `failed`. A call also remembers whether its code was told
of an unknown step in this attempt. In that case its answer is not used.

## Transitions

Each is one transaction under the assignment's row lock.

| From | To | Actor | Where |
| --- | --- | --- | --- |
| live | the same, with a delivery | message, reply, trigger, watch, result | `job-runtime/delivery.ts:189`, `job-runtime/watches.ts:163` |
| live, a wake-up due | the same, with its delivery | sweep | `job-runtime/wakeups.ts:103`, `job-runtime/engine.ts:576` |
| live, a tick due | the standing assignment gets it, or a new one starts | trigger worker | `agents/triggers.ts:803`, `agents/wakes.ts:20` |
| live, a delivery waits, no lease | `running`, one kind of delivery claimed | worker | `job-runtime/engine.ts:233`, `job-runtime/engine.ts:132` |
| `running` | `waiting`, `needs_you`, `done`, `expired`, `stopped`. `running` if a delivery came late | the run | `job-runtime/engine.ts:754`, `job-runtime/state.ts:107` |
| `running` | live, its deliveries given back | failure, lost lease or access | `job-runtime/engine.ts:877`, `job-runtime/state.ts:229` |
| model's run ends | `wait` is refused unless what it names exists | the run | `agents/runtime.ts:201`, `agents/wakes.ts:46`, `agents/wakes.ts:81` |
| routine's run ends | `done` if nothing is left to wake it | the run | `agents/routines.ts:125` |
| no action | `reserved` | the run, a step | `job-runtime/actions.ts:111`, `agents/functions.ts:283` |
| `reserved`, or `unknown` where repeating is safe | `submitted` | the holder of the lease | `job-runtime/actions.ts:502`, `agents/functions.ts:100` |
| `submitted` | `unknown` | end or loss of the run | `job-runtime/state.ts:45` |
| `submitted`, `unknown`, `pending` | `done`, `failed`, `unknown` | the dispatch, by its nonce | `job-runtime/actions.ts:582`, `agents/functions.ts:178` |
| `unknown` | `done`, `failed` | a member or the model | `job-runtime/actions.ts:714` |
| call `pending` or `unknown`, no live lease | `failed`, its unsent steps too | a member | `job-runtime/actions.ts:779` |

## Case matrix

| Event | `running` | `waiting`, `needs_you` | In its last run | Ended |
| --- | --- | --- | --- | --- |
| Member's message, reply | Kept. The model's run reads it, or the next run | Next run | Kept. Read, or returned to nobody when it expires | Refused, or no owner |
| Wake-up | Delivered; next run | Next run | Not fired once the time is up | Cancelled |
| Tick, `key: 'trigger'` | Delivered; next run | Next run | **Starts the next assignment** (bug 3) | Starts the next |
| Record trigger, `key: 'record'` | Delivered | Next run | Delivered, and lost if it expires (decided) | Starts the next |
| A step's result | Read by its dispatch. **Also delivered when a routine's call stopped on it** (bug 6) | Delivered; the call goes on | Delivered | Saved on the action |
| Result of a step whose call was dropped | — | **The model reads it** (bug 4) | The same | Saved |
| Model ends with `wait` | Refused unless something it names comes **before the time limit** (bug 5) | impossible | Expires | Fenced |
| Model has nothing to do, routine due | **`wait` for `routine`**, also while the routine is queued or waits for a step (bug 2) | impossible | Expires | Fenced |
| Routine ends, nothing left to wake it | **`done`, also after the model has run** (bug 1) | impossible | `done` | Fenced |
| Model finishes while only a routine's delivery waits | **What it had set is cancelled, and the routine's run ends the assignment** (bug 8) | impossible | `done` after no late delivery, else expires | Fenced |
| Model settles a step of its own call and ends in one answer | **Refused with `call_continues`; the call goes on first** (bug 7) | impossible | The same | Fenced |
| Routine fails | Stays, with the error and no retry (decided) | impossible | Expires | Fenced |
| Drop | Refused: a live lease runs it | The routine fails once | Refused while it runs | Refused |
| Stop, lost access, new version | As in `jobs/` | As in `jobs/` | As in `jobs/` | No change |

## Bugs found and fixed

| # | Bug | Fix | Test |
| --- | --- | --- | --- |
| 1 | After the model had run once, a routine that ended left the assignment asleep until its time limit | `agents/routines.ts` `over`: only what will wake it counts | "ends an assignment that the model left to it", "… finished while its delivery waited" |
| 2 | The model could not leave the assignment to a routine whose delivery was queued or whose call waited for a step | `agents/wakes.ts` `routineDue` | "can be waited for while its delivery waits, or its call waits for a step" |
| 3 | A tick given to an assignment in its last run was lost with it | `standingAssignment` leaves out one in its last run or past its time | "starts the next assignment when the standing one is in its last run" |
| 4 | Settling a step of a dropped routine call reported the failure a second time | `job-runtime/actions.ts:674`: a step of an ended call is the model's | "does not fail again when a step of its dropped call is settled" |
| 5 | A tick due after the time limit counted as coming, by its planned time and not its real one | `comingWakes` compares `due_at` with `expires_at` | "ends when the next tick comes only after the assignment has expired" |
| 6 | A routine's call could stop on a step whose result came before its run ended. Nothing then carried the call on | `job-runtime/actions.ts:582`: a step of a stopped routine call is always delivered | "is carried on when its step gets a result while a run that stopped with it ends" |
| 7 | The model settled the unknown step of its own function and ended the run in the same answer, with `wait` or `ask`. Nothing carried the call on | `agents/run.ts` `end`: every ending is refused while a call can go on, not only `finish` | "goes on before the run ends with …" |
| 8 | The model's `finish` did not hold when a routine's delivery had come meanwhile: its wake-ups, emails and schedule kept the assignment and called it again | `engine.ts` `settle` cancels what it had set, and `over` counts only what came after the finish | "ends an assignment the model finished, …" |
| 9 | After such a `finish`, a function the model had started went on once its step was settled, and could send again | `settle` ends the open calls too (`endOpenCalls`), as closing the assignment would | "ends an assignment the model finished while … had no known result" |

7, 8 and 9 were found by the review of the PR and not by the first versions of
these models, which left out the model settling a step itself, what `finish`
promises and the model's own open calls. All are in the models now.

Tests 1, 2, 4, 5, 6, 8 and 9 are in `test/db/agents-routines.test.ts`, 3 in
`test/db/agents-triggers.test.ts` and 7 in `test/db/agents-code.test.ts`. Each fails without its fix. Test 6 forces the
order by saving the result between the run's last read and its settlement. In
bug 6, "always" can deliver a result that the call then goes on with: the run
that ends the call takes such deliveries with it (`runRoutine`).

## Mutants

Each takes out one rule, and TLC then fails on the property named.

| Config | Without | Fails |
| --- | --- | --- |
| `MutNeverOverAfterModel` | fix 1 | `SomethingWakesIt` or `FinishHolds` |
| `MutDueIgnoresQueue` | fix 2 | `CanHandBack` |
| `MutNoHandBack` | `wait` for `routine` | `CanHandBack` |
| `MutTickOnLastRun` | fix 3 | `TickReachesALiveOne` |
| `MutOrphanCallsRoutine` | fix 4 | `ReportedOnce` |
| `MutTickAfterExpiry` | fix 5 | `WaitIsTrue` |
| `MutOverIgnoresSchedule` | the schedule in `over` | `RoutineKeepsIt` |
| `MutTellUnknownOnly` | fix 6 | `CarriedOn` |
| `MutEndAnyway` | fix 7 | `CarriedOn` |
| `MutFinishKeepsWakes` | fix 8 | `FinishHolds` |
| `MutFinishKeepsCalls` | fix 9 | `NoCallOutlivesFinish` |
| `MutSendAgain` | an unknown send is never sent again | `SentOnce` |
| `MutIgnoreStop` | an unknown step stops the call | `EndedOnResult` |
| `MutNoRecheck` | the owner is read again under the locks, `agents/inbound.ts` (`receive`) | `OneOwner` |
| `MutOwnerAtDecision` | the owner is checked again as a send is granted, `agents/whatsapp-send.ts` (`grant`) | `OneOwner` |
| `MutNoUnreadCheck` | a send older than the person's last message is refused, `job-runtime/actions.ts` (`newerMessage`) | `NoStaleAnswer` |
| `MutReleaseAnyway` | a refused send frees only an address nothing else has used, `agents/addresses.ts` (`releaseAddress`) | `WrittenToKeepsIt` |
| `MutClaimEarly` | every claim waits for the pause, `job-runtime/state.ts` (`unreadDue`) | `NotEarly` |
| `MutNoLimit` | the pause ends however long they write, the same function | `WaitEnds` |
| `MutNoDrain` | the sandbox finishes the steps it was asked for, `runner/src/agent.ts` (`runSandbox`) | `EndedOnResult` |
| `MutClaimOnCall` | no run starts during a call, `job-runtime/state.ts` (`onCall`) | `RulesHold` |
| `MutReadOnCall` | what comes during a call stays unread, `job-runtime/engine.ts` (`claimDeliveries`) | `RulesHold` |
| `MutFinishOnCall` | the settlement checks for a call again, `job-runtime/engine.ts` (`settle`) | `OpenDuringCall` |
| `MutTakeOverCall` | a run leaves alone what a live call carries out, `job-runtime/state.ts` (`heldByCall`) | `OneHolder` |
| `MutLeaveHalfDone` | an ending is refused while a function can go on, `agents/run.ts` (`canContinue`) | `FinishKnows` |
| `MutStatusEnds` | a status callback does not end a call the voice has taken, `agents/calls.ts` (`status`) | `RulesHold` |
| `MutCloseAgain` | a call ends once, `agents/call-end.ts` (`closeCall`) | `OneEvent` |
| `MutDialAgain` | a granted dial only settles as a wait, `agents/run.ts` | `DialedOnce` |
| `MutExpireUnread` | a limit closes nothing while a call is unread, `job-runtime/state.ts` (`keptByCall`) | `CallsRead` |
| `MutExtraAgain` | a limit gives one run more, once, `job-runtime/state.ts` (`hasRunLeft`, `restartLastDay`) | `ExtraOnce` |

`AgentWakes` covers 4 runs and 3 events (2,415,153 states), `AgentCalls` 4
attempts at one call with one send (79,160), and `AgentChats` two assignments,
3 messages and 2 sends (205,371), and
`AgentPhone` 3 calls and a limit of 2 runs with one function (1,725). Not modelled: watches, questions
and threads, which wake an assignment as a wake-up does, several steps in one
call, and Stop, version changes and lost access, which are in `jobs/`.

## Decided cases

These follow the plan or Jobs and were not changed:

- A member who removes a schedule leaves its standing assignment asleep until
  its time limit, or until they stop it.
- A routine that failed is not retried. The assignment shows the error, also when
  the model had finished it before that run.
- One live assignment per record holds in its last run too, so a record trigger
  at that moment is lost if the assignment expires. Jobs do the same.
