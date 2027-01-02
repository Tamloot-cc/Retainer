# Agents, rebuilt: the build contract for step 1

**Status** · Built, and on for the hosted service since 2026-12-30 (#558, #562,
#563, #564, #565). [Results of the live tests](#the-live-tests-on-the-hosted-service).
It is the contract step 1 was built from, after one review round by Claude Code
(Fable 5.2) and Codex (Astra 6.3). The design, and the reasons for it, are in
[Agents, rebuilt](agents-rebuild.md). Where the two differ, this file wins
for step 1 and the design is corrected. The
[crash experiment](persistent-agents-evaluation-results.md) ran on
2026-12-30: all five cases pass on today's runtime core, and its findings
are written into §3 to §6.

Step 1 is "the loop": one agent, working one assignment over email, that
survives a crash and a month of waiting. Steps 2 to 5 get their own
contracts after this one lands.

## 1. Scope

| In step 1                                                        | Not in step 1                                   |
| ---------------------------------------------------------------- | ----------------------------------------------- |
| Agent definitions and versions: instructions, tools, limits, one email account | The code file: tools, routines, `context` (step 2) |
| Assignments, with and without an `about` record                  | Record and schedule triggers (step 2)           |
| Events, the inbox, routing an email reply by address             | WhatsApp, the chat pause, voice (step 3)        |
| The run: claim, context, model loop, ending, settlement          | Screens (step 4)                                |
| The saved decision and recovery after a crash                    | Moving the clinic, deleting Jobs (step 5)       |
| The assignment tools: notes, wake-ups, watches, history, messages | Reports, the fence |
| Starting an assignment by hand, messaging it, pausing, stopping  | A test run that holds sends back (step 4)       |
| REST, SDK, MCP and CLI operations for all of the above, and the `agents` guide |                                   |

Everything ships behind `RETAINER_AGENTS`, off by default, in one pull
request. Today's Jobs, Automations and voice agents keep working. The
runtime core they share with agents is extended, not forked (§3).

## 2. Decisions already made

1. **Names.** Agent, assignment, run, routine, event, action. They are the
   table, route and tool names.
2. **One runtime core, shared with Jobs until step 5.** Agents run on
   `job-runtime` and its tables. The experiment showed this needs one
   branch in the core and no fake plan. The new names are used at every
   interface now: routes, SDK, tool names, shared types. The tables and the
   folder are renamed in step 5, when plans are deleted.
3. **Postgres owns all state.** A run's progress, its usage, the events it
   handled and its actions commit together. No Mastra durability, no
   snapshot tables (§5.4).
4. **The model loop runs in the agent role** (`packages/agent`, on Mastra),
   as the Assistant's does. It holds no state between calls to the server.
5. **No fence, no approvals, no contact-hour settings.** Limits, the stop
   rule and the send gap stay ([design §8](agents-rebuild.md#8-safety-two-levels)).
6. **The fence can wait.** Do not carry `family-fence.ts` over.

## 3. Where the code lives

| Layer      | Folder                                | Holds                                                    |
| ---------- | ------------------------------------- | -------------------------------------------------------- |
| Foundation | `packages/server/src/job-runtime`     | Today's core, extended: saved decisions, the two new action identities, the hold on unresolved actions, wake-ups and watches |
| Admin      | `packages/server/src/agents`          | Definitions and versions, starting and stopping, the context builder, the run's server side, tool dispatch, the operations |
| Interfaces | `api/routes/agents.ts`, `worker/agents.ts`, `lambda/agents.ts` | REST, the worker that starts runs, the Lambda entry |
| Shared     | `packages/shared/src/agents.ts`       | Schemas for definitions, events, endings, tool inputs    |
| Agent role | `packages/agent/src/assignment.ts`    | One run of the loop, with the hooks of §5.4              |

Add `agents` to `scripts/check-layers.mjs`. The workspace Assistant already
uses `agent-runtime`, `agent-sessions` and the route `/agent`. They are a
different feature and are not touched.

**Start from the prototype.** Branch `experiment/agent-crash-recovery`
(local, commit `f9dfb878a`) holds the experiment's code and its 14 passing
tests. It is a prototype: take its core changes and tests, and rebuild the
rest to this contract.

| From the prototype                                  | In step 1                                               |
| --------------------------------------------------- | ------------------------------------------------------- |
| `job-runtime/decisions.ts` (107 lines)              | Adapt to §5.1, including retries of the save itself                                                    |
| Changes to `actions.ts`, `types.ts`, `authority.ts`, `engine.ts`, `plan-rules.ts` | Keep, and finish what its report lists (§5) |
| The two-line moves to `reopenAction` in `jobs/agent-bridge.ts` and `intentKeyOf` in `jobs/gmail-actions.ts` | Keep. They change no behavior |
| Migrations `0326` and `0327`                        | Do not copy. Generate again from `schema.ts` with `pnpm db:generate` |
| `jobs/agent-run.ts` (311 lines): the loop, with a scripted model | Rebuild as `agents/run.ts`, the server side of §5.1. The model moves to the agent role |
| `test/db/agent-crash-recovery.test.ts` and its worker helper | Keep as the base of §11                        |
| The nullable program columns on `job_plan_versions` | Keep until step 5                                       |

The agent path does not pass through `jobs/agent-bridge.ts`, plan
compilation, previews, the runner's `main()` or `agent-runtime/job-tasks.ts`.
Do not edit them beyond the prototype's two moves above. `family-fence.ts`
is not applied to agents.

**Keep the two apart.** `JobEngine.claim` takes any due job of a
workspace today. Give it a filter on the plan's kind, so the Jobs worker
never claims an assignment and `worker/agents.ts` never claims a job. Jobs'
lists, operations and MCP tools leave out plans of kind `agent`.

## 4. Data model

Agents use today's tables until step 5 renames them. Code outside
`job-runtime` reads and writes them through the core's functions and uses
the new names.

| Concept      | Table today             | Step 1 change                                                    |
| ------------ | ----------------------- | ---------------------------------------------------------------- |
| Agent        | `job_plans`             | A new `kind`, `agent`. `status` holds draft, on, paused and archived (§4.2)  |
| Version      | `job_plan_versions`     | `definition` (§4.1) in place of a program. A check allows one or the other, never both |
| Assignment   | `jobs`                  | `focus_record_id` holds `about`. `input` holds the goal and added instructions. `notes` holds `{ text }` |
| Event        | `job_inbox`             | New kinds (§7)                                                   |
| Receipt      | `job_delivery_receipts` | None                                                             |
| Run          | `job_runs`              | `model_answers`, counted across attempts                         |
| Decision     | `job_decisions`, new    | One row per model answer: `run_id`, `number`, `message`, `ending`, `inbox_seq` |
| Action       | `job_actions`           | `decision_id` and `position` for a call, `parent_id` and `step` for a step inside a function, `targets`. A new kind, `function` |
| Wake-up      | `job_wakeups`, new      | `job_id`, `at`, `reason`, `cancelled_at`, `fired_at`             |
| Watch        | `job_watches`, new      | `job_id`, `record_id`, `condition`, `seen_change_id`, `reason`, `cancelled_at`, `fired_at` |
| Address      | `job_threads`           | None in step 1                                                   |
| Question     | `job_questions`         | None                                                             |

**Model spend.** The core does not count it today. Add `model_usd` to
`job_runs` and add to it in the transaction that saves each decision, from
the token counts the agent role reports and the model proxy's prices.
Charge once per saved answer, recovered answers included. When an
assignment's runs sum past `limits.modelUsd`, the saved calls are finished,
then one answer is reserved on the assignment for handover. It counts in
the run's limit. Ask opens a member question and finish saves the outcome.
A failed handover expires with model_budget in the recipient's attention list.
The member clears the notice with stop_assignment after taking over. An ask
keeps its question and unread deliveries until the budget is raised or the work ends.
An answer lost before it was saved can cost money that is not
counted.

Rules the schema and the core must hold, each with a test (§11):

- One open run per assignment. One live assignment per agent and `about`
  record, when the start asks for that. One live owner per address. All
  three exist today.
- A model answer's calls **are** action rows. There is one log.
- `jobs.timer_at` becomes derived: the earliest pending wake-up. The
  existing scan and index keep working. A due wake-up is delivered through
  `routeJobDelivery` with its row ID as the source ID, so the receipt
  removes duplicates.
- Every tool call is an action row, reads included. Save the result the
  model sees. Commit a local write and its action result together so a
  crash cannot repeat the write.

Assignment states are today's job states: `running`, `waiting`,
`needs_you`, `done`, `stopped`, `expired`. A live assignment with a failing
run keeps its state and carries the error in `state_reason`.

### 4.1 The definition

```ts
// packages/shared/src/agents.ts. Illustrative; the schema is zod, strict.
type AgentDefinition = {
  instructions: string;                 // up to 200,000 characters, as playbooks today
  tools: string[];                      // names from the catalog of §6
  channels: { email?: { provider: 'resend_inbox'; accountId: string } };  // a mailbox of an installed mail extension
  limits: { days: number; runs: number; sends: number; modelUsd: number };
  stop?: { objectTypeId: string; filter: RecordFilter };  // on the `about` record; ends the assignment
  sendGapHours?: number;                // between proactive sends
  model?: string;                       // default: the workspace agent's model
};
```

`stop` and `sendGapHours` have the shape of `jobPlanRules` today
(`stopWhen`, `sendGapHours`), because the core checks them from there. The
gap is in whole hours for the same reason. The agent's name and description
are not in the definition. They are sent beside it (§9).

**One optional workspace inbox.** A workspace admin enables the
[Resend Inbox extension](extensions-resend-inbox.md) and chooses the address.
An Editor can then name that installation in the agent version. An agent
without email needs no inbox. Creating a workspace or agent provisions nothing.

The extension already owns provisioning, inbound sync and sending. The
adapter maps `email_send` and `email_reply` to `inbox_send_email` and
`inbox_reply`. Step 1 excludes personal Gmail accounts. A reconnect can
allocate a new connection ID, and the same member can connect a different
Google account. Supporting that later requires a stable mailbox identity
across sending, import and thread routing. Existing Jobs retain Gmail.

`code` and `triggers` join this type in step 2 and `channels.whatsapp` and
`channels.phone` in step 3. Leave room, add nothing now.

### 4.2 What the core asks of an agent

The core was built for approved plans. It reads the columns below on every
claim and every write, so an agent must fill them. The prototype's test
inserts them by hand, because no service creates an agent yet.

| The core reads                                   | For an agent                                                    |
| ------------------------------------------------ | --------------------------------------------------------------- |
| `job_plans.kind`, checked `shared` or `one_off`  | Add `agent`. Where the core branches on `shared`, an agent takes that side: a live assignment moves to the active version at its next run, and five assignments failing in a row pause the agent |
| `job_plans.status`: `draft`, `active`, `paused`, `archived` | Draft, on (`active`), paused, archived. See States below |
| The version's `name` and `description`           | The agent's name and description                                |
| The version's `limits`: `maxDays`, `maxRuns`, `maxSends`, `runSeconds` | From `limits`. `runSeconds` is the core's default |
| The version's `rules`: `stopWhen`, `sendGapHours` | From `stop` and `sendGapHours`                                 |
| The version's `approved_at` and `approved_by`    | Stamped when the version is saved, with the actor who saved it. The core runs only an approved version, and there is no approval step |
| The version's `grant_ceiling` and `jobs.authority` | Built by the server, never sent by a caller. See Authority below  |
| The actor of a write                             | `{ type: 'agent', id: <assignment ID>, name: <the agent's name> }`. The core expects the assignment's ID there, as it does a job's today |

**Authority.** At start the server writes `jobs.authority`. The principal
and the question recipient are the member who started the assignment, or
the member whose agent did. Scopes are read and write. `tools` and
`accounts` hold the mailbox's send tools and the definition's account. For a
plan of kind `agent`, `checkOperation` does not look for a grant per
object type: the member's scopes and the definition's tool list decide. A
version change builds the authority again and asks for no member approval
(`needsMemberApproval` is not applied).

**Whose mailbox.** Every assignment inherits its version's workspace
inbox. Resolve that installation and its send tools at each claim, including
retries of a pinned version. Recheck access at dispatch. A disabled inbox
does not fall back to another sender. Keep existing threads with their
original installation.

**States.** A new agent is `draft` until it is first turned on. On is
`active` and paused is `paused`. There is no reversible "off": archiving
stops the live assignments and cannot be undone. §9's state operation
takes `on`, `paused` and `archived`.

## 5. The run

```text
worker: claim ──► agent role: load ──► model step ──► save step ──► carry out calls ──► … ──► ending ──► settle
                       ▲                    │               (one transaction)                      (one transaction)
                       └── new events between steps ◄───────┘
```

### 5.1 Sequence

1. **Claim.** The worker (or the Lambda entry) calls the core's claim for
   one assignment. It takes the lease, opens or re-opens the run, pins the
   run to the active version and marks the waiting events with the run.
   Events from a person are claimed before others, under the workspace
   limit on live runs, as today.
2. **Load.** The agent role asks the server for the run: the prompt parts
   of §8, the tool list, the limits left, and any steps already saved for
   this run.
3. **Model step.** Mastra asks the model once.
4. **Save the decision.** Before any tool in the answer runs, the role
   sends the answer to the server. In one transaction the server resolves
   each call's account and targets, stores the decision with the last
   event the model had read, and reserves one action row per tool call.
   Key the save by run ID and answer number within the run. Retrying a
   lost response returns the same action IDs without charging twice.
   Limits and the send charge are settled here. A call that cannot be
   reserved keeps its place as failed. The server returns the action IDs.
5. **Carry out.** For each call, in order, the role asks the server to
   carry it out by action ID. The server checks the lease, the stop rule
   and the channel again, because a saved send may go out in a later run,
   then dispatches through the action log as Jobs does: submit, resolve.
6. **Between steps** the server claims new inbox rows for this run under
   the assignment lock. Return all claimed events after the role's last
   sequence, in order, including on a retried read. The role adds them to
   the next step and sends back the last sequence shown to the model.
7. **Ending.** `wait`, `ask` and `finish` are tools (§6.2), saved with the
   decision they came in. Only the latest decision can end the run,
   and only if every other call in that answer succeeded and no event
   arrived after the one the decision had read. Otherwise the model is
   asked again. A valid ending stops the loop.
8. **Settle.** One transaction: the ending, the handled events, the notes,
   usage, `next_run_at`, and the lease released. If events arrived that no
   step read, the assignment is due again at once. This is the core's
   `settle`. The server builds its report from the ending tool's input:
   the ending, `{ text }` from the last successful `notes_update` including
   recovered decisions (or the previous notes), and `note`, `question` or
   `outcome` as the log line. Map `ask.to` to the question recipient at
   settlement. Skip Jobs' automatic check-for-answer timer and derive
   `timer_at` from wake-ups even on `ask`.

A model turn that stops without a tool call, or a run that reaches its
step or time limit without an ending, fails with `run_no_ending`. A run
takes 100 answers, counted across attempts, and the model is told when three
are left. Three failed attempts flag the assignment. It stays live.

The core's limit of 100 effects per run applies to new write and send calls,
counted across attempts. Reads, endings and the replay of saved actions use
none of it. Past it a call returns `limit_reached`.

### 5.2 Identity of an action

- A model tool call: `["call", <action ID>]`. The server creates the ID
  when it saves the decision. The model's own tool-call ID is stored and
  never used as identity: providers reuse them.
- A step inside a function (step 2): `["step", <the call's action ID>, <name>]`.
  The code must name every step. A position is not a name: a branch that
  adds a step before it would shift the rest.
- Neither holds a run or a lease, so both survive a new run ID.
- A repeated request under an existing key returns the saved action. A
  different request under the same key is `intent_conflict`, an error on
  the assignment. The request hash leaves out the account binding, so
  reconnecting an account does not turn a finished step into a conflict.
- Only an agent's run may use these two identities. Plan code cannot.

### 5.3 Recovery

Before asking the model, a run continues its own saved decisions, and those of runs that failed
since the assignment last settled (`failedRuns` computes this today). It
does not ask the model for them again, and it runs on the version those
decisions were made for. Defer moving to a newer version until the first
run with no decisions to recover.

| State of a saved call         | What the new worker does                                              |
| ----------------------------- | --------------------------------------------------------------------- |
| Finished                      | Uses the saved result                                                 |
| Reserved, never dispatched    | Carries it out now                                                    |
| Dispatched, result unknown    | Use a receipt or provider lookup. Retry only if the provider deduplicates the original key, using that same key. Otherwise a missing result stays `unknown` |

**The hold.** Within the assignment, check again at dispatch. While a send
is `unknown`, every send to the same person
is refused with `effect_unresolved`, on any channel, in this run and later
ones, however the model words it. "The same person" is the record the
address belongs to, and the address itself when no record owns it. The
server derives these targets when it saves the decision. The model never
supplies them. The unknown action is listed in the open items of every run.

It is resolved by a receipt arriving later, by a member, or by the agent
through `action_resolve` after it checked (§6.2). A member can also drop a
stuck call, and its finished steps stay in the log. Only the transition
out of `unknown` delivers a `resolved` event, keyed by action ID in the
same transaction. It wakes a live assignment once.

A worker that dies between the grant and the request leaves `unknown`
though nothing was sent. That is the safe side, and a person or a receipt
settles it.

A lease has a fencing number. Every write of a run carries it, and a write
from a worker that lost the lease is refused with `stale_lease`.

Each provider adapter is split in two: *resolve* (account, recipients,
targets), which runs when the decision is saved, and *dispatch*, which
runs from a reserved row. Each declares whether it can look a request up
and whether it recognizes a repeated key.

### 5.4 The Mastra hooks

Use Mastra for the loop only. Checked against `@mastra/core` 1.91.0 on
2026-12-30:

| Need                                   | Hook                                                                 |
| -------------------------------------- | -------------------------------------------------------------------- |
| Save the step before any tool runs     | `processOutputStep` on an output processor. It gets the step's tool calls and runs before local tools. Do not use `onStepFinish`: it can fire after the next step has started |
| Carry out a call by action ID, or return a saved result | `hooks.beforeToolCall`, returning `{ proceed: false, output }`, or the tool's own `execute` calling the server |
| Add new events between steps           | `prepareStep` or `processInputStep`                                  |
| Stop on an ending                      | `stopWhen`                                                           |
| Stop on Pause, Stop or a lost lease    | The run's `abortSignal`                                              |

Mastra's durable agents are not used. They are in beta, keep a second copy
of the run in Mastra's own tables outside our transaction, and their docs
say a tool call whose result is not in the snapshot runs again after a
crash. Do not create Mastra's workflow tables.

### 5.5 For step 2, decided now

The experiment's fifth case exposed four rules for functions. They are
built in step 2 and fixed here so step 1 leaves room:

- One open call per function and assignment. A second call of a function
  that has not finished continues the first, so finished steps are not
  repeated.
- After a step comes back unknown, the runtime refuses every later step of
  that call itself. Code that catches the error cannot go on.
- Reads made through `ctx` are saved as steps, so a function that finds a
  free slot and then books it sees the same slot on a second run.
- A function that finishes on a later wake reports its result to the model
  as an event, because its decision is already settled history.

## 6. Tools

### 6.1 The catalog in step 1

An agent's definition lists tool names. Step 1 offers:

| Tool                | Does                                                    | Effect class |
| ------------------- | ------------------------------------------------------- | ------------ |
| `search`, `query_records`, `get_context`, `get_timeline` | Read the workspace, as the MCP tools of the same names | read |
| `describe_schema`   | The fields, value formats and options of the record types named in `objects`. Every agent has it, listed or not; a phone call only when `channels.phone.tools` names it | read |
| `upsert_record`, `remember`, `log_event`, `link_event` | Write, each with an undo, with the agent as the actor | write   |
| `email_send`        | Start a thread from the agent's account                 | send         |
| `email_reply`       | Reply in a thread the assignment owns                   | send         |

Read and write tools call the same operations the MCP tools do, so the
same validation and permissions apply. Extension tools join in step 2.
Every write records the actor as the agent, with the assignment and run as
its source.

`link_event` adds participants and `about` records to a logged event by its
ID, through the operation behind `POST /v1/events/:id/links`. `log_event`
finds an event only by channel and external ID, and an imported event may have
none. Repeating a link adds nothing.

The system prompt names the workspace's record types and nothing more about
them. Their fields can be many and change, so the agent reads the types it
needs with `describe_schema`, which is always current. The names change only
with the schema, so the cached prefix stays the same from run to run.

`email_send` takes one address in `to`, a subject, text and optional HTML.
`email_reply` takes plain text and `replyTo`: the email's event ID, or the
reply reference its text shows. The inbox
determines the recipient and keeps the subject. Check thread ownership at
reservation. Another live owner's thread returns `address_owned` with the
owner's ID and goal. New mail is tracked by message ID until the thread is
known. An address is an installation and thread ID. Two threads to one
recipient are distinct.

### 6.2 The assignment tools

Every agent has these. They are not listed in the definition.

| Tool               | Input                                              | Result                                   |
| ------------------ | -------------------------------------------------- | ---------------------------------------- |
| `notes_update`     | `{ notes: string }`, the whole text, up to 20,000 characters | `{ saved: true }`              |
| `wakeup_set`       | `{ at: timestamp } or { inMinutes: number }`, `reason` | `{ id, at }`                         |
| `wakeup_cancel`    | `{ id }`                                           | `{ cancelled: true }`                    |
| `watch_set`        | `{ recordId, condition?: RecordFilter, reason }`   | `{ id }`, or `{ fired: true, change }` when it already happened |
| `watch_cancel`     | `{ id }`                                           | `{ cancelled: true }`                    |
| `history_read`     | `{ before?: cursor, kinds?: [...], limit?: number, tools?: [...] }` | Older events, messages and actions of this assignment |
| `assignment_message` | `{ assignmentId, text }`, same agent only        | `{ delivered: true }`                    |
| `action_resolve`   | `{ actionId, outcome: 'done' or 'not_done', evidence }`, for an `unknown` action | `{ resolved: true }`    |
| `wait`             | `{ for: 'wakeup' or 'watch' or 'reply' or 'answer' or 'routine', note }` | Ends the run         |
| `ask`              | `{ question, options?, to?: memberId }`            | Ends the run                             |
| `finish`           | `{ outcome }`                                      | Ends the run                             |

Rules:

- `watch_set` with no condition fires on any change to the record. It
  compares with the last change the run was shown for that record and
  fires at once if a newer one exists. `watch_set` and that check are one
  transaction. The context builder and the read tools save, on the run,
  the latest change of each record they return. For a record the run was
  never shown, the watch starts from its latest change.
  With a condition, fire immediately if the current record matches.
  An immediate result leaves no pending watch. Serialize registration
  with record changes. In the record write transaction, alongside
  `captureJobTransitions`, mark each matching pending watch fired and
  deliver `watch` through `routeJobDelivery` keyed by watch ID. Skip
  the writing assignment's own watches.
- `wait` is refused with `wait_without_wake` unless what it names exists: a
  pending wake-up, a pending watch, an owned address, an open question, or a
  routine that is still due (step 2 §7).
- `finish` cancels pending wake-ups and watches, closes open questions and
  releases the assignment's addresses.
- An ending is refused with `unread_events` when events arrived after the
  last one its decision had read. The role loads them and the loop
  continues.
- `ask` without `to` goes to the member who started the assignment.

### 6.3 Errors a tool returns

A refused call returns `{ error: { code, message, fix } }` to the model and
the loop goes on. Codes in step 1: `address_owned`, `limit_reached`
(with which limit), `stopped`, `send_gap` (with the time it opens),
`intent_conflict`, `effect_unresolved` (a send is
held by an unresolved one), `wait_without_wake`, `unread_events`,
`invalid_input`.

A refusal of Retainer's own tools keeps its code and has `details` too, as
MCP gives them: for `invalid_values`, each field with what was wrong and the
allowed values or format. Details over 3,000 characters are cut, longest
lists first, and say so. Code gets them in the error's message.

The core's own codes are renamed where the tool returns them:
`job_thread_owned` to `address_owned`, `job_send_limit` to `limit_reached`
and `stop_rule` to `stopped`. `stale_lease` and `job_authority_lost` are
not tool errors. They end the run.
A disconnected bound mailbox fails admission with `job_authority_lost`,
as it does for Jobs.

## 7. Events and routing

| Kind       | From                                         | Payload                                  |
| ---------- | -------------------------------------------- | ---------------------------------------- |
| `start`    | A person or an agent starting the assignment | Goal, instructions, who                  |
| `message`  | An incoming email on an owned thread         | The event record's ID and the address    |
| `wakeup`   | A wake-up coming due                         | Its ID and reason                        |
| `watch`    | A watched record changing                    | The watch ID and the change ID           |
| `answer`   | A member answering a question                | The question ID and the answer           |
| `note`     | A member, or a member's agent, messaging the assignment | Text, who                     |
| `peer`     | Another assignment of the same agent         | Text, the sender's ID and goal           |
| `expiry`   | The assignment's last day                    | None. The agent gets one last run        |
| `resolved` | An unknown action getting its result         | The action ID and the result             |

An assignment's inbox rows use the kinds above. Jobs keep their existing kinds.

Routing an incoming email, in one transaction with its receipt. Today
`sources/job-messages.ts` finds a thread's owner for any threaded source,
including the workspace Resend inbox.

1. A live assignment owns the thread: append a `message` event.
2. Nobody owns it: step 1 has no incoming trigger, so the message is kept
   as a conversation and no run starts.

An incoming email on a Jobs thread still follows today's Jobs path.
A repeated delivery is recognized by its receipt and changes nothing. An
assignment's own sends and writes never wake it.

## 8. The context builder

`agents/context.ts` builds the prompt on the server. The agent role does
not read the database. Parts, in order:

1. The instructions, the default instructions of §8.1 and the tool list.
2. The assignment: goal, the name and ID of the `about` record, added
   instructions, notes, the last ending.
3. Open items: open questions and answers, pending wake-ups and watches,
   unknown actions, and other live assignments of this agent linked to the
   same person.
4. Records: `get_context` for the `about` record, and for the record that
   owns each address.
5. (Step 2: what the `context` function returns.)
6. The conversation on the owned addresses, oldest first.
7. The new events, and the current time in the workspace's time zone.

Part 6 reads the synced messages on the owned threads and adds the
assignment's finished sends that the sync has not written yet, from the
action log. Messages are de-duplicated by mailbox and provider message ID.
`history_read` reads the same conversation.

Starting sizes, to tune later: 60,000 tokens for parts 2 to 7, of which the
conversation may take 30,000. At the start of a run over that share, ask
the pinned model without tools to combine the saved summary with the oldest
messages, aiming to leave 15,000 tokens verbatim. Keep the newest message and
all emails arriving as events in this run out of the summary, even when
they exceed this target. Save the summary on the
assignment with its timestamp, message count and a digest of that prefix.
Only reuse it on a matching prefix so late imports are included. This first
answer and its charge commit with the summary under the run lease. On failure
keep the last valid summary and continue. A request interrupted before
usage arrives counts its estimated input (four characters per token).
Limit the summary input to 60,000 estimated tokens per run. Mark a single
oversized message as partial and keep the original in history. If still over budget or part 6
exceeds the space remaining in the whole prompt, drop the oldest raw messages
first, then linked records in part 4. Say what was dropped and point to
`history_read` for messages and `get_context` for records when enabled.
Parts 2, 3 and 7 are never cut.
Mark part 1 as the cached prefix.

### 8.1 Default instructions

A short fixed text, the same for every agent, placed after the builder's
instructions. It says: end every run with `wait`, `ask` or `finish`; write
promises and what members said into the notes before ending, but do not
copy the builder's instructions there, because a new version replaces them;
a `note` is a member's word and a `message` is the customer's; check the open
items first; do not repeat a send marked unknown. Keep it under 1,500
characters.

## 9. Operations

REST under `/agents`, with matching SDK methods. All take the actor from
the credential and return names beside IDs.

| Operation               | REST                                              |
| ----------------------- | ------------------------------------------------- |
| List and read agents    | `GET /agents`, `GET /agents/:id` (with the active definition) |
| Create an agent         | `POST /agents` with `name`, `description?`, `definition` |
| Save a new version      | `POST /agents/:id/versions` with `name?`, `description?`, `definition` (returns an undo) |
| Turn on, pause, archive | `POST /agents/:id/state`                          |
| Start an assignment     | `POST /agents/:id/assignments` with `goal`, `instructions?`, `about?: recordId`, `key?: 'record'`, `idempotencyKey` |
| Message the agent or an assignment | `POST /agents/:id/messages`, `POST /assignments/:id/messages`, each with `text` and `idempotencyKey` |
| Read assignments        | `GET /agents/:id/assignments`, `GET /assignments/:id` |
| Read runs and actions   | `GET /assignments/:id/runs`, `GET /assignments/:id/actions` |
| Answer a question       | `POST /assignments/:id/questions/:qid/answer` with `{ text }` or `{ option }` |
| Resolve or drop an unknown action | `POST /assignments/:id/actions/:aid/resolve` |
| Stop an assignment      | `POST /assignments/:id/stop`                      |

The assignment detail includes its conversationSummary, notes, open items (§8), question IDs,
options and recipients, so a caller can answer without reading the database.

`key: 'record'` needs `about` and keeps one live assignment per agent and
record: a second start returns the live one. Without it every start makes
a new assignment. A message to the agent starts an assignment with the
message as its goal.
States and errors are kinds and codes with the actions allowed next
([structured data](automation-structured-data.md)).

Who may do what follows today's rule for Jobs: an Editor may create, start
and stop; trust given to a member's agent at connect covers the same
([agent trust](agent-trust.md)). No approval step is added.

## 10. Running it

- **Self-hosted.** The worker ticks as it does for jobs: find assignments
  with `next_run_at` due, claim, hand the run to the agent role.
- **Hosted.** `lambda/agents.ts` is called for one assignment when an
  event is appended, and by a schedule for wake-ups, expiry, retries and lost leases. The agent role's
  Lambda runs the loop.
- Pause stops new runs and new dispatches and keeps the inbox. Stop ends
  the assignment at once and aborts a run in progress.

## 11. Tests

Integration tests run on real Postgres, one fresh database per file, with
a scripted model and a fake email provider that records what it accepted.
The send, reply, address and recovery tests run once per adapter.

| Guarantee                                   | Test                                                              |
| ------------------------------------------- | ----------------------------------------------------------------- |
| The five crash cases                        | The prototype's 14 tests, kept green: each worker is its own process, killed with `SIGKILL` at a named boundary |
| The stop rule at dispatch                   | A send saved in one run is not dispatched in a later one after the stop rule matched. The experiment did not cover this |
| Lost save response | Retry the same answer after commit. Same action IDs, one charge and one model answer counted |
| Events between steps | An email arrives after claim. Step two sees it, settles and leaves no duplicate run due |
| A stale ending                              | A decision saved with `finish` is recovered by a run that also holds a new message. The ending is ignored |
| An ending beside a failed call              | A call in the same answer fails. The ending does not stand and the model is asked again |
| The hold across email addresses and wording        | With an `unknown` email to a person, a reworded email and a send to another address of the same record are both refused |
| One run per assignment                      | Two workers claim the same assignment at once. One wins           |
| One live assignment per record              | Two starts with `key: 'record'` at once return the same assignment |
| One owner per address                       | Two assignments send to one thread at once. One gets `address_owned` |
| No ending over unread input                 | An event is appended between the last step and the ending. The run continues or the assignment is due again |
| A watch never misses                        | The record changes between the load and `watch_set`. The watch fires at once. Race a write with registration and verify one immediate result or one event, never both |
| A wake-up and a watch on one wait           | Either wakes the run. The other can be cancelled. A left-over wake-up ends in one short run |
| No duplicate event                          | The same provider delivery twice appends one event                |
| A stale worker cannot act                   | A worker whose lease expired tries to dispatch and to settle. Both are refused |
| Limits                                      | Runs and days enforce the final run. A send over budget returns `limit_reached` without dispatch. Check model spend separately |
| Stop and Pause                              | Stop during a run aborts it and nothing more is dispatched. Pause keeps the inbox |
| Messaging                                   | A message with a repeated key is delivered once. A peer message wakes the other assignment |
| Continuity                                  | A standing instruction written to notes in run 1 is in the prompt of a run simulated 90 days later, past the conversation limit |

Unit tests cover the context builder's order and cutting, ending
validation, and `next_run_at`.

One end-to-end scenario, with a scripted model: start an assignment about
a person, the agent sends an email and waits for a reply with a wake-up in
three days, the reply arrives, the agent writes a field, asks a member a
question, the member answers, the agent finishes. Assert the records, the
conversation, the action log and that the wake-up was cancelled.

## 12. Done means

- Every test of §11 is green, and `pnpm lint`, `pnpm typecheck` and
  `pnpm test` pass.
- The end-to-end scenario also passes once against a real model and a real
  mailbox in a local workspace, and the pull request shows the run.
- With `RETAINER_AGENTS` off, nothing in the product changes.
- The Jobs tests the experiment ran still pass, and so does the full suite.
- The pull request lists what changed in `job-runtime` and what step 5
  will delete and rename.

### The run on a real mailbox

Run three times on 2026-12-30 with `test/db/agents-mailbox-live.test.ts`: a
Resend inbox, Claude Sonnet 5.6, and an MCP client that built the agent. The
person who replied was another address on the mailbox's own domain, and the
reply was a real email. Each time run 1 sent the email and waited, the minute
poll imported the reply, and run 2 answered in the thread and finished.
In the first two runs the first `email_reply` was refused and the agent then
corrected it. The second run recorded why: the `replyTo` it passed was not the
email's event ID. The email's text opens with a `Reply reference`, which is
another ID. The event now says which one to use, and the third run had no
failed call.

| Observed                                  | Resend inbox                                      |
| ----------------------------------------- | ------------------------------------------------- |
| The same request again with the same key  | `200` with the first email's ID, and no second email, for a new email and for a reply |
| Finding a send without its answer         | A new email: yes. The draft still answers after it was sent, and its `email_id` is the sent email. A reply has no draft, so no |

The adapter still says no to both, which is safe: a lost send stays `unknown`.
To use the lookup, the extension would have to save the draft's ID before it
sends. The keys were repeated within about a minute, not after hours.

### The live tests on the hosted service

Run on 2026-12-30 in the Clinic Demo workspace, on its real mailbox, with
Claude Sonnet 5.6. Agents were built and followed with the CLI and the `agents`
guide only. The people who replied were test addresses on the mailbox's domain.

There were two rounds, with 14 assignments. The first led to #564. The second ran after #564 was
deployed, and every scenario below passed. It showed a slow mailbox import,
fixed in #565. **No live round was run after #565**, to stay inside Resend's
free daily limit of 100 emails, so nothing here is confirmed live with that
change.

| Scenario | Seen after #564 |
| -------- | --------------- |
| Main path | Email, reply, question to a member, answer, record updated, finished, in 4 runs |
| Scheduled wake-up | Ran 12 seconds after a reminder was due |
| Watch | Fired on a person's edit in the web app and on another writer's edit. The agent's own write did not fire it |
| Control | A message mid-task, pause with a reply waiting, resume and stop all worked. A reply after the stop was ignored |
| Versions | A new version, and then a restored one, applied from the next run of a live assignment |
| Replies during a run | Two arrived in one run, and that run answered both |
| Several at once | Four assignments started within a second, each with its own first email |
| Limits | At the send limit it asked the member and said what was left. The run limit (first round) gave a last run that handed over. The cost limit (first round) ended without a last run |

| Measure | Result |
| ------- | ------ |
| A start or a message to the run's start | About 1 second. About 10 before #564 |
| A run | 7 to 37 seconds |
| A reply sent to the agent's answer | About 2.5 minutes with eight busy conversations, before #565. 60 to 105 seconds of it was the import |
| A reply imported to the agent's answer (first round) | 39 to 68 seconds, mostly the wait for the minute schedule |
| Cost of one assignment | $0.06 to $0.15 for a normal one, $0.27 to $0.46 for the stress cases |

What this teaches the next steps:

- **The flag is on in production.** Whatever merges behind `RETAINER_AGENTS`
  is live on the hosted service at the next deploy. Step 2 was written for a
  flag that is off, so its hosted setup has to ship first, or it needs a
  switch of its own.
- **Whatever delivers an event must wake the agent.** An import only leaves the
  run due, and the schedule finds it up to a minute later. Email can bear
  that. WhatsApp cannot. On Lambda the wake must be awaited before the answer,
  because the process freezes after it.
- **An ID the model can see is an ID it will use.** `email_reply` failed while
  the email's text showed another ID. Accept what is shown, or show one.
- **Tell the agent its limits.** A limit it cannot see ends a run in the middle
  of the work.
- **Notes outlive versions.** A rule copied into the notes stays after the
  version that had it is gone.
- **Live tests share a mailbox and a daily email limit.** Two sessions testing
  at once slowed each other's replies and passed the limit.

## 13. Left to the implementer

- Column types, indexes and check constraints, following `jobs` and
  `job_actions`.
- How the worker hands a run to the agent role, and how the role
  authenticates to the server for it. Follow agent tasks: a route beside
  `POST /tasks/:id/run` in `packages/agent/src/app.ts`, reached through
  `RETAINER_AGENT_UPSTREAM` or `RETAINER_AGENT_FUNCTION`, with the
  Assistant's runtime token.
- What an agent's version writes in the plan-era columns it has no use
  for (`goal`, `completion_criteria`, `input_schema`).
- How the sizes of §8 are counted. An estimate from characters is enough.
- Whether a decision stores the model's answer whole or only its text.
- How much of a read to return. Save exactly that much for replay.
- The exact wording of the default instructions.

Ask before changing anything in §2, §4's rules, §5.2, §5.3, §5.5 or §6.2.

## Assignment tools and recovery

The model worker renews a two-minute lease every 30 seconds, including while waiting on the provider or code. Renewal checks the same run and fence and a live lease. It cannot extend the 840-second attempt plus 15 seconds to report. Recovery increments the fence and reuses saved decisions. Provider search and fetch are reads in tests too. They stay in the model conversation and their bounded evidence is saved with the answer for recovery. Each search costs $0.01 plus tokens, each fetch just tokens. Each tool has ten uses per answer.

One upsert_records action spends one write. Each successful item saves its prefix with the record under the action fence. A retry skips that prefix. Tests roll back each item and show the proposed batch.
