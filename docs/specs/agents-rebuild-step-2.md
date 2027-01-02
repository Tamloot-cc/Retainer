# Agents, rebuilt: the build contract for step 2

**Status** · Accepted for building, 2026-12-30, after one review round by
Claude Code and Codex. It is the contract a coding agent builds step 2 from. The design is [Agents, rebuilt](agents-rebuild.md), and
[step 1](agents-rebuild-step-1.md) is built and on main. Where this file and
the design differ, this file wins for step 2 and the design is corrected.
Everything step 1 says still holds unless this file changes it.

Step 2 is "code and triggers": an agent can carry checked functions of its
own, and work can start without a person starting it.

## 1. Scope

| In step 2                                                     | Not in step 2                              |
| ------------------------------------------------------------- | ------------------------------------------ |
| The code file: `tools`, `routines`, `context`                 | Screens and the dry run (step 4)           |
| The check, and going live only after it passes                | WhatsApp, the chat pause, calls (step 3)   |
| Functions that run in the Jobs sandbox, step by step          | Reports ("post an update")                 |
| Installed extension tools, for the model and for code         | Gmail                                      |
| Triggers: a record change, a schedule, a new incoming email   | Deleting Jobs, renaming tables (step 5)    |
| REST, SDK, MCP, CLI and the `agents` guide for all of it      | Hosted setup in `retainer-cloud`           |

It ships in one pull request behind `RETAINER_AGENTS`, off by default. Jobs,
Automations and voice agents keep working.

## 2. Decisions already made

1. Incoming email starts work through the workspace Resend Inbox only, and
   one agent in a workspace can have that trigger.
2. Triggered work acts for the member who saved the version. There is no
   approval step.
3. Turning an agent on never processes old records, and an agent's own
   writes never fire its own triggers.
4. The worker runs functions. The API only saves and answers.
5. A routine is an ordinary run whose saved decision is one function call. No
   model is asked in it.
6. The function rules of [step 1 §5.5](agents-rebuild-step-1.md#55-for-step-2-decided-now).

## 3. Where the code lives

| Layer      | Folder                          | Gains                                                       |
| ---------- | ------------------------------- | ----------------------------------------------------------- |
| Foundation | `job-runtime`                   | Tool calls as steps, the function queue, routine deliveries, the `context` call, capture of emails and of one occurrence per agent trigger, and a request hash without the account (step 1 §5.2, not yet built) |
| Admin      | `agents`                        | `code.ts` (the check's description, the manifest), `functions.ts` (serving steps), `triggers.ts` (saving and showing triggers) |
| Admin      | `jobs/sources.ts`               | A plan kind. Shared capture, cron, sweeps and receipts; agents have their own start |
| Interfaces | `worker/agents.ts`, `lambda/agents.ts`, `api/routes/agents.ts` | Checks, triggers and functions in the agents worker; the step route |
| Runner     | `packages/runner`               | Two invocation kinds, `agent_check` and `agent_function`, in the runner, the Compose launcher and both worker drivers. They get the isolation and size limits of the two Jobs kinds |
| Shared     | `packages/shared/src/agents.ts` | `code`, `extensionTools` and `triggers` in the definition, and the API types |
| Agent role | `packages/agent/src/assignment.ts` | Asks again when an answer is `pending`                   |

The runner stays MIT and knows nothing of the server.

## 4. The definition

```ts
{
  // step 1's fields, unchanged, and:
  code?: string            // one TypeScript file, up to 512 KiB
  extensionTools?: {       // up to 40
    installationId: string
    name: string           // the installed tool's name
    connectionId?: string  // for a tool on a member's account
    codeOnly?: boolean     // ctx can call it, the model is not offered it
  }[]
  triggers?: {             // up to 20, each name once
    name: string           // ^[A-Za-z0-9_-]{1,64}$
    on: RecordChange | Schedule | Email
    do: { start: { goal: string, instructions?: string } }
      | { routine: string, goal?: string }
    key?: 'record'         // one live assignment per record; it is woken instead
      | 'trigger'          // one live assignment for this trigger; it is woken instead
  }[]
}
```

- `tools` stays the list of **built-in** tools the model is offered. Every tool
  the code exports is offered too, and so is every extension tool without
  `codeOnly`. Code may call every built-in tool through `ctx`, listed or not.
  That is how an email goes out only through a checked function: leave
  `email_send` out of `tools` and call `ctx.email_send` in code. Code that
  calls an email tool still needs `channels.email`.
- An extension tool runs on an account. A workspace tool names its
  installation. A tool on a member's account also names the connection, and
  only its owner can add it. Another member may save or restore a version that
  keeps an entry the active version already has, unchanged. Dropping `codeOnly`
  is a change: it would let the model call the tool past the owner's code. So is
  other code in a version that keeps a `codeOnly` entry: only the account's owner
  can save or restore that.
- **One account per extension.** Two entries of one extension on different
  accounts are `invalid_input`, as in Jobs. The mailbox is found by its
  provider, never by its place in the list.
- Accounts are resolved again at each claim. An entry follows its owner's
  current connection to that installation, so a reconnect needs no new version.
  A missing extension account does not stop the assignment: its tools answer
  `account_unavailable` and name the member who can reconnect it. `ctx` keeps
  the method while the extension is off, so a call carried on still gets what
  the step did before. An owner's new connection is the same account, so an
  unknown booking holds the next one through it too. A missing
  mailbox does what it does in step 1.
- `gmail_send_email` and the Resend Inbox's own tools are refused here. Email
  goes through `channels.email`.
- Function names, extension tool names and built-in tool names are one
  namespace, with the names `ctx` uses for its values. A clash is a check
  problem, or `invalid_input` without code. A trigger that names a routine
  needs code.
- `key: 'record'` needs a record: it is refused on `email` and on a schedule
  without `records`. `key: 'trigger'` is for a schedule without `records`: one
  standing assignment that each tick wakes, and that keeps its notes.

### 4.1 The code file

```ts
export const tools = {
  sendLetter: tool({
    description: 'Send the treatment letter.',
    input: {
      type: 'object',
      properties: { patientId: { type: 'string' } },
      required: ['patientId'],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const patient = await ctx.get_context('patient', { record: input.patientId });
      if (!hasEmail(patient)) refuse('This patient has no email address.');
      return ctx.email_send('letter', { to: [...], subject: '...', text: '...' });
    },
  }),
};

export const routines = {
  async confirmVisit(event: RoutineEvent, ctx: Ctx) { ... },
};

export async function context(ctx: Ctx) { return 'text for the prompt'; }
```

Every export is optional, but at least one must be there. `tool`, `refuse` and
the types `Ctx` and `RoutineEvent` are globals. The type check is strict, so
the parameters of routines and `context` carry their types. No imports, no network, no file system, as in Jobs.
`input` is JSON Schema, checked by the server before the call is reserved.
`run`'s input type is inferred from it for objects, arrays, strings, numbers,
booleans and enums.

`refuse(message)` ends the function with the code `refused`. The model reads
the message.

### 4.2 `ctx`

`ctx` offers **the same operations the agent's tools do**, under the same
names and inputs, plus a step name in front:

| `ctx.<name>(step, input)`                            | Effect | Note                                   |
| ---------------------------------------------------- | ------ | -------------------------------------- |
| `describe_schema`, `search`, `query_records`, `get_context`, `get_timeline` | read | The Retainer tools of the same names |
| `upsert_record`, `remember`, `log_event`, `link_event` | write |                                        |
| `email_send`, `email_reply`                          | send   | Same ownership, gap, stop and limit rules |
| `history_read`                                       | read   | Code gets each entry as fields, and the model as text. `tools` keeps the actions of those tools |
| `post_update` | workspace | Plain text, 1–4,000 characters. A completed action is one update. Tests hold it. |
| `notes_update`, `wakeup_set`, `wakeup_cancel`, `watch_set`, `watch_cancel` | own | |
| `assignment_start`                                   | write  | `{ goal, instructions?, about?, key? }` for this same agent, acting for the same member. With `key: 'record'` it needs `about`, and a live assignment is woken. The start and the step's result commit together |
| each listed extension tool                           | its own | On the bound account                  |
| `model`                                              | read   | The request `retainer.model` takes in Jobs. Its cost counts in the assignment's `modelUsd` |

Also `ctx.assignment` (`id`, `goal`, `about`, `notes`, `startedBy`, and
`contacts`: the number of each person it talks to, with the records that have
it), `ctx.now` and `ctx.timeZone`, which are values and not steps. They are saved with the call
when it first starts, so a second attempt sees the same ones.

Code decides by these facts and not by the words of a goal, which people change
when they start work. `startedBy` is `{ kind, trigger }`: a `member` or a client
acting for one, a `trigger` with its name, or an `assignment` of the same agent.
`whatsapp_info` gives `about` and `startedBy` for the work that owns a chat.

A step goes through the same decision code as the model's call of that tool
(`decideCall`), so validation, targets and refusals have one implementation.
This settles "the core refuses reads as steps": a read step is an
`agent_tool` action with effect `read`, and the core lets a step be an
`agent_tool`. No `record_read` action is needed.

A step that is refused or fails throws an error with its `code` and
`message`, which has the details too: the field, and its allowed values or format. Code may catch it and go on. It cannot go on past an `unknown`
step (§6.3).

## 5. The check

Saving inserts the version. Then:

- **Without code**, it goes live in the same transaction, as in step 1. Its
  `validation` is saved as `valid`. The migration does the same for step 1's
  versions, which hold the default `pending` and would keep their workspace
  due for ever.
- **With code**, it is saved unapproved and `job_plans.pending_version_id`
  points at it. The version that runs does not change. A worker compiles and
  type checks it, loads it once in the sandbox and reads its manifest: the
  tools with descriptions and input schemas, the routine names, and whether
  `context` exists.

A passing check makes the version live in one transaction under the exclusive
configuration lock, **only while `pending_version_id` still names it**. A
later save, a restore or archiving clears or replaces that pointer, so a slow
check never overrides a newer choice. A replaced version is not checked.

| Check state   | Meaning                                                              |
| ------------- | -------------------------------------------------------------------- |
| `checking`    | Waiting for the worker, or running                                   |
| `passed`      | The version went live, or could                                      |
| `failed`      | `problems: { code, message, line?, column? }[]`. Save a new version  |
| `unavailable` | The sandbox failed three times or is not set up here                 |
| `replaced`    | A newer choice came before its check ended                           |

What a save can check, it checks at once. What only shows when the version
goes live ends the check as `failed` with its code: `email_trigger_taken`,
`mailbox_unavailable` or `member_access_lost`. The old version keeps running.

The check also refuses a trigger whose `routine` the code does not export, a
clash of names and a bad input schema. The compiled artifact and manifest are
stored in `validation`, bound to the digest of `definition.code` and the
runner's protocol. When a release changes the protocol, the worker compiles
live code again before it runs, and the version stays live. If it no longer
compiles, its calls fail with `code_outdated`.

**Restoring.** A version whose code passed goes live at once. Any other is
checked first, like a new save.

**A new agent** whose first version is being checked is a draft with no active
version. Its name, description and definition are read from the pending
version, or the latest one if that failed. Turning it on answers
`version_checking` or `version_check_failed`, with the problems.

The Jobs check picks only versions without a definition, and the agents check
only versions with one. A change to the workspace's schema does not check code
again. A call that no longer fits fails as a step, with an error that says why.

## 6. A function call

### 6.1 Who runs it

1. The role asks to carry out the call, as for any tool.
2. The API marks the action submitted under the run's lease, which queues it,
   and wakes the worker. It waits up to 20 seconds for the result, then
   answers `{ pending: true }`. The role asks again.
3. A worker takes the queued call: pending, submitted, not picked up, and of a
   live lease. It stamps `picked_up_at` in a short transaction of its own, then
   starts the sandbox with the artifact, the input and a token for this lease,
   this dispatch **and this action only**. A new grant clears the stamp.
4. Each step is a request to the API with that token. The API reserves the
   step, carries it out and answers with its saved result, or `pending`, and
   the runner asks again.
5. The worker saves the result under the same lease and dispatch. A worker that
   lost either saves nothing. The role's next request returns the result.

**No request stays open for more than 20 seconds.** `load`, `next` and `carry`
may each answer `pending`, because each of them can carry out a call. The role
repeats the same request until the run's time ends. Repeating one is safe: it
finds the work already queued. Email and extension tools use the same answer.

Model steps are carried out by the worker beside the sandbox, as in Jobs. A
claim binds the functions and the model of the checked code to the
assignment's authority, with its accounts.

The sandbox child holds no token. The token has its own audience, so it
cannot load a run, save an answer or carry out another call.

A function has until its run's `effects_until`. An agent with code gets runs
of 840 seconds like any other agent. A single function still has 300 seconds. A sandbox timeout returns a function error while the run is live.
If its worker disappears, the waiting run can grant the function again after
300 seconds from pickup with a fresh nonce. The same transaction revokes
submitted local steps that still lack results. Replay checks the request and
model budget before assigning them again. Late answers lose their authority. It waits for any uncertain step
to settle first. A replacement run can also resume it after lease expiry.
Finished steps return their saved results.

### 6.2 Steps

- Identity is `["step", <the call's action ID>, <name>]`. A different request
  under the same name never acts. It ends the call as failed with
  `intent_conflict`, naming the step, and the run goes on. A loop that uses one
  name is the usual cause, so the guide says to put the item in the name.
- **The first outcome of a name is its outcome.** A refusal or a failure is
  saved like a success, also one found before the step was reserved. So code
  that caught `send_gap` and took another path takes the same path again, and
  the first send does not go out late.
- **Every attempt sees the same inputs.** The clock (`Date`, `ctx.now`,
  `performance.now`, a date formatter given no date), `Math.random`, `crypto` values and `ctx.assignment` are
  fixed by the call, not by the attempt. A wake-up time that has passed by the
  time a call is carried on becomes the earliest one allowed, and the result
  says which time was set.
- Writes and sends made in steps count toward the run's 100 effects, and the
  function call itself does not. A call has at most 200 steps.
- A model step's cost is added to the run with its result. At the assignment's
  `modelUsd` it is refused with `limit_reached`, also in a routine and also when
  an earlier attempt left it without an answer. Where there is no model proxy it
  is refused with `model_unavailable`.
- A step's result is at most 60,000 characters. Over it the step fails with
  `result_too_large` and says to narrow the request, because code cannot read a
  cut result. A function's result is at most 60,000 bytes of JSON.
- A step's input is at most 1 MiB. Over it the step fails with
  `input_too_large`, and nothing is saved or sent. Text with a null character or
  half an emoji cannot be stored: the call fails with `invalid_text`.
- Reads are saved whole, so the second attempt sees the free slot the first
  one saw.

### 6.3 Open, unknown, late and dropped

- **One open call per function and assignment.** Calls of one answer run in
  order, so two calls of one function in one answer are two calls. When a call
  comes up while an earlier one of that function is still open, it does not
  run. It closes as failed with `continued`, the earlier call's ID and what
  that waits for. The earlier call's result arrives as an event.
- **Only writes and sends can be unknown.** A read or a model step that was
  lost is asked again.
- **An unknown step stops the call.** The server checks this in the database
  on every step, under the job's lock: with an unknown step in the call, every
  other new step is refused with `function_stopped`. The call ends `unknown`.
  This holds for the whole attempt once the code has been told, also when the
  step's result arrives a moment later: what the code did without it is
  dropped, and the call is carried on with it.
- **A failed call takes its waiting steps with it.** A step that was saved but
  not yet carried out, such as an email in an extension's queue, ends as failed
  with `function_ended` in the transaction that ends the call. It never goes out.
- **An unknown extension call holds its account.** While a write or send of an
  extension tool is unknown, others on the same account are refused in this
  assignment with `effect_unresolved`, from the model and from code. An unknown
  booking is not booked twice.
- **It is carried on as soon as the step is settled**, by the provider, a
  member or the agent. If the agent settles it, the call is carried on in the
  same run, before the model is asked again, and every ending is refused until
  then. Otherwise the event wakes the assignment and the call is carried on
  first. A step settled without the provider's result returns
  `{ settled: true }`, and the types say so.
- **A late result is an event.** A call that ends in another run than the one
  that asked for it appends a `resolved` event with its result, in the same
  transaction and once.
- **Dropping.** A member can drop a call that is pending or unknown and that
  no live lease is running. It ends as failed with `dropped`, for good. That is
  the only way to settle a call by hand; evidence goes on its steps. Steps that
  never left are cancelled. Unknown ones stay open items of their own and keep
  their hold. Their results are the model's to read, also after a routine's call.
- **A version change.** A call always runs the code of the version its first
  run started on, however late it is carried on. What it may use is checked
  now: a tool or account the assignment no longer has is refused, also when
  the new version has another member's account under the same tool name. The
  model budget is the new version's too.
- **Stop.** The lease is fenced, so the next step is refused. The runner asks
  every 2 seconds whether the call may go on, and ends the sandbox if not. It
  asks itself, because closing a hosted request does not stop the runner.

### 6.4 `context`

At load, an agent whose code exports `context` gets one `function` action
with the identity `["context", <run ID>]`, carried out as in §6.1. Its steps
may only be reads of the workspace, the history and extension tools. A write, a
send and a model step are refused. It has 20 seconds from when it is queued,
waiting included. Its text, up to 20,000 characters, fills slot 5 of the
prompt. If it fails or runs out of time, the run goes on and the prompt says
which part is missing and why. The first outcome is saved, and a later answer
or attempt does not change it. It is never an open item. A routine's run does
not call it.

## 7. Routines

**A run is a routine's or the model's, never both.** Some deliveries belong to
a routine:

- a `start` from a trigger that names one,
- a wake-up a routine asked for, in what it returned or with `ctx.wakeup_set`,
- the settling of an unknown step in a routine's call.

A claim looks at the oldest waiting delivery. If it belongs to a routine, the
run takes that one alone. Otherwise the run takes every delivery that does not.
The rest stay waiting, also what arrives during the run, and the next run
follows at once. So a routine never reaches the model as text.

At load the server saves the decision itself: one call of that function, no
model answer counted, found again by its delivery whichever run holds it. Its
input is:

```ts
{ trigger: string, record?: { id }, email?: { eventId }, wakeup?: { reason }, at: string }
```

| The routine                        | The run ends as                                          |
| ---------------------------------- | -------------------------------------------------------- |
| Returns nothing, or `{ outcome }`  | `finish`, if nothing is left to wake this assignment. Otherwise the assignment goes back to how it was |
| Returns `{ wait: { at, reason } }` | `wait`. The same routine is called again at that time, as a new call with `wakeup` in its input. The model is not woken |
| Has an unknown step                | Waiting. Settling the step carries the call on, and its ending applies then |
| Throws                             | Failed, with `routine_failed` and the message            |
| Returns anything else, an outcome over 4,000 characters or a `wait` without a reason | Failed, with `routine_failed` and what a routine returns |
| Is no longer exported              | Failed, with `routine_missing`                           |

- **A failed routine is not run again.** Its steps may have reached people. The
  delivery is handled, the assignment stays live and shows the error, and no
  retry is scheduled. The next trigger or wake-up runs the routine as a new
  call, and a run that succeeds clears the error. A member can also message the
  assignment, and the model takes over with the failure in its history. Five
  failing assignments in a row pause the agent, as they do a Jobs plan.
- **A lost worker is not a failure.** The call is still open and the next
  attempt carries it on.
- A reply, a watch or a message on a routine's assignment is the model's. Its
  goal is the trigger's `goal`, or a sentence naming the routine.
- The model can leave the assignment to a routine that is still due: `wait` for
  `routine`. It is due by its wake-up, by the schedule the assignment stands
  for, by a delivery that waits its turn or by a call that waits for a step.
  `wait` for `wakeup` needs something that wakes the model itself.
- **The model's `finish` holds.** A routine's delivery that came meanwhile still
  gets its run. What the model had set is cancelled and its open calls end all
  the same. The assignment ends after that run, with the model's outcome, unless
  the routine itself waits for something.
- A routine whose call a member drops ends as failed.
- A routine that sent an email leaves its assignment open for the answer, which
  the model reads. The assignment ends at its time limit if none comes.
- The last run of an assignment, when its time is up, is the model's.

## 8. Triggers

| `on.kind`       | Fields                                                              | `about`                 |
| --------------- | ------------------------------------------------------------------- | ----------------------- |
| `record_change` | `objectTypeId`, `operation` (`create` or `update`), `fieldKey?` with `enteredValue`, `filter?` | The record |
| `schedule`      | `cron`, `records?: { objectTypeId, filter?, reenter, maxStarts? }`  | Each matching record, or none |
| `email`         | None                                                                | The person in From, if exactly one has the address |

They reuse the Jobs trigger tables, filters, capture, cron, jitter, sweeps and
receipts. Schedules follow the workspace's time zone.

### 8.1 Rows

`job_triggers` gains `name` and `action` (the `do` and `key`). An agent has
rows only once it is on.

| When a version goes live        | The row                                                       |
| ------------------------------- | ------------------------------------------------------------- |
| Same name and same `on`         | Kept: its start and next time stand. `action` is updated. One that was blocked starts from now |
| Same name, different `on`       | Turned off, and a new one starts from now                     |
| Gone from the definition        | Turned off. What it captured and did not start is ignored     |
| New                             | Starts from now                                               |

"From now" is the transaction that turns the agent on or makes the version
live. Record changes are captured in the transaction that makes them, so
nothing reads the feed again. A schedule takes its next cron time. A different
Resend Inbox is a different `on`.

**The member.** `job_plan_versions` gains the member who saved the version, or
who last restored it. This is a user ID the server resolved, never the
payload. Triggered work acts for the member of the agent's **active** version,
also when an older call is still being carried on.

Pausing keeps captured record changes and emails, and they start on resume. A
schedule missed while paused moves to its next time.

### 8.2 Starting

The agents worker reads only agents' occurrences, schedules and sweeps. The
Jobs worker reads only Jobs'. In one transaction and in the core's lock order,
a start reads the trigger as it is now, with the active version, its action
and its member. It checks the receipt, the member, the filter against the
record as it is now, the stop rule and the 1,000 live assignments per agent.
Then it creates the assignment or wakes the live one, and appends a `start`
event with the trigger's ID and name, its goal, instructions or routine, the
record or email, and the time it fired.

- One change can match several triggers of one agent. Each starts its own
  work. A Jobs plan keeps today's rule of one occurrence for each change.
- A captured change whose trigger was removed or changed its `on` ends as
  `trigger_changed`.
- `jobs.started_by` is the system. `questionRecipientUserId` is the member.
- An assignment a trigger started follows the active version's member from run
  to run. One a person started keeps acting for that person, also when a
  trigger wakes it.
- If the member is gone, or is only a Viewer, the trigger becomes `blocked`
  with `member_access_lost`. Saving or restoring a version as a member with
  access turns it on again. A filter that no longer fits blocks it with
  `invalid_filter`. What happens while it is blocked is not captured.
- **`sendGapHours`** holds for what a record change, a schedule or code starts,
  as after a wake-up. A person's start or an email's does not wait.
- **Schedules with records.** Each match is checked again under its record's
  lock. With `key`, a live assignment on the record is woken. Without it, each
  match starts its own. `reenter` looks at what this trigger started, not at
  the whole agent, and a trigger is its name: editing `on` forgets nothing,
  and leaves the standing assignment in place.
  `maxStarts` counts starts and wakes.
- **Schedules without records** start a new assignment at each tick, or wake
  the standing one with `key: 'trigger'`. If that one ended, or is in its
  last run, the tick starts the next. The next tick counts as something that will wake it, if
  it comes before the assignment expires: a routine that returns does not end
  it, and the model may `wait` for `wakeup`, or for `routine` if the schedule
  calls one. Its open items name the schedule. The model still ends it with `finish`.

### 8.3 Email

In the import's transaction, a new incoming email on a thread that no live
assignment or job owns is **captured** as an occurrence when an enabled email
trigger exists for that inbox. The event is then settled, so Jobs does not
also start from it. The worker starts the assignment.

**New** means the inbox received it after the trigger was turned on, and this
is the first time it is imported. An old email imported late, a reinstalled
inbox and a corrected copy start nothing. The receipt is keyed by the source
item, not by the event. Installing an inbox again counts as turning its trigger
on again. Disabling and enabling it does not: what came meanwhile starts work.

The start locks in this order: workspace, member and extensions,
configuration, **thread**, sender's record, routing, job. Under the thread's
lock it looks for the owner again:

1. A live assignment or job owns the thread by now, as when two emails arrived
   together: the email is delivered to it the way a reply is. If that owner
   ended meanwhile, the start looks again before it uses up the email.
2. Otherwise a new assignment starts and owns the thread, taking the row over
   from an assignment that ended. The event shows the email's text and ID, so
   `email_reply` to it works, and later replies reach the assignment.

An outgoing email never triggers. Correspondence a job keeps private stays
private. "After the trigger was turned on" compares the mailbox's clock with the
database's, so an email in the first moment after turning on can count as older. `job_threads.first_action_id` becomes nullable. The row gains the
account it is on and its own link to the assignment, and ownership is read
through that link.

One enabled email trigger per workspace is a partial unique index. A second
one answers `email_trigger_taken`, naming the agent that has it. A paused agent
keeps the trigger. A draft does not hold it, and archiving, removing or
blocking it gives it up. Without a trigger the email is kept and nobody
answers, as today.

### 8.4 Loops

Writes in a run carry the agent in their `cause`, whether the model or a step
made them, and capture skips a trigger whose agent is in the cause. Chains
through other agents stop at depth 8. `assignment_start` is a deliberate start,
so its own agent in the cause does not stop it. It adds one to the depth, is
refused at 8, and cannot target the assignment that is running. A change that a
run takes in while it is going adds its cause to the run. So does the run that a call
began in, when a later run carries the call on.

### 8.5 Why nothing started

Every occurrence that starts nothing keeps a reason on its receipt:
`filter_mismatch`, `invalid_filter`, `filter_unchecked`, `stop_rule`, `plan_capacity`,
`member_access_lost`, `trigger_changed`, `record_unavailable`. Sweeps keep their counts. Changes
that did not match a trigger leave no trace, and the guide says so. The
filter is checked twice: against the record the change left, when it is
captured, and against the record as it is now, when the work starts. Without the
first, a record created with one value and changed at once would count as created
with the second. Neither check fails the write. A filter that no longer fits the
record type blocks its trigger at the start. One the database could not check when
the record changed starts nothing, as `filter_unchecked`.

A record change is captured once, in the transaction that makes it. Its
occurrence can be processed twice and starts once.

### 8.6 With the flag off

`RETAINER_AGENTS` off also turns capture for agents off, for records and for
email, so an inbox goes back to Jobs. What happened meanwhile is not processed
when it is turned on again. Schedules pass without firing: the Jobs worker moves
each one that comes due to its next time. A server that was down is different,
and its latest missed time still fires.

## 9. Data model

| Table                     | Change                                                                 |
| ------------------------- | ---------------------------------------------------------------------- |
| `job_plans`               | `pending_version_id`                                                   |
| `job_actions`             | `picked_up_at`, and an index of functions waiting for a worker         |
| `job_plan_versions`       | The member who saved or restored it, and an index of pending checks    |
| `job_triggers`            | `name`, `action`; source kind `email`; the partial unique index |
| `job_trigger_occurrences` | `focus_record_id` nullable for an email, which needs `event_id`        |
| `job_threads`             | `first_action_id` nullable, `account_binding`, a foreign key on the job |
| `retainer_jobs_due`       | For agents, only the version `pending_version_id` names; functions waiting for a worker |

Schema changes are generated. The SQL function and the backfill are separate
custom migrations.

## 10. Operations

| Route                                   | Does                                                       |
| --------------------------------------- | ---------------------------------------------------------- |
| `POST /agents`, `POST /agents/:id/versions` | As in step 1. The answer says whether the version is live or `checking` |
| `GET /agents/:id`                       | Gains `pendingVersion` (ID, number, check state, problems) and `triggers` |
| `GET /agents/:id/versions/:versionId`   | One version: its definition, check state, problems and manifest |
| `GET /agents/:id/triggers/activity`     | What fired, newest first: the trigger, the record or email with its label, the assignment it started or woke, or the reason it did not. A schedule over records is one entry with its counts |
| `GET /agents/capabilities`              | The record types with their IDs and field keys, which triggers take; extension tools this caller can list, with IDs, accounts, schemas and effects; the `ctx` type declarations |
| `POST /assignments/:id/actions/:actionId/resolve` | `dropped` now takes an unknown or abandoned function call |
| `GET /assignments/:id/actions`          | Gains `parentId` and `step`                                |

A trigger is shown with its name, `state` (`on`, `off`, `blocked`), the code
and message of what blocks it, the member it acts for by name, its next time,
and when it last fired. SDK, MCP and CLI match every route. New CLI routes go
on the allowlist. Errors say how to fix the call.

The guide gains writing code, the `ctx` table, step names, the check loop
(save, read `pendingVersion`, fix, save), triggers, and reading activity. It
stops sending builders to Jobs for schedules and record changes.

## 11. Running it

- **Self-hosted.** The agents worker also runs checks, trigger starts and
  functions. Functions run beside each other and beside the claim loop, up to
  `RETAINER_JOBS_CONCURRENCY`, so a long one holds nothing up. It uses the Jobs
  runner through the launcher. Without one, an agent without code works as in
  step 1 and a check ends `unavailable`, saying what to set up. Checks and
  trigger starts go on while the agent role is down.
- Runs that wait for a function hold a place in the workspace's run limit.
  That is accepted.
- **Hosted.** `lambda/agents.ts` gains the events `run-function` and
  `check-version`, sent when one is queued. Its schedule finds what a lost
  event left. The function needs permission to call the runner, which is part
  of the open `retainer-cloud` setup and is listed in the pull request.

## 12. Tests

Real Postgres, one database per file. "Sandbox" means the real runner child
process.

| Guarantee                                  | Test                                                             |
| ------------------------------------------ | ---------------------------------------------------------------- |
| A crash between steps (sandbox)            | `SIGKILL` the worker process after step 1 of 3. The next attempt finishes, and the email and the write each happened once |
| The clock is the call's                    | The second attempt asks for the same wake-up time                |
| An unknown step                            | Code catches the error and tries another send. It is refused. Settled by a member, the agent or the provider, the function finishes and its result is one event |
| A caught refusal                           | Code catches `send_gap` and takes another path, then dies. The second attempt takes the same path after the gap opened |
| One name in a loop                         | The call fails with `intent_conflict`, nothing is sent twice and the run goes on |
| A lost read or model step                  | It is asked again and nobody has to settle it                    |
| A slow function at load                    | A routine longer than a request finishes through `pending`       |
| One open call                              | A second call while the first is unknown closes as `continued`. Two in one answer both run |
| Stop during a function                     | No step after Stop has an effect, and the sandbox ends           |
| A version change mid-call                  | The call finishes on the old code. The next run is on the new. The same for a call left unknown by a settled run |
| Dropping                                   | An abandoned call can be dropped, a running one cannot           |
| Two workers on one function                | One takes it. A late first worker cannot finish a call granted again |
| The token                                  | A function's token is refused by the run routes and for another action |
| The check                                  | A type error has its line. The old version keeps running. A check that passes after a newer save, or after a restore, changes nothing |
| Limits                                     | The 21st effect across steps is refused. A step's model cost counts |
| `context`                                  | A write is refused. A slow or failing one leaves a run that says so |
| Extension tools                            | From the model and from a step. Another member cannot add someone's account. An unknown booking holds the next one. A lost calendar does not stop email |
| A routine                                  | No model is called. Finish, wait and be called again, an unknown step, a failure that is not repeated, and a start that arrives while the model is running |
| The same change twice, the same email twice | One start each                                                  |
| Two workers on one schedule tick           | One start                                                        |
| Two emails on one new thread               | One assignment, two events                                       |
| Two agents turned on with email triggers at once | One wins and the other is told which agent has it, also when a check makes it live |
| Turning on                                 | Records and emails from before start nothing, also an old email imported afterwards |
| The flag                                   | On, off and on again: an email while off goes to Jobs, and starts nothing later |
| Its own writes                             | Neither the model's write nor a step's fires the agent's trigger |
| A standing schedule                        | Two ticks with `key: 'trigger'` reach one assignment             |
| An unchanged schedule                      | Keeps its next time when a new version goes live                 |
| The member loses access                    | The trigger is blocked, says why, and a save by another member turns it on |
| The workers stay apart                     | The Jobs worker starts no agent work, and the agents worker no job |

The Jobs suites stay green. `pnpm test:docker` and `pnpm test:jobs:compose`
run because the runner changes.

## 13. Done means

- The tests of §12 pass, with `pnpm lint`, `pnpm typecheck` and `pnpm test`.
- An outside agent, **over MCP only**, builds a small clinic agent: an email
  tool in code that checks before it sends, a visit-confirmation routine, and
  a stage-change trigger. It runs once with a real model and the Clinic Demo
  test inbox that step 1's live test uses, and no other mailbox. **Changed on
  2026-12-30:** Maayan stopped tests that send real email, because they pass
  Resend's daily limit. The run below came before that and before the fixes of
  the final review, so the merged code itself has not run on a real mailbox.
- With `RETAINER_AGENTS` off nothing in the product changes.
- The pull request says plainly what was not run or did not pass, and lists
  what the hosted setup needs.

### The clinic agent, built from outside

Run on 2026-12-30 with `test/db/agents-clinic-live.test.ts`: Claude Sonnet 5.6
as the outside agent, with Retainer's MCP tools and a request in plain words,
and the Clinic Demo inbox. The clinic's own data was in a fresh test database.

It read the guide and `get_agent_capabilities`, and had the agent on in 7
turns, with one correction of its own. A visit was then booked and completed:
the confirmation came from the routine with no model answer, the question came
from the checked function, and the reply was read, answered in its thread and
reported. The follow-up cost $0.03.

Three earlier runs did not get there, and changed the product:

- No MCP tool gave the record type IDs and field keys that triggers take. The
  outside agent worked around it with a sweep every 15 minutes. They are in
  `GET /agents/capabilities` now, and an unknown ID is answered with the list.
- A trigger's filter was checked only when the work started. A visit created as
  requested and booked at once also counted as created booked, which would have
  sent the confirmation twice (§8.5).
- The test's own engine did not resolve the mailbox. That was the test's.

## 14. Left to the implementer

- Column types, constraints and indexes.
- The generated type declarations: how precisely results are typed.
- The wording of errors, prompt lines and the guide.
- How the runner and API split a slow step's waiting, within the 20 seconds.
- How a check attempt is claimed and retried.

Ask before changing §2, the rules of §6.3, §8.1 or §8.2, or anything the plan
decided.

## Assignment reliability

Settlement stores the latest model finish and its time on the assignment, clearing both on another model ending. Routines read it and leave it intact. Activation checks the current schema under its shared lock. Schema changes hold the exclusive lock and report newly broken references before proposal and again on approval.

## Assignment tools and recovery

The model worker renews a two-minute lease every 30 seconds, including while waiting on the provider or code. Renewal checks the same run and fence and a live lease. It cannot extend the 840-second attempt plus 15 seconds to report. Recovery increments the fence and reuses saved decisions. Provider search and fetch are reads in tests too. They stay in the model conversation and their bounded evidence is saved with the answer for recovery. Each search costs $0.01 plus tokens, each fetch just tokens. Each tool has ten uses per answer.

One upsert_records action spends one write. Each successful item saves its prefix with the record under the action fence. A retry skips that prefix. Tests roll back each item and show the proposed batch.
