# Agents: the agent at the centre of an automation

For the longer-term direction after this first build, see
[Persistent agents](persistent-agents.md).

**Status** · Work in progress, updated 2026-12-23. The product owner chose to
build it, with the clinic follow-up in §8 as the first case. The product model
builds on the existing execution engine. The fence is settled in §3.5. The
first build is in §9 and open
questions are in §10.
It would change [Jobs](jobs.md),
[Automations](automations.md), [the fenced agent](jobs-agent-fence.md) and
[Voice agents](voice-agents.md).

The first build was finished on 2026-12-24. §9.2 describes it as built.

## 1. Why

Automations began as routines, which were code. Then the code got a model
call for the one step that needed judgement. With each new automation the
model did more of the work, and the code around it did less. The
consultation follow-up is now a fenced agent with a few lines of code in
front of it.

People also find it easier to think about an agent with a role than about
an automation with a trigger. "The service agent follows up on Dana" is
clearer than "the follow-up automation has a job for Dana".

So put the **agent** at the centre of the product. Its role, instructions and
capabilities describe the work. Today's plan code can already run an agent,
execute exact steps, or combine the two. All three remain valid ways to
execute an assignment.

## 2. The idea on one page

A person builds an agent in chat, gives it tools and hands it work.

```text
Agent         a reusable role: playbook, tools, permissions, triggers
  Assignment  a piece of work: subject, goal, context and progress
    Run       one short visit to an assignment
```

| What I ask for                                    | What Retainer keeps                             |
| ------------------------------------------------- | ----------------------------------------------- |
| "Build a service agent that gets patients booked" | An agent                                        |
| "Follow up on Dana"                               | An assignment for Dana under that agent         |
| "Do that for every patient we move to Consulted"  | A trigger on the agent, one assignment each     |
| Dana replies by email four days later             | A run of Dana's assignment                      |

An agent has a name and a role, and no avatar. It can hold many assignments
at once, each progressing independently. One agent can own a whole customer
journey, such as reception, follow-up and reminders, where today those can
be separate automations.

## 3. The three parts

### 3.1 Agent

An agent is defined by four things:

- **Playbook.** Its instructions in plain words: what it is for, how it
  works, when it stops. All of its assignments share the playbook.
- **Tools.** What it can do: read and write records, send email and
  WhatsApp, work with forms, book appointments, place calls. The agent can
  also use steps implemented in code when an operation must be exact.
- **Permissions.** What it may touch, governed by the existing versioned
  approval, grant, fence and member consent rules. Each assignment runs
  within that approved authority.
- **Triggers.** Standing rules that start assignments or wake existing
  assignments (§3.4).

The reusable agent corresponds to today's shared plan, including its versions.
People build it once and can assign it work repeatedly or automate the
creation of assignments. The playbook and trigger configuration are the
shared definition. A separate reusable assignment template is unnecessary
for the use cases in this spec.

### 3.2 Assignment

An assignment is a piece of work given to an agent, usually about one record.
It always belongs to one agent, because the agent carries the playbook,
tools and permissions it runs on.

- It is created by a trigger or by hand, most often by telling the agent
  "follow up on Dana" in chat.
- It references the subject record, if any, and carries the goal and any
  instructions specific to this work, such as "Dana prefers WhatsApp" or
  "help her book after the X-ray is complete". By default the goal comes
  from the agent's playbook. A person can add an instruction while the
  assignment is active. Assignment instructions remain within the agent's
  approved tools and authority.
- It lasts minutes or months and holds everything that lasts: its state,
  its inbox, progress, its timer and its counts against the agent's limits.
  Facts about the subject, such as completed medical tests or appointments,
  are kept on the relevant CRM records and available to the assignment.
- A one-off task is an assignment that can finish in one run or continue
  across several runs if the work requires it.
- Work about no single record, such as a weekly summary, is an assignment
  with no record.

Today's Job already carries its own input, focus record and persistent
state, and accepts new instructions through deliveries. The product should
make the assignment's goal and specific instructions visible, using this
mechanism as far as it supports the intended behavior. A private one-off
plan can continue to supply the execution definition for a one-off task.

### 3.3 Run

A run is one wake-up of an assignment. It starts when something arrives,
such as a reply, or when the assignment's timer fires. The agent does its
step, decides what comes next and ends the run.

An agent-driven run decides its next step from the playbook and the current
situation. It can decide "I will write to her again in four days" and set
the assignment's timer itself. Deterministic steps may also execute and set
the next state through today's job contract.

### 3.4 Triggers and assignment wake-ups

The agent defines standing trigger rules, using today's start and wake modes.
A start rule creates an assignment, or delivers to the existing one when
work is keyed by record. A wake rule delivers to an active assignment. For
example, moving a patient to Consulted starts an assignment, and a relevant
incoming email wakes that patient's assignment. A start rule can also supply
the goal and inputs for the work it creates.

Each assignment owns its timer and the schedule of its next action. The
agent can independently decide when each patient's assignment should wake
again. Replies to conversations owned by the assignment, human instructions
and answers, and its own timer are also normal deliveries to that assignment.
They use the existing routing and inbox machinery. Scheduling a follow-up
simply sets the assignment's own timer.

Keep the existing distinction between one live assignment per agent and
record for ongoing work, and a new assignment per occurrence for repeated
work. A weekly report can create a fresh assignment each Monday. A second
reply from Dana should reach her existing follow-up assignment.

### 3.5 The fence

> An agent works on one person at a time. It can reach that person, their
> family, and the outside contacts the workspace approved. Nothing else.

Every assignment about a person runs inside the family fence of
[the fenced agent](jobs-agent-fence.md) §4, on every channel. The server checks
it on every read, write and send, so a mistaken or manipulated agent cannot
cross it. An agent for one role needs these rules added:

| Need                          | Rule                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| Call the person               | A call may go only to a number saved on a record in the family                                         |
| Write to an outside contact   | The agent's permissions list approved contacts, such as an imaging center. The agent cannot change it |
| Read the contact's reply      | A reply matched to the original send wakes the sending assignment, which can read the thread            |
| Speak with someone new        | A live conversation with an unknown number may create a record. That record starts the fence           |
| Know the person on a call     | The caller's number finds the person. The live conversation then uses the same fence as the assignment |
| Offer and book times          | The same "find times" and booking tools on every channel, written or live                              |

**Outside email.** The approved version can list up to 20 named addresses in
`grantCeiling.fence.outsideContacts`. Each turn receives the names and addresses.
An assignment can start a thread from Resend Inbox or Gmail. It can read and
answer replies matched to its send, even when the contact has a person record.
A lost Resend confirmation or a second connected Gmail mailbox can break that
match. See [known limits](jobs-agent-fence.md#7-known-gaps-in-v1). Calls, WhatsApp and calendar guests stay inside
the family. See [the fence rules](jobs-agent-fence.md#4-the-fence) for the
grant, recipient checks and thread identity.

**Trust the agent with the wording.** The fence decides whom the agent can
reach, not what it writes. There are no fixed forms or field lists. To arrange
a scan, the agent writes to the imaging center in its own words, with basic
details about the patient, the type of imaging, and a few times that suit the
patient if it has them. The playbook gives this guidance.

**Appointments are a calendar.** When a member never connected a calendar,
the records that block their time are their whole schedule, and a time with
nothing in it is free. This changes [calendar blocking](calendar-blocking.md)
§4.2, where such a member has `unknown` coverage and is never booked.

- It applies when the workspace has an object that blocks members' time.
  Without one, nothing says when they are busy, and coverage stays `unknown`.
- A calendar that was connected and is now disconnected, still syncing or out
  of date also stays `unknown`. It may hide meetings, so the agent doesn't book.

## 4. Limits

- The agent's playbook states the limits and the stop conditions in plain
  words: at most five follow-ups, nothing at night, stop when they opt out.
- The assignment is where its progress and usage are counted. The runtime
  enforces the approved hard limits and rules, such as send gaps and stop
  conditions, using the existing mechanisms.
- Hard caps, such as the most runs an assignment may have, sit in the
  engine, so a badly written playbook cannot loop or spam.

## 5. What the person sees

People who use Retainer do not read code, and nothing here asks them to.

- **Building** is a conversation. The person describes the role and gives
  the context, and Retainer builds the agent.
- **The automation has one page** ([Automations §3](automations.md#one-automation-one-page)):
  whom it follows, everything it said, and its setup. The agent and its plan
  never appear as two things.
- **The assignment's page** shows its subject, goal, current state, next
  action and a chronological history of the work.
- **Each run is traced** as today, and a person can open it.
- **The assignment history** brings together incoming and outgoing email,
  WhatsApp messages, calls, relevant updates, actions, agent decisions and
  status changes. Each entry links to its source or run where applicable.
  Communications and facts remain logged against their associated CRM
  records. The timeline reuses those records, events and run/action logs.

## 6. What changes and what stays

| Today                           | Proposed product model                        |
| ------------------------------- | --------------------------------------------- |
| Shared plan                     | Reusable agent                                |
| Job                             | Assignment                                   |
| Run                             | Run                                          |
| Trigger on a plan               | Trigger on an agent                          |
| Plan code and fenced agent call | Execution of an agent's work                 |
| Separate voice definition       | Voice capability of the same agent           |
| Job fence and live-call scope   | One fence for every channel (§3.5)           |

Start with the existing states, routing, inbox, timers, slots, fence and
authority checks, as well as plan versioning and approvals. The product
language and authoring experience can change while the existing internal
Plan, Job and Run machinery continues to execute work. Database or API
renaming can be considered independently of the product design.

[Jobs](jobs.md) §9.1 already supports fixed steps, a combination of fixed
steps and an agent call, and a plan consisting entirely of an agent call.
Keep all these execution forms. An agent's playbook expresses the intended
behavior, and the builder can choose the appropriate execution form.

The significant structural change is unifying the currently separate voice
definition with the agent's role and assignment lifecycle (§7).

## 7. Voice

Any agent can be given voice as a channel, like email or WhatsApp. Turning
it on adds a number, a greeting and voice settings to the agent.

- **A call is live.** Reuse today's real-time voice runtime for the agent's
  live conversations, with the approved tools suitable for a call, such as
  record lookup, checking free times, booking, handover and ending the call.
  The live runtime may use a channel-specific subset of the agent's tools
  and instructions.
- **The call reports back.** When it ends, what was said and agreed goes to
  the assignment, and the main agent stays in charge of the journey.
- **An agent can be voice only.** A receptionist is the same kind of agent
  with only the voice channel on. A known caller can reach the relevant
  active assignment and find the history of their earlier interactions.

The existing live runtime, channel settings, tool admission and delivery
mechanisms provide the starting point. The unified agent definition and
assignment routing across channels still need design (§9.2).

## 8. How close this is to today, and when to build it

It is close. Today's model already does much of this:

- A plan can be "nothing but an agent call" ([jobs.md](jobs.md) §9.1).
- The agent already decides its own next look. Its answer carries the
  ending and the time and reason for the timer (jobs.md §7 and §9.1). "Ping
  her again in four days" is not a gap.
- The fenced agent already sends, books and writes itself.
- A shared plan can already start many jobs from its triggers or by hand.
- Jobs already hold input, persistent state, an inbox, a timer and an
  authority snapshot. Instructions from a person can wake a live job.

What today's model does not do well:

- **Two plans, one person.** When Dana writes, the jobs of both plans wake
  (jobs.md §12 lists it as a case that bends).
- **One worker, several kinds of work.** Follow-up, reminders and reception
  are separate plans joined loosely, each with its own approval.
- **Several channels in one role.** A voice is a separate definition beside
  the plan, not something the same agent does.

So this is primarily a reframe of the product around a reusable worker and
its assignments. Build on existing automations and change the engine where a
concrete use case needs it. The following is the working example for the
design, and implementation remains a proposal.

### 8.1 Clinic follow-up after a first visit

A patient comes to the clinic for an initial visit, receives a proposal for
a treatment lasting several months, and is asked to complete some steps,
such as getting an X-ray. The clinic wants an agent to accompany the patient
through those steps, help them book appointments and ultimately convert them
to a paying customer if they choose to proceed.

The clinic creates one service agent with a shared playbook. It explains the
journey, how to follow up, what help the agent can offer and when to stop.
The agent has approved tools for CRM records, forms, email, WhatsApp,
appointment scheduling (including external appointments where supported),
and inbound and outbound calls.

1. Dana completes her first visit and receives her proposal. The agent's
   configured trigger creates her assignment. A clinic team member could
   also start it in chat.
2. The assignment references Dana's record, with the goal of helping her
   complete the required follow-up and book treatment. Dana's proposal,
   remaining tasks, contact preferences and progress are available through
   the records. Any special instructions apply to Dana's assignment.
3. The agent reviews the missing X-ray, sends Dana a WhatsApp message and
   sets this assignment's next follow-up for four days later.
4. Dana replies, or the X-ray centre emails the clinic. Once a message is
   reliably associated with Dana and routed to the assignment, it wakes her
   assignment. The agent can update the task, help schedule an appointment
   and decide whether another follow-up is needed.
5. Dana calls the clinic, or the agent calls her through its voice channel.
   The conversation uses the live runtime. The result and next action are
   recorded and delivered to her assignment.
6. When Dana commits to treatment, declines, opts out or reaches a stop condition,
   the assignment finishes with the appropriate outcome.

The same agent can accompany hundreds of patients. Each assignment has its
own progress, timer and history, while the playbook and permitted capabilities
are shared. The clinic can open Dana's assignment and see the whole sequence
of communications, appointments, relevant incoming updates and agent actions.

## 9. First build: one service agent for the clinic

Decided with the product owner on 2026-12-23. The clinic demo is on
2026-12-27.

### 9.1 Decisions

- **Names.** "Agent" is the worker, "assignment" is its work on one person,
  and Retainer's own chat is the "Assistant".
- **Live conversations know the person.** A call or WhatsApp chat opens with
  the person's records and, if there is one, their assignment: its goal, what
  was sent and what comes next. When it ends, the result goes to the assignment.
  Someone without an assignment gets normal service.
- **Starting.** For the demo, a person asks for an assignment. No trigger
  starts one.
- **Existing automations** are deleted and rebuilt, with no migration tool.
- **Two agents, one person** is left until after the demo.

### 9.2 Design

An agent's capabilities work in its conversations and in its assignments. See
[One set of capabilities per agent](shared-agent-capabilities.md).

The agent is the existing voice agent record. A shared plan can **belong to**
an agent, and holds how it works between conversations. An agent has at most
one such plan that is not archived. Plan, job and run keep their engine.

| Part             | Change                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| Ownership        | `job_plans.agent_id`, optional, to the agent in the same workspace                                       |
| Instructions     | Written once, on the agent. An `agent.turn` in its plan receives them, with the plan's goal and         |
|                  | completion criteria, before the plan's own instructions                                                  |
| Authoring        | One `prepare_automation` create with `work` makes the agent and its plan. Each is then edited by itself  |
| List and page    | One row and one page: instructions, channels, tools and assignments. The plan has no row of its own      |
| Pause            | One state, on the agent. While it is paused, by a person or by a fault, the engine holds the plan's work |
|                  | and open WhatsApp chats go quiet. Resuming the agent also resumes its plan, whatever paused it           |
| Archive          | Ends the agent, its plan and every live assignment, after the usual trust check. Undo waits until they   |
|                  | have all stopped                                                                                         |
| Fence            | Required on the plan. A call checks the record, family and number again just before it dials             |
| Assignment brief | A live conversation finds the live job of the agent's plan whose focus is in the caller's scope          |
| Results          | A conversation the person started goes back to the assignments it was shown, once, with no wake rule     |
|                  | A WhatsApp chat of such an agent ends after 10 quiet minutes, not an hour                                |
| Booking          | An assignment that saves a record on a member's time gets the check calls and chats get: the time must   |
|                  | be free for that member, and two bookings cannot take one slot                                           |
| Calls            | A fenced job may call a family record, on a number saved on it (§3.5)                                    |
| Free times       | A member with no calendar is covered by the records that block their time (§3.5). Calls and chats use    |
|                  | `find_times`; an assignment reads the same schedule with `get_calendar`                                  |

A plan without an agent works as today. So does an agent without a plan, such
as a receptionist.

### 9.3 Done when

1. The clinic has one automation in the list, and no separate reminder.
2. Its instructions exist in one place. An edit changes calls, WhatsApp and
   email together.
3. One assignment sends an email and a WhatsApp message, calls the patient, and
   offers and books a time.
4. A fenced job cannot call a number outside the family.
5. A patient who calls hears an agent that knows what was already sent.
6. Pausing the agent stops every channel and every assignment.
7. A member with a disconnected or stale calendar is still never offered as free.

### 9.4 Outside contacts

The first build left out outside contacts. The follow-up implements the two
email rules in §3.5. Two assignments can now arrange scans with the same
imaging center in separate threads. Retainer routes matched replies by the original send.

### 9.5 Still outside this build

Starting on a stage change, conflicts
between agents, moving an assignment to another agent, and giving a plan to
an agent that already exists.

## 10. Open questions

1. **Two agents, one person.** Should one agent own a person's whole journey,
   or is there a rule between agents?
2. **The builder.** How does a chat turn into a playbook, tools, permissions
   and triggers, and what does the person see on the way?
3. **Script tools.** How is a tool that runs code defined, checked and fenced?
4. **Assigning in bulk.** Does it need its own screen, or is a trigger enough?
5. **Moving an assignment.** What happens to its state and counts?
6. **Limits.** Which are plain words in the playbook, and which are settings
   the engine enforces?
