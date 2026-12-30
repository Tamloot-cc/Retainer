# Agents, rebuilt: the build contract for step 1

**Status** · Draft, 2026-12-30. It is the contract a coding agent builds
step 1 from. The design, and the reasons for it, are in
[Agents, rebuilt](agents-rebuild.md). Where the two differ, this file wins
for step 1 and the design is corrected. §5 waits for the results of the
[crash experiment](persistent-agents-evaluation.md).

Step 1 is "the loop": one agent, working one assignment over email, that
survives a crash and a month of waiting. Steps 2 to 5 get their own
contracts after this one lands.

## 1. Scope

| In step 1                                                        | Not in step 1                                   |
| ---------------------------------------------------------------- | ----------------------------------------------- |
| Agent definitions and versions: instructions, tools, limits, one email account | The code file: tools, routines, `context` (step 2) |
| Assignments, with and without an `about` record                  | Record and schedule triggers (step 2)           |
| Events, the inbox, routing an email reply by address             | WhatsApp, the chat pause, voice (step 3)        |
| The run: claim, context, model loop, ending, settlement          | MCP tools, the CLI, the guide, screens (step 4) |
| The saved decision and recovery after a crash                    | Moving the clinic, deleting Jobs (step 5)       |
| The assignment tools: notes, wake-ups, watches, history, messages | Summaries of long conversations, reports, the fence |
| Starting an assignment by hand, messaging it, pausing, stopping  | A test run that holds sends back (step 4)       |
| REST and SDK operations for all of the above                     |                                                 |

Everything ships behind `RETAINER_AGENTS`, off by default, in one pull
request. Today's Jobs, Automations and voice agents keep working and are
not edited, except where §3 says a shared file is extended.

## 2. Decisions already made

1. **Names.** Agent, assignment, run, routine, event, action. They are the
   table, route and tool names.
2. **New tables and folders, beside today's.** Nothing is renamed in place.
   The old ones are deleted in step 5. There is no migration of data.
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
| Foundation | `packages/server/src/assignment-runtime` | Claim and lease, settlement, the inbox, receipts, addresses, the action log, wake-ups, watches |
| Admin      | `packages/server/src/agents`          | Definitions and versions, starting and stopping, the context builder, tool dispatch, the operations |
| Interfaces | `api/routes/agents.ts`, `worker/agents.ts`, `lambda/agents.ts` | REST, the worker that starts runs, the Lambda entry |
| Shared     | `packages/shared/src/agents.ts`       | Schemas for definitions, events, endings, tool inputs    |
| Agent role | `packages/agent/src/assignment.ts`    | One run of the loop, with the hooks of §5                |

Add both server folders to `scripts/check-layers.mjs`. The workspace
Assistant already uses `agent-runtime`, `agent-sessions` and the route
`/agent`. They are a different feature and are not touched: keep the new
names plural or prefixed with `assignment` so the two never read alike.

**The runtime core is a copy, cut down.** `assignment-runtime` starts as a
copy of the parts of `job-runtime` that the design keeps, on the new
tables, with everything about plans removed. For the length of the build
two cores exist. This is the price of leaving the live clinic automation
untouched, and step 5 deletes the old one. If the crash experiment shows
the core can serve both without plans leaking in, share it instead and say
so in the pull request.

| From `job-runtime`                              | In `assignment-runtime`                                  |
| ----------------------------------------------- | -------------------------------------------------------- |
| `engine.ts`: claim, tick, validate ending, settle, fail | Kept. Plan and version approval checks go. The single timer becomes the wake-ups table |
| `actions.ts`: reserve, submit, resolve, thread claim, replacement | Kept. The intent key is formed as §5.2 says   |
| `delivery.ts`: receipts, inbox, routing, thread owner | Kept. Routing by plan becomes routing by agent    |
| `state.ts`, `types.ts`, `review.ts` (questions), `pause.ts` | Kept, renamed                              |
| `authority.ts`                                  | Reduced to: the agent is on, the account is connected, the limits and the stop rule hold |
| `family-fence.ts`, `plan-rules.ts`, `voice-pins.ts` | Not copied                                           |
| `calls.ts`, `inbound-calls.ts`, `whatsapp.ts`   | Not copied in step 1                                     |
| `cron.ts`, `schedule.ts`, `start-time.ts`       | Not copied in step 1 (step 2, for schedule triggers)     |

This table comes from reading each file's exports, not every line. Where a
file turns out to hold something else the design keeps, keep it.

Nothing from `jobs/` is copied except the dispatch of an email send and of
a record write, which move behind the tool dispatch of §6.

## 4. Data model

All tables are per workspace, under row-level security, as every table is.
Column lists give what matters, not every timestamp.

| Table                  | One row per                    | Key columns                                                                 |
| ---------------------- | ------------------------------ | --------------------------------------------------------------------------- |
| `agents`               | Agent                          | `name`, `state` (`on`, `paused`, `off`), `active_version_id`                |
| `agent_versions`       | Saved definition, never edited | `agent_id`, `number`, `definition` (json, §4.1), `created_by`               |
| `assignments`          | Assignment                     | `agent_id`, `about_record_id` (nullable), `goal`, `instructions`, `notes` (text), `state`, `state_reason`, `limits`, usage counters, `expires_at`, `next_run_at`, `urgent_at`, `started_by`, `outcome` |
| `assignment_events`    | Event in an inbox              | `assignment_id`, `seq`, `kind`, `payload`, `receipt_id`, `run_id`, `handled_at` |
| `assignment_receipts`  | Delivery from outside, for de-duplication | `agent_id`, `source_kind`, `source_id`, `request_hash`, `disposition` |
| `assignment_runs`      | Run                            | `assignment_id`, `number`, `version_id`, `state`, `attempt`, `lease_until`, `ending`, `failure_code` |
| `assignment_run_steps` | Model step of a run            | `run_id`, `number`, `response` (the model's message with its tool calls), `saved_at` |
| `assignment_actions`   | Tool call, or a step inside one | `assignment_id`, `run_id`, `step_number`, `call_index`, `parent_action_id`, `name`, `intent_key`, `request`, `request_hash`, `effect_class`, `status`, dispatch and provider columns as `job_actions` has, `result` |
| `assignment_wakeups`   | Pending wake-up                | `assignment_id`, `at`, `reason`, `cancelled_at`, `fired_at`                 |
| `assignment_watches`   | Pending watch                  | `assignment_id`, `record_id`, `condition`, `seen_change_id`, `cancelled_at`, `fired_at` |
| `assignment_addresses` | Owned address                  | `provider`, `account_id`, `address` (thread ID or phone), `assignment_id`   |
| `assignment_questions` | Question to a member           | `assignment_id`, `recipient_user_id`, `question`, `options`, `answer`, `closed_at` |

Rules the schema must hold, each with a test (§11):

- One open run per assignment.
- One live assignment per agent and `about` record, when the start asks for
  that (`key: 'record'`). A second start returns the first.
- One live owner per address. A finished assignment's address passes to the
  next one that writes there.
- `assignment_actions` is unique on (`assignment_id`, `intent_key`).
- `next_run_at` is derived: the earliest of an unhandled event, a pending
  wake-up and a retry time. Recompute it in the transaction that changes
  any of them.

Assignment states are today's job states: `running`, `waiting`,
`needs_you`, `done`, `stopped`, `expired`. A live assignment with a failing
run keeps its state and carries the error in `state_reason`, as jobs do.

### 4.1 The definition

```ts
// packages/shared/src/agents.ts. Illustrative; the schema is zod, strict.
type AgentDefinition = {
  instructions: string;                 // up to 200,000 characters, as playbooks today
  tools: string[];                      // names from the catalog of §6
  channels: { email?: { accountId: string } };
  limits: { days: number; runs: number; sends: number; modelUsd: number };
  stop?: RecordFilter;                  // on the `about` record; ends the assignment
  sendGapMinutes?: number;              // between proactive sends
  model?: string;                       // default: the workspace agent's model
};
```

`code` and `triggers` join this type in step 2 and `channels.whatsapp` and
`channels.phone` in step 3. Leave room, add nothing now.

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
4. **Save the step.** Before any tool in the response runs, the role sends
   the response to the server. In one transaction the server stores the
   step and one `assignment_actions` row per tool call, each `pending`, and
   returns their IDs.
5. **Carry out.** For each call, in order, the role asks the server to
   carry it out by action ID. The server checks the lease, the limits, the
   stop rule and the account, then dispatches through the action log as
   Jobs does: reserve, submit, resolve.
6. **Between steps** the role asks the server for events that arrived
   since the load and adds them to the next step's messages.
7. **Ending.** `wait`, `ask` and `finish` are tools (§6.2). The server
   validates the ending when it is called. A valid ending stops the loop.
8. **Settle.** One transaction: the ending, the handled events, the notes,
   usage, `next_run_at`, and the lease released. If events arrived that no
   step read, the assignment is due again at once.

A run that reaches its step or time limit without an ending fails with
`run_no_ending`. Three failed attempts flag the assignment; it stays live.

### 5.2 Identity of an action

- A model tool call: `intent_key = ['call', run_id, step_number, call_index]`.
  The server assigns the action ID. The model's own tool-call ID is stored
  and never used as identity: providers reuse them.
- A step inside a function (step 2): `['step', parent_action_id, name]`,
  where `name` is given by the code and is its position when none is given.
- A repeated request under an existing key returns the saved action. A
  different `request_hash` under the same key is `action_conflict`.

### 5.3 Recovery

A worker that claims a run with saved steps does not ask the model for
those steps again.

| State of a saved call         | What the new worker does                                              |
| ----------------------------- | --------------------------------------------------------------------- |
| Finished                      | Uses the saved result                                                 |
| Pending, never dispatched     | Carries it out now                                                    |
| Dispatched, result unknown, a read or a record write | Looks it up by action ID and finishes it         |
| Dispatched, result unknown, a send or a booking | Asks the provider by its idempotency key. If the provider cannot say, the action is `unknown`: the run gives the model that result, no other send to that address is dispatched until it is resolved, and it is listed in the open items of every later run |

Then the loop continues from the next model step. An `unknown` action is
resolved by a provider receipt arriving later, by a member, or by the agent
through `action_resolve` after it checked (§6.2).

A lease has a fencing number. Every write of a run carries it, and a write
from a worker that lost the lease is refused, as `job_actions` does today.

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

### 5.5 What the experiment may change

§5.1 to §5.3 are written before the
[crash experiment](persistent-agents-evaluation.md) reports. Its results
replace this section. If a case fails, fix the contract before building.

## 6. Tools

### 6.1 The catalog in step 1

An agent's definition lists tool names. Step 1 offers:

| Tool                | Does                                                    | Effect class |
| ------------------- | ------------------------------------------------------- | ------------ |
| `search`, `query_records`, `get_context`, `get_timeline` | Read the workspace, as the MCP tools of the same names | read |
| `upsert_record`, `remember`, `log_event` | Write, each with an undo, with the agent as the actor | write   |
| `email_send`        | Start a thread from the agent's account                 | send         |
| `email_reply`       | Reply in a thread the assignment owns                   | send         |

Read and write tools call the same operations the MCP tools do, so the
same validation and permissions apply. Extension tools join in step 2.
Every write records the actor as the agent, with the assignment and run as
its source.

A send claims the address for the assignment in the transaction that
reserves it. A send to an address another live assignment owns is refused
with `address_owned` and the owner's ID and goal.

### 6.2 The assignment tools

Every agent has these. They are not listed in the definition.

| Tool               | Input                                              | Result                                   |
| ------------------ | -------------------------------------------------- | ---------------------------------------- |
| `notes_update`     | `{ notes: string }`, the whole text, up to 20,000 characters | `{ saved: true }`              |
| `wakeup_set`       | `{ at: timestamp } or { inMinutes: number }`, `reason` | `{ id, at }`                         |
| `wakeup_cancel`    | `{ id }`                                           | `{ cancelled: true }`                    |
| `watch_set`        | `{ recordId, condition?: RecordFilter, reason }`   | `{ id }`, or `{ fired: true, change }` when it already happened |
| `watch_cancel`     | `{ id }`                                           | `{ cancelled: true }`                    |
| `history_read`     | `{ before?: cursor, kinds?: [...], limit?: number }` | Older events, messages and actions of this assignment |
| `assignment_message` | `{ assignmentId, text }`, same agent only        | `{ delivered: true }`                    |
| `action_resolve`   | `{ actionId, outcome: 'done' or 'not_done', evidence }` | `{ resolved: true }`                |
| `wait`             | `{ for: 'wakeup' or 'watch' or 'reply' or 'answer', note }` | Ends the run                    |
| `ask`              | `{ question, options?, to?: memberId }`            | Ends the run                             |
| `finish`           | `{ outcome }`                                      | Ends the run                             |

Rules:

- `watch_set` with no condition fires on any change to the record. It
  compares with the last change the run was shown for that record and
  fires at once if a newer one exists. `watch_set` and that check are one
  transaction.
- `wait` is refused with `wait_without_wake` unless what it names exists: a
  pending wake-up, a pending watch, an owned address, or an open question.
- `finish` cancels pending wake-ups and watches, closes open questions and
  releases the assignment's addresses.
- An ending is refused with `unread_events` when events arrived that the
  model has not been shown. The role loads them and the loop continues.
- `ask` without `to` goes to the member who started the assignment.

### 6.3 Errors a tool returns

A refused call returns `{ error: { code, message, fix } }` to the model and
the loop goes on. Codes in step 1: `address_owned`, `limit_reached`
(with which limit), `stopped`, `send_gap` (with the time it opens),
`account_disconnected`, `action_conflict`, `action_unknown` (a send is
blocked by an unresolved one), `wait_without_wake`, `unread_events`,
`invalid_input`.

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

Routing an incoming email, in one transaction with its receipt:

1. A live assignment owns the thread: append a `message` event.
2. Nobody owns it: step 1 has no incoming trigger, so the message is kept
   as a conversation and no run starts.

A repeated delivery is recognized by its receipt and changes nothing. An
assignment's own sends and writes never wake it.

## 8. The context builder

`agents/context.ts` builds the prompt on the server. The agent role does
not read the database. Parts, in order:

1. The instructions, the default instructions of §8.1 and the tool list.
2. The assignment: goal, added instructions, notes, the last ending.
3. Open items: open questions and answers, pending wake-ups and watches,
   unknown actions, and other live assignments of this agent linked to the
   same person.
4. Records: `get_context` for the `about` record, and for the record that
   owns each address.
5. (Step 2: what the `context` function returns.)
6. The conversation on the owned addresses, oldest first.
7. The new events, and the current time in the workspace's time zone.

Starting sizes, to tune later: 60,000 tokens for parts 2 to 7, of which the
conversation may take 30,000. Over the limit, the oldest messages of part 6
are dropped first, then linked records in part 4, and a line says what was
dropped and that `history_read` has it. Parts 2, 3 and 7 are never cut.
Mark part 1 as the cached prefix.

### 8.1 Default instructions

A short fixed text, the same for every agent, placed after the builder's
instructions. It says: end every run with `wait`, `ask` or `finish`; write
promises and standing instructions into the notes before ending; a `note`
is a member's word and a `message` is the customer's; check the open items
first; do not repeat a send marked unknown. Keep it under 1,500 characters.

## 9. Operations

REST under `/agents`, with matching SDK methods. All take the actor from
the credential and return names beside IDs.

| Operation               | REST                                              |
| ----------------------- | ------------------------------------------------- |
| List and read agents    | `GET /agents`, `GET /agents/:id`                  |
| Create an agent         | `POST /agents`                                    |
| Save a new version      | `POST /agents/:id/versions` (returns an undo)     |
| Turn on, pause, turn off | `POST /agents/:id/state`                         |
| Start an assignment     | `POST /agents/:id/assignments` with `goal`, `instructions?`, `about?`, `key?`, `idempotencyKey` |
| Message the agent or an assignment | `POST /agents/:id/messages`, `POST /assignments/:id/messages`, each with a `key` |
| Read assignments        | `GET /agents/:id/assignments`, `GET /assignments/:id` |
| Read runs and actions   | `GET /assignments/:id/runs`, `GET /assignments/:id/actions` |
| Answer a question       | `POST /assignments/:id/questions/:qid/answer`     |
| Resolve an unknown action | `POST /assignments/:id/actions/:aid/resolve`    |
| Stop an assignment      | `POST /assignments/:id/stop`                      |

A message to the agent starts an assignment with the message as its goal.
States and errors are kinds and codes with the actions allowed next
([structured data](automation-structured-data.md)).

Who may do what follows today's rule for Jobs: an Editor may create, start
and stop; trust given to a member's agent at connect covers the same
([agent trust](agent-trust.md)). No approval step is added.

## 10. Running it

- **Self-hosted.** The worker ticks as it does for jobs: find assignments
  with `next_run_at` due, claim, hand the run to the agent role.
- **Hosted.** `lambda/agents.ts` is called for one assignment when an
  event is appended, and by a schedule for due wake-ups. The agent role's
  Lambda runs the loop.
- Pause stops new runs and new dispatches and keeps the inbox. Stop ends
  the assignment at once and aborts a run in progress.

## 11. Tests

Integration tests run on real Postgres, one fresh database per file, with
a scripted model and a fake email provider that records what it accepted.

| Guarantee                                   | Test                                                              |
| ------------------------------------------- | ----------------------------------------------------------------- |
| The five crash cases                        | As the [evaluation](persistent-agents-evaluation.md) lists them. The fifth uses a server-side function standing in for a code-file tool |
| One run per assignment                      | Two workers claim the same assignment at once. One wins           |
| One live assignment per record              | Two starts with `key: 'record'` at once return the same assignment |
| One owner per address                       | Two assignments send to one thread at once. One gets `address_owned` |
| No ending over unread input                 | An event is appended between the last step and the ending. The run continues or the assignment is due again |
| A watch never misses                        | The record changes between the load and `watch_set`. The watch fires at once |
| A wake-up and a watch on one wait           | Either wakes the run. The other can be cancelled. A left-over wake-up ends in one short run |
| No duplicate event                          | The same provider delivery twice appends one event                |
| A stale worker cannot act                   | A worker whose lease expired tries to dispatch and to settle. Both are refused |
| Limits                                      | Runs, sends, days and spend each stop the assignment with their code |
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
- The pull request lists what was copied from `job-runtime`, what was cut,
  and what step 5 will delete.

## 13. Left to the implementer

- Column types, indexes and check constraints, following `jobs` and
  `job_actions`.
- How the agent role authenticates to the server for a run. Follow the
  Assistant's runtime token.
- Whether `assignment_run_steps` stores the model's response whole or only
  its tool calls and text.
- The exact wording of the default instructions.

Ask before changing anything in §2, §4's rules, §5.2, §5.3 or §6.2.
