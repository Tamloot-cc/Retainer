# Outbound calls from Jobs: spec

Status: **built** 2026-12-12 (proposed 2026-12-08, rewritten and accepted
2026-12-12). The live check of §11 has not been done.

The first draft had a person press a button to have an agent phone one
contact, and left calls started by code for later. [Jobs](jobs.md) did not
exist yet. Now a job is how Retainer contacts people: it sends an email,
waits, and wakes on the reply. A call becomes one more thing a job can do.

It amends:

- `jobs.md` §5 (a call's result is a delivery), §9 (`retainer.calls`) and
  §10 (a call is a send), and `jobs-contract.md` §4 to §6.
- `voice-agents.md` §4.1 (a version says whether it may place calls),
  §5.1 (one more fixed rule), §5.2 and §5.3 (an outbound call's path), §7
  (the scope comes from a record), §10 (more outcomes, the participant) and
  §12 (room kept for inbound calls).
- `packages/voice`: who speaks first, and ending on voicemail (§7).
- `docs/self-hosting.md`: two new webhooks and Twilio's country settings.

In [Automations](automations.md), open **Voice settings** from the job or
plan to review the published definition and its visible uses. An attached
answering line also gives that definition its own workspace row.

## 1. The idea on one page

A job decides that a call is the right next step. It names the person and
says what the call is for, and a published voice agent makes the call.
The job's run ends. When the call is over, its result wakes the job, which
reads what happened and decides what comes next.

```
 job run ── place call ──▶ conversation ──▶ Twilio dials ──▶ person
    │ wait                                                     │
    ▼                                                          ▼
 job sleeps                              voice agent talks, books, updates
    ▲                                                          │
    └──── the result: outcome, summary, event ◀────────────────┘
```

Each side does what it is good at:

| The job                                                 | The voice agent on the call                       |
| ------------------------------------------------------- | ---------------------------------------------------- |
| Decides whom to call, when and why                      | Holds the conversation                               |
| Reads the record's history and writes the call's goal   | Gets that goal, a short brief and its own knowledge  |
| Picks what follows: call again, email, ask the team     | Acts during the call: finds times, books, takes notes |
| Runs for minutes, over weeks                            | Runs for one call                                    |

**Booking happens on the call,** with the actions the agent's version
already has (`voice-agents.md` §8). The person hears "you are booked for
Tuesday at ten" before they hang up. The job does not book again afterwards.

Beside email:

|                     | Email from a job                         | Call from a job                                  |
| ------------------- | ---------------------------------------- | ------------------------------------------------ |
| Who writes or speaks | The job                                 | A published voice agent, with the job's goal     |
| Done means          | The provider accepted it                 | Twilio accepted the call                         |
| What wakes the job  | A reply, if one comes                    | The result, always                               |
| Who may be reached  | An address or a record                   | A record with a phone number                     |
| Counts as a send    | Yes                                      | Yes                                              |

## 2. Examples

| Plan                     | Started by                                   | What it does                                                                                                                  |
| ------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Appointment reminder     | A sweep: appointments tomorrow               | Calls to confirm. Moved or cancelled on the call if the agent can, otherwise a task. No answer: again in 3 hours, then an email |
| Book the next visit      | A sweep: patients with an open step and no date | Calls, offers free times, books. "Call me next week" sets the job's timer                                                  |
| Follow-up after a consultation | A consultation is logged               | Emails as today. After a few unanswered emails the job calls, where today it asks the team to                                 |
| Call this person         | A person, from a button on the record        | One call with the goal they typed                                                                                             |

The last row replaces the first draft's **Call a contact** form. A shared
plan can already add a button to a record type and take input
([jobs.md](jobs.md) §4), so there is one way to start a call, not two.

**What Clinic Demo needs** for the second row: a second published agent for
outbound calls. Its front desk agent holds the clinic's only number and
books first consultations only. §4 lets another agent call from that number.

## 3. Decided and proposed

From the product owner:

- **Calls are part of Jobs** (2026-12-12): a run, or the agent it calls,
  places a call as it sends an email. This replaces the decision of
  2026-12-08 that only a person starts a call.
- From 2026-12-08, unchanged: the workspace decides what its calls are for.
  There is no consent field. On voicemail the agent hangs up. The agent
  need not say it is an AI and never denies it. Recording is on by default.
  Terms for the hosted service are deferred (§12).

- Answered on 2026-12-12:
  - **No calling hours in this version.** Retainer does not enforce any. The
    plan's code or its agent's instructions pick a sensible hour, as they do
    for email, and the guide teaches that (§5).
  - **An outbound agent can use a number another agent answers** (§4).
  - **No Call a contact form.** A plan with a button replaces it (§2).
  - **A call back wakes the job** (§8).

Considered and not chosen:

- **The run waits for the call to end.** A call can last ten minutes, and a
  run at most ten. It would also hold one of the workspace's few places for
  runs.
- **The job books after the call.** The person would hang up without an
  answer, and the time could be gone.
- **A typed answer from the call.** The job's agent reads the summary and
  the transcript, as it reads an email. Later, if fixed code needs it.
- **A queue of waiting calls.** A job already knows how to wait and look
  again (§5).
- **An extension tool.** Lines, conversations and the voice runtime are core.

## 4. What a plan is allowed

**The agent's version** gains one voice setting, `outboundGreeting`: how the
agent opens a call it placed. A version without one cannot place calls. The
publish screen says what setting it means: "Jobs can have this agent call
people. Whoever picks up can hear: …, and can change: …".

**The plan's grant** gains `calls: { agentId, numberId }`:

- **The agent** is a published one whose active version may place calls. As
  with an extension's release, the job uses the version that is active when
  it calls.
- **The number** is any number assigned to the workspace, whichever agent
  answers it. A call back reaches that agent.
- **The review** says "Call people as Clinic follow-up, from +972…".
  An admin approves it for a shared plan. A one-off job
  is approved by the person who starts it, as for sends.
- `get_job_capabilities` lists the agents and numbers a plan can use, so
  the builder can write one.

**The call,** in the plan's code:

```ts
const call = await retainer.calls.place(
  { scope: 'job', step: 'call', item: run.id },
  {
    object: 'person',
    id: patient.id,
    opening: 'Hi, this is Maya from Westside Clinic. Am I speaking with Dana?',
    goal: 'Confirm the visit on Tuesday at 10:00. …',
  },
);
```

- The job's agent gets the same thing as a `place_call` tool, through a slot
  the plan declared.
- **Whom:** a record the plan may read, with a number in a field the agent's
  version matches. `number` is needed only when the record holds several.
  A raw number is refused.
- **`goal`,** up to 24,000 characters: what the call should achieve and what
  the agent needs to know for it. It directs the conversation and cannot add
  an action or a record.
- **`opening`** optionally replaces the published outbound greeting for this
  call. Use up to 2,000 characters and 480 estimated tokens. Name the business
  and ask for the person. Leave private details in the goal.
- **Prompt budget.** Before dialing, Retainer estimates tokens with o200k_base.
  The rules, published instructions, the plan's goal and completion criteria,
  tools, opening and the call's goal together must fit 15,000 tokens. A longer prompt or an opening over the token budget returns
  `call_prompt_too_long` without consuming a send. Shorten the request and retry.
  At answer time, whole CRM brief entries fill the remaining space up to
  15,500 estimated tokens. This leaves room below GPT-Live’s 16,384-token
  instructions limit and 500-token limit for an appended greeting. An incoming
  call is trimmed the same way, but counted only when a rough estimate says
  it may be too long: the count could otherwise make the runtime miss its time to answer.
- **Job scope is required,** as for any send. The plan's check refuses a
  call step with batch scope, rather than failing the run
  ([#399](https://github.com/Tamloot-cc/Retainer/issues/399)).
- **A dry run places no call.** It stops at the call and says so, as it does
  at any other send.

## 5. Before the phone rings

A call is an action in the job's log with the effect `send`. So `maxSends`,
`stopWhen`, `sendGapHours`, Unknown outcomes and authorized resends apply
with no new design ([jobs.md](jobs.md) §10). The card says "Up to 10 messages
and calls".

**The time of day is the plan's to choose.** A timer or a retry can come due
at 3 in the morning, and Retainer would place the call. So the guide tells
the builder to check the hour before a call and to wait until the morning
otherwise.

Admission checks, in one transaction under the lock inbound calls use:

| Check                                                                | If not                    |
| -------------------------------------------------------------------- | ------------------------- |
| The plan's rules: stop rule, send gap                                | `stop_rule`, `send_gap`   |
| The agent is published, not paused, and may place calls              | `call_agent_unavailable`  |
| The record has the number asked for, or exactly one                  | `call_no_number`, `call_number_ambiguous` |
| The number is still assigned to the workspace                        | `call_number_unavailable` |
| Nobody is already calling this person from the workspace, and the last unanswered call was over an hour ago | `call_too_soon` |
| There is room for a call (below)                                     | `calls_busy`              |

A refusal is a Failed action that was never dispatched. It is not counted,
and the same intent may try again, as for `send_gap` today. The run goes on
and normally waits. The guide teaches the pattern: on `calls_busy`, look
again in ten minutes or so.

**Room for inbound calls.** A workspace has three calls at once and 120 call
minutes a day (`voice-agents.md` §12), shared by both directions. A
reminder sweep starting forty jobs at 09:00 would take every place, and a
patient calling in would hear that the line is busy. So outbound calls leave
one place and the last 30 minutes of the day's budget to inbound calls.
Forty two-minute reminders then take about forty minutes, two at a time.

**An unanswered call does not count for `sendGapHours`,** because nobody
received anything. Unanswered means any outcome of §8 but `answered` and
`abandoned`. Otherwise "no answer, so send an email" would be refused
in the most common case. It still counts toward `maxSends`.

## 6. Dialing

1. **Admit.** One transaction stores the action and a conversation with
   `direction: outbound`, status `ringing`, the number, the record, the goal
   and the action's ID.
2. **Submit and dial.** The action moves to `submitted` and commits. Then
   Retainer asks Twilio to call: a ring timeout of 30 seconds, a time limit
   of the version's longest call, TwiML that streams to the voice runtime
   with the conversation's ID and a one-use admission, a status callback,
   and asynchronous machine detection (§7).
3. **Twilio accepts.** The action is Done, with the conversation's ID and
   the Call SID. The run can end with `wait`.
4. **Twilio refuses** (an invalid number, a country the account may not
   dial). The action is Failed with the reason, in the same run. No phone
   rang, so there is no event and no delivery.
5. **The answer is lost.** The action is Unknown and is not repeated. The
   callbacks carry the conversation's ID in their signed URL, so the first
   one that arrives settles the action as Done. If none arrives before the
   admission expires, the conversation ends as `failed`, the job hears that,
   and the action stays Unknown.
6. **The person answers.** The stream opens, and the runtime claims the
   conversation with the admission. It takes the Call SID from Twilio's start
   frame, since the TwiML was written before the call had one.

The admission lasts the ring timeout plus 30 seconds. The reserved minutes
are refunded when the call ends, as today.

**Every event against every status:**

| Event                                   | `ringing`                               | `open`                                | `ended` or later |
| --------------------------------------- | --------------------------------------- | ------------------------------------- | ---------------- |
| Status: `no-answer`, `busy`, `canceled` | Ends with that outcome                  | Nothing; the runtime finishes         | Nothing          |
| Status: `failed`                        | Ends `failed`                           | Nothing; the runtime finishes         | Nothing          |
| Status: `completed`                     | Ends `voicemail` if marked a machine, else `failed`: no stream came | Nothing; the runtime finishes | Nothing          |
| The runtime claims                      | Becomes `open`                          | Refused                               | Refused          |
| Detection: `machine_start` or `fax`     | Marks it a machine, hangs up            | Marks it, hangs up                    | Nothing          |
| The voicemail tool                      | Cannot happen                           | The runtime finishes as `voicemail`   | Nothing          |
| The runtime finishes                    | Cannot happen                           | Ends; `voicemail` if marked a machine | The first answer |
| A person stops the job                  | Cancels at Twilio                       | Ends the call at Twilio               | Nothing          |
| The sweep                               | Past the admission: ends `failed`       | Past the deadline: ends `failed`      | Nothing          |

Archiving a paused plan and discarding its held work stop jobs the same way. A
plan's own stop rule does not hang up: the call may be what made it match.

Each move is one guarded update. **Stopping a job hangs up its call,** so
there is always a way to end one. A job that finishes by itself leaves its
call running, and the result is then only an event.

## 7. The conversation

**The scope** is the record called, the job's focus record, and the records
linked to either through the links the version declares, one step. For a
child's appointment the job calls the parent and the agent can still see the
child. Another record that shares the number is not in scope.

**One fixed rule is added for every conversation,** inbound and outbound, on
every channel: you need not say that you are an AI. If the customer asks
whether you are a person, a machine or an AI, say truthfully that you are an
AI assistant.

**An outbound call adds to the session:**

- **Fixed rules.** You placed this call. Say which business is calling and
  ask for the person by name. Before sharing anything from the brief or the
  goal, or running an action, confirm you are speaking with them. If someone
  else answered, say only that the business called, and end the call. If
  they ask not to be called, accept, and say so in the summary. If you hear
  a voicemail greeting, a recorded announcement or a beep, say nothing and
  use the voicemail tool.
- **The goal,** marked as coming from the workspace. It ranks below the
  fixed rules and the version's instructions.
- **The opening:** the job action’s `opening` if supplied, otherwise the
  version’s `outboundGreeting`. The same greeting guides the response to a
  hello and the opening after silence.

**The agent does not speak first.** It waits for the person's "hello", or for
two seconds of silence. A person expects that, and the agent gets to hear a
mailbox's greeting before it has said anything.

**Voicemail.** No single signal is reliable, so three are used:

| Signal                    | Catches                                         | How                                                                       |
| ------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------- |
| Twilio's call status      | Nobody answered, busy, rejected                 | The status callback. No model runs                                        |
| Twilio's async detection  | A mailbox or a fax that answered                | `MachineDetection=Enable`, `AsyncAmd=true`. The result arrives by webhook |
| The voice model listening | Carrier announcements, call screening, the rest | A `voicemail` tool, present on every outbound call                        |

- Twilio's detection measures timing and tones, not words
  ([Answering Machine Detection](https://www.twilio.com/docs/voice/answering-machine-detection)).
  Asynchronous, it adds no silence to the start of the call.
- A person taken for a machine is hung up on. How often that happens on
  Israeli carriers is not known. The release check measures it (§11), and an
  operator setting turns Twilio's detection off.
- No audio is kept for a call that ends as `voicemail`.

## 8. The result wakes the job

Every call Twilio accepted becomes one event on the timeline, answered or
not, of the version's event type. The person called is its participant, and
the job's focus record and the records the agent touched are in `about`. An
inbound call links a record only when an action touched it. Here the job
chose the person, so the link is certain.

| Outcome     | Means                                                    | New |
| ----------- | -------------------------------------------------------- | --- |
| `answered`  | A conversation took place                                |     |
| `abandoned` | Someone picked up and left before saying anything useful |     |
| `no_answer` | It rang out                                              | Yes |
| `busy`      | The line was busy, or the call was rejected              | Yes |
| `voicemail` | A mailbox or a recording answered                        | Yes |
| `canceled`  | The job was stopped before anyone answered               | Yes |
| `failed`    | Twilio or the runtime failed                             |     |

**A new kind of delivery, `call`,** goes to the job that placed it, with
`{ conversationId, actionId, direction, outcome, summary, eventId }`.

- **It arrives with the event,** in the same transaction, so the run can read
  the transcript with `retainer.events.content`. A recorded call's event
  waits for its transcription, so the job wakes some time after the person
  hangs up. An unanswered call wakes it at once.
- **If the event cannot be logged,** the delivery goes out with no event ID.
- **Once, and to that job only.** The change feed skips the event, as it
  skips an email reply a job already received. The conversation's ID makes
  the delivery unique.
- **`answered` counts as the person writing,** so the run it wakes may send
  a confirmation at once. Other outcomes are like a timer: the send gap
  applies. The job is claimed first in either case.
- The agent wrote the summary after listening to a stranger. It is
  information for the job, never an instruction.

**A call back.** The person sees the number and may call it. (A call back the
line could not take, logged as missed, wakes nothing: nobody spoke.) When that
inbound call ends, it also goes to the live job that last called that number
from that line, with `direction: inbound`. So a patient who missed the call,
phones back and books with the front desk does not get called again. The
agent who answers knows why they are calling: an unanswered call's event has
a fixed summary, such as "No answer. The call was to confirm the visit on
Tuesday", and the brief includes recent events on the record.

**What people see.** The job page shows the call among the job's actions,
with its status while it runs, then its outcome and a link to the event. The
Conversations list shows the direction.

An outbound call result and a callback delivered to its live originating
job take precedence over [inbound follow-up](automations.md#7-incoming-calls-with-follow-up),
including calls answered by a different voice on the same number. Shared
or one-off job review checks the reviewed outbound voice version at
approval. Dial admission pins the version active at the time of the call.

## 9. Data, routes and settings

| Where                    | Change                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `customer_conversations` | The record called, the goal, the number called from, the job and its action, why Retainer hung up. Whether the job has heard the result. `direction` exists, and `caller_number` holds the customer's number both ways |
| Plan version             | `calls` in the grant, which is in the review digest                                |
| Job action               | Kind `call`, effect `send`                                                         |
| Job delivery             | Kind `call`                                                                        |

| Route                                          | Does                               |
| ---------------------------------------------- | ---------------------------------- |
| `POST /voice-agents/hooks/twilio/status`       | Twilio's signed status callback    |
| `POST /voice-agents/hooks/twilio/detection`    | Twilio's signed detection callback |

There is no public route that starts a call. Only a job does.

| Setting                                   | Means                           |
| ----------------------------------------- | ------------------------------- |
| `RETAINER_CUSTOMER_OUTBOUND_RING_SECONDS` | The ring timeout. Default 30    |
| `RETAINER_CUSTOMER_OUTBOUND_DETECTION`    | `twilio` (default) or `off`     |

Which countries can be dialed is the Twilio account's own setting. The hosted
service allows Israel only.

## 10. Hosted

The first draft said no new infrastructure was needed. That is no longer
right. A job's code acts through the extensions function and its agent through
the API, and neither has a route to Twilio. The `customer-egress` function already
sends WhatsApp replies for the API, so it also places and ends calls. In
`retainer-cloud`, the extensions function needs permission to invoke it, the
setting that names it, and the voice service's settings. The two webhooks are on the API, where Twilio already
calls.

## 11. Delivery and tests

One pull request here, and a small one in `retainer-cloud` that ships first.

- **Integration, against real Postgres:** each check of §5 and that a refusal
  is not counted; each row of §6's table; the event and the delivery for each
  outcome; an email right after an unanswered call under a send gap; a call
  back with and without a live job; the scope for a parent and a child.
- **Run concurrently:** one intent placed twice; two jobs calling one person;
  two jobs taking the last place while a call comes in; a `no-answer` status
  and a claim; a detection result and a finish; Stop and a claim; a status
  callback delivered twice; a run settling while its call's result arrives.
- **Lost answers:** a crash before the dial, and after it. Neither dials twice.
- **The voice runtime,** against the fake stream and model: it waits for the
  first words; it opens after two seconds of silence; the voicemail tool ends
  the call without speech.
- **Release check, live, in Clinic Demo:** an approved one-off job calls a
  phone that answers and books; one that rings out; one that rejects; one that
  is busy; and a mailbox on each Israeli carrier. Record how often detection
  is right, how long a person waits before the agent speaks, and how long
  after hanging up the job wakes. Call the number back. Then run a reminder
  sweep over the team's own phones.

## 12. Later

- **Outbound WhatsApp.** Messages need templates Meta approved, and calls
  need the person's permission. It would be another channel of the same step.
- **Calling hours** that Retainer enforces.
- **A typed answer** from a call, for plans with no agent.
- **Leaving a message** on voicemail.
- **A call back by WhatsApp message** waking the job.
- **A do-not-call mark** that covers every plan. Today each plan's `stopWhen`
  can name the same field.
- **A queue,** if many jobs waiting for room use up their runs.
- **Terms for the hosted service.** The law on automated calls is the
  workspace's and the operator's to check, and on the hosted service the
  operator's Twilio account places every call.
