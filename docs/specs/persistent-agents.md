# Persistent agents

**Status** · Agreed v1 design, 2026-12-24. To be built. This supersedes the
[earlier proposal](automation-agents.md) for the redesign of Automations.
[Jobs](jobs.md) and [voice agents](voice-agents.md) describe the existing product.

Give an agent a goal, tools and a durable place to remember its work. Let it
decide what to do now and when it needs to wake up again.

A clinic can ask its agent to get Dana booked. The agent may need three weeks,
two emails, a phone call and a few minutes of computation. The clinic can
see what happened and change the instructions at any point. Nobody has to
program the sequence in advance.

## 1. Four concepts

| Concept | Meaning | Example |
| --- | --- | --- |
| Agent | A reusable role with instructions, tools, channels and triggers | Clinic coordinator |
| Assignment | A goal the agent pursues over time, optionally about a record | Get Dana booked for a consultation |
| Run | One short period of thinking and acting on an assignment | Check availability and offer two times |
| Event | Something that deserves attention | Dana replies, a record changes or a reminder comes due |

```text
Clinic coordinator
├── Dana · Book a consultation
│   ├── Run 1   Read the referral, send WhatsApp, set a reminder
│   ├── Run 2   Dana replies, offer times, replace the reminder
│   ├── Run 3   Two days pass, follow up
│   └── Run 4   Dana calls and books, update the CRM, finish
├── David · Arrange an X-ray
└── Sarah · Reschedule a visit
```

An agent can have thousands of independent assignments. A one-off request
can finish in a single run. A weekly report can start a new assignment every
Monday without a subject record. Nothing needs to stay running between events.

There is one execution model. The model decides which tools to call. Retainer
owns delivery, execution, access, limits and recovery. When something must
happen exactly, expose it as a tool with a well-defined contract.

## 2. What the builder creates

The user's external agent or the workspace Assistant can create the whole
agent. Here is an illustrative definition. The names in the examples stand
for tools, accounts and schema keys discovered in the workspace. The examples
describe the proposed interface.

```yaml
name: Sales representative
instructions: |
  Get qualified leads booked for a consultation.
  Learn about the prospect before contacting them.
  Prefer WhatsApp. Use email or phone when appropriate.
  Follow up at most five times over three weeks.
  Stop if the prospect declines or asks you to stop.
  Once booked, update the opportunity and finish.

tools:
  - records.read
  - records.write
  - calendar.availability
  - calendar.book
  - gmail.send
  - whatsapp.send
  - phone.call
  - pricing.calculate_quote

channels:
  email: sales@company.com
  whatsapp: company_whatsapp
  phone: sales_number

triggers:
  - event: opportunity.stage_changed
    when:
      stage: qualified
    subject: opportunity
    goal: Schedule a consultation

limits:
  max_runs_per_assignment: 50
  max_outbound_messages_per_assignment: 15
```

The definition has no required program, step declarations, state schema or
separate assignment template. The playbook can express preferences such as
how persistent to be. A rule in prose is guidance. A configured limit is
enforced by the runtime. If five follow-ups must be an absolute ceiling,
the implementation must count and enforce that limit explicitly.

Keep definitions readable, exportable and versioned. Record which version
each run and live call used. A practical default is to pick up the active
version at the start of each run, keeping the assignment's goal, memory,
instructions, history and usage. Revoking access takes effect on the next
tool call, even during a run.

## 3. What lasts between runs

The assignment is the unit of continuity. It owns its goal, subject,
additional instructions, working memory, inbox, pending reminders and
watches, history, usage and outcome.

```yaml
agent: Sales representative
subject: Dana Cohen
goal: Schedule a consultation
instructions: Dana was referred by Dr. Smith. She prefers afternoons.
status: waiting
memory: |
  Dana is traveling until July 12. She prefers Tuesdays or Wednesdays.
  I offered two afternoon slots and am waiting for her answer.
wakeups:
  - at: "2027-07-14T10:00:00+03:00"
    reason: Follow up if Dana hasn't responded
```

Keep three kinds of information separate.

| Where it lives | What belongs there |
| --- | --- |
| Agent instructions | How this clinic handles referrals, shared across assignments |
| Assignment memory | What Dana asked us to do next, what we tried and why we are waiting |
| Workspace data | Dana's contact details, referral, messages and confirmed appointments |

Plain text is enough for working memory in v1. The model can organize its
notes as needed. Keep the underlying history so the agent can retrieve
earlier details without putting months of messages into every prompt.
A note saying “booked” is insufficient evidence of a booking. Read the
calendar result or the appointment itself.

A member can add an instruction at any time. Keep it distinct from editable
model notes and from customer messages. “Wait until next Tuesday” wakes the
assignment so the agent can revise its plans.

## 4. One run

```text
Event → assignment inbox → claim work → assemble context
                                               │
                                               ▼
                                        Call the model ◄──┐
                                               │          │
                                               ├── tool ──┘
                                               ▼
                                          End the run
                                      wait / block / finish
```

1. Claim one ready assignment and a batch of pending events.
2. Assemble the agent instructions and tools, goal, member instructions,
   memory, recent activity, new events, current time and outstanding wake-ups
   and watches. Give the model a way to retrieve omitted history.
3. Let the model call tools and receive results until it ends its turn or
   reaches a runtime limit. Use the model proxy. Keep scheduling, routing
   and CRM operations deterministic.
4. Save the result and acknowledge the processed events together. If more
   events arrived, leave them ready for the next run. Release the worker.

Every agent gets a small set of tools for managing its own assignment.

| Tool | Effect |
| --- | --- |
| `update_memory` | Save working notes for later runs |
| `schedule_wakeup` | Schedule an event at a time with a reason and return its ID |
| `cancel_wakeup` | Cancel a pending reminder by ID |
| `watch` | Subscribe to a workspace event and return a subscription ID |
| `unwatch` | Remove a subscription by ID |
| `read_history` | Retrieve earlier events, conversations and tool results |
| `request_help` | Ask a member a question and wait for the answer |
| `complete` | Finish with an outcome and a short explanation |

Ending a turn normally leaves the assignment waiting. A pending question,
exhausted budget or unresolved failure should show who or what can unblock
it. A member's answer is an event. Completion or a manual stop retires the
assignment's outstanding reminders and watches. Keep the history available.

## 5. What gets the agent's attention

```text
Standing schedule    CRM change      Incoming message or call
Member instruction   API request     Extension event or tool result
Runtime reminder     Watched change  Answer from a member
                              │
                         Event router
                              │
                       Assignment inbox
```

**Standing triggers** belong to the agent. A stage change can start work or
deliver to the existing assignment for that opportunity. A weekly schedule
can create a fresh assignment per occurrence. A new support thread can open
a new case. Manual assignment works without any configured trigger.

**Runtime subscriptions** belong to one assignment. Support multiple
independent reminders and watches. While helping Dana, the agent might call
both tools below.

```js
watch({
  record: dana.id,
  event: "record.updated",
  field: "xray_received"
})

schedule_wakeup({
  at: "2027-01-04T10:00:00+02:00",
  reason: "Check whether Dana needs help getting the X-ray"
})
```

Either event wakes the agent. A reminder asks the agent to reconsider the
situation. It never commits the agent to sending a message. If the X-ray
arrives first, the agent can cancel the reminder. If both events are already
in its inbox, the agent sees both and checks the current record.

### Routing

- Deliver targeted instructions, reminders and asynchronous results to the
  assignment identified by the system.
- Route replies by account and conversation ownership. Record ownership
  when opening a conversation so a reply reaches the right assignment.
- For record changes, match explicit watches and standing rules. For ongoing
  work, reuse the live assignment keyed by agent and subject. For independent
  work, deduplicate by trigger and occurrence.
- Give an incoming customer message one responsible recipient. If the thread
  has no owner, use an unambiguous subject match within the channel's agent.
  Route ambiguous messages to the designated channel agent for resolution.
  Avoid sending the same reply to every agent that knows Dana.

A late reply after completion goes through incoming routing again. It must
remain visible without silently reopening finished work.

## 6. Tools and channels

One registry describes native CRM operations, installed extension functions,
pre-written business functions and assignment tools. Expose descriptions,
input and result schemas, effects and required connections. Builders can
discover available capabilities. Running agents see the enabled subset.

For example, a clinic may require exact pricing. The builder can install or
publish a named function through the [extension platform](extensions-tools.md).
The agent decides when to call `calculateTreatmentQuote` with the treatments,
insurance and discount. The function owns the arithmetic. Native tools are
another option for code shipped with Retainer.

V1 has no sandbox for executing code generated during a run. A future code
execution tool can use the same dispatch path.

| Channel | Outbound tool | Incoming event |
| --- | --- | --- |
| Email | Send or reply from a connected mailbox | New email or thread reply |
| WhatsApp | Send or reply through a connected number | Incoming message |
| Phone | Place a call from a connected number | Incoming call or call result |

Use the same agent identity, instructions and assignment context across
channels. Communications remain linked to their CRM records.

### A call is live

A phone call needs a real-time session. Give it the agent's instructions,
relevant history, assignment brief and tools suitable for a live call.
An incoming caller can also receive service without an existing assignment.

```text
Assignment → phone.call → live conversation → call result → assignment
                              │
                        calendar.book
```

If Dana books during the call, include the booking result in the handoff.
The next run can confirm the booking and close the opportunity without
booking twice. Coordinate live and background work so a scheduled follow-up
cannot race the live conversation. The builder configures voice on the same
agent and can also create a voice-only receptionist.

## 7. Building and managing agents

A user should be able to tell Codex, Claude or the workspace Assistant:

> Create an agent that follows up with every qualified lead until they
> book a meeting. Use our existing WhatsApp number and Michael's calendar.

The builder inspects the workspace schema, discovers tools and connected
accounts, resolves names, writes the definition and validates it. It can
simulate an assignment without contacting anyone or changing live data,
activate the agent, then assign existing leads if requested. Activating a
trigger alone should never surprise the user with a historical backfill.

Example CLI flow for an authorized builder:

```sh
retainer agents tools list
retainer agents channels list
retainer agents create --file sales.yaml
retainer agents test sales --record dana
retainer agents activate sales

retainer assignments create sales --record dana --goal "Book a consultation"
retainer assignments inspect "$assignment_id"
retainer assignments instruct "$assignment_id" "Wait until Tuesday before contacting her"
```

Provide the same operations through MCP, REST and the SDK. The web app uses
the SDK. All clients can inspect definitions, versions, active assignments,
usage, outcomes, messages, runs and tool results. Support edits, restoring
a previous definition, pause, resume, stop and recovery from failures.
Return names beside IDs and actionable validation errors. Publish a guide
that takes a builder through the workflow end to end.

## 8. Reliability and recovery

Use Postgres for durable work. A worker takes a short lease, runs the agent
and releases it. A crashed worker's lease expires. Nothing depends on an
in-memory timer or a model session surviving a deployment.

| Conceptual store | Responsibility |
| --- | --- |
| `agents` | Identity, active version and status |
| `agent_versions` | Instructions, tools, channels, standing triggers and limits |
| `assignments` | Goal, subject, instructions, memory, status, usage and outcome |
| `assignment_events` | Durable inbox, event identities and delivery history |
| `assignment_wakeups` | Pending reminders and their reasons |
| `assignment_watches` | Subscriptions created by the running agent |
| `runs` | Claimed events, definition version, execution progress and result |
| `tool_calls` | Durable requests, dispatch status, results and recovery |

These are responsibilities, not a migration plan. Reference existing CRM
records, conversations, accounts and extension installations.

### Guarantees for v1

- **Serialize work per assignment.** Only the current lease holder can
  commit progress or dispatch new actions. Independent assignments can run
  concurrently. Two simultaneous starts for the same ongoing work produce
  one live assignment.
- **Keep every delivery.** Deduplicate repeated webhook IDs and schedule
  occurrences. Persist an incoming event before acknowledging it. A run
  finishing concurrently with a reply cannot discard the reply. Recheck
  pending input before declaring the assignment complete.
- **Make retries safe.** Persist each requested action and a stable execution
  ID before dispatch. On recovery, resume from the saved tool call and
  result. Reuse the same provider idempotency key where supported. A fresh
  model decision cannot stand in for recovering an interrupted action.
- **Expose uncertainty.** If the provider might have accepted an email before
  the worker died, look it up. If the result cannot be established, show
  the unresolved send and block a replacement until reconciled. Apply the
  same principle to calls, bookings and other external effects.
- **Bound the work.** Enforce run time, tool usage, spend and outbound
  limits across retries. Show exhausted limits and failed dependencies.
  A single broken assignment should leave others available.
- **Respect controls across channels.** Pause stops new runs and new action
  dispatches. Preserve pending input for resume. Stop ends the assignment.
  Report anything already in flight. An accepted send cannot be undone.

## 9. Trust in v1

Start with broad workspace access through deliberately enabled tools and
connected accounts. Preserve workspace isolation, credential-derived actors,
existing account authorization and the same access checks across clients.
Follow [agent trust](agent-trust.md) for who may activate an agent or give
it more access. Avoid per-action approval prompts.

The owner should see which records and accounts the agent can access and
where it can contact people. An agent that reads untrusted messages and has
broad tools can be tricked into disclosing information or taking unwanted
actions. Make this risk visible. A playbook alone cannot enforce privacy.

Keep two places where stricter policies can be added later.

1. **Context assembly** controls which records, messages, history and tools
   the model receives.
2. **Tool dispatch** resolves the agent, assignment and actor, checks current
   access and limits, records the request, executes through the owning
   feature and saves the result. Live calls use the same path.

Defer family-based record fences, field-level agent permissions, recipient
allowlists, elaborate prompt-injection detection and a custom policy language.
Adding these later should leave assignment scheduling and the agent loop intact.

## 10. What people see

Consider calling the product **Agents**. The list should answer who is
working, what they have accomplished and who needs help.

```text
Agents                                                 + Create agent

Sales representative                                          Active
47 assignments · 12 meetings booked this week

Clinic coordinator                                            Active
83 assignments · 6 need attention

Weekly business analyst                                       Active
Next run Monday at 09:00
```

An agent page shows instructions, tools, channels, triggers and assignments.
Open an assignment to see the goal, current situation and next action first.

```text
Dana Cohen                                                   Waiting
Schedule a consultation

Waiting for Dana to confirm a time.
Will follow up Wednesday at 10:00.

Dec 18   Assignment started
Dec 18   Sent WhatsApp introduction
Dec 19   Dana replied — prefers afternoons
Dec 19   Offered two available appointments
Dec 21   Sent a follow-up
Dec 22   Dana asked to wait until Wednesday

[ Give instructions… ]

Pause assignment                                      End assignment
```

Link entries to their source records and execution details. Keep the full
run and tool history available for debugging.

## 11. What changes from the earlier design

| Earlier approach | V1 decision |
| --- | --- |
| A voice agent can own a shared plan | A general agent owns assignments directly |
| Plan code orchestrates steps and calls the agent | The agent runs the loop and calls tools |
| Several execution models | One agent model with deterministic functions available as tools |
| A plan contract carries persistent state | The assignment holds memory, events and history |
| A single assignment timer | Multiple independent reminders and watches |
| Access declared around intended steps | Enabled tools and accounts checked at dispatch |
| A family fence for every patient assignment | Broad v1 access with room for narrower policies later |

Reuse sound parts of event delivery, action tracking, extension execution,
the model runtime and live voice sessions. Compatibility with the
[Jobs execution contract](jobs-contract.md) is optional. This design does
not prescribe how to migrate existing automations or authorize their removal.

## 12. First acceptance test

Have an external agent build the clinic coordinator from a natural-language
request using only the CLI or MCP. Exercise the same workflow through the
workspace Assistant. Use a controlled clock and test accounts.

1. Move Dana's opportunity to qualified. Deliver the event twice. Verify
   one assignment starts and sends one introduction.
2. Dana needs an X-ray. The agent subscribes to the record change and sets
   a follow-up reminder. Restart the workers while it waits.
3. Record the X-ray before the reminder. Verify the agent resumes, offers
   times and cancels the obsolete follow-up. Repeat with the record change
   and timer arriving together.
4. Dana replies on WhatsApp and asks to wait. Add a member instruction,
   advance time and verify the next run remembers both.
5. Dana calls. The live session knows which times were offered and books
   one. The assignment receives the result, updates the CRM, sends an email
   confirmation and finishes. No pending wake-up contacts her again.
6. Repeat with a crash immediately after the email provider accepts the
   send. Verify recovery finds the result or surfaces uncertainty without
   sending a duplicate.
7. Exercise refusal, pause, an ambiguous reply and a second patient in
   parallel. Verify the right assignment stops or waits and the other
   patient continues independently.

The test passes when the builder can accomplish the whole journey through
instructions, tools and events, without writing orchestration code specific
to the clinic.
