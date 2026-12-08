# Customer agents, outbound calls: spec

Status: **proposed**, 2026-12-08. Nothing here is built.

Builds on [customer-agents.md](customer-agents.md), whose §14 lists
"conversations the agent starts" as later. This is the first version of
that: a person asks a published agent to phone one contact. If accepted,
it amends:

- `customer-agents.md` §4.1 (a version says whether it may place calls),
  §5.1 (one more fixed rule, for every conversation), §5.2 and §5.3 (an
  outbound call's path through the statuses), §7 (the scope comes from a
  record, not a number), §10 (four more outcomes), §11 (new routes) and
  §14 (what is still later).
- `packages/voice`: who speaks first, and a way to end on voicemail (§6).
- `docs/self-hosting.md`: the two new webhooks and Twilio's country
  settings (§9).

What does not change: the definition, the actions, the conversation token,
the recording pipeline, the event, and who the agent writes as.

## 1. The idea on one page

On a published agent's page a person presses **Call a contact**, picks a
record, optionally writes what this call is for, and presses **Call**.
The contact's phone rings from the agent's number. The agent says who is
calling, asks for the contact, and carries out the request with the
version's knowledge and actions. The call becomes an event on the
contact's timeline, as an inbound call does.

```
 person ─▶ POST /v1/customer-agents/:id/calls ─▶ conversation (outbound, ringing)
                                                      │ after commit
                                                      ▼
                                   Twilio dials ─▶ contact's phone
                                      │ answered: <Connect><Stream>
                                      ▼
                             voice runtime ── claim, actions, finish ──▶ API
                                      │
       Twilio status and AMD callbacks ─────────────────────────────────▶ API
```

Everything after the stream opens is the inbound path of
`customer-agents.md` §5.3, steps 2 to 6.

## 2. Decided and proposed

From the product owner, 2026-12-08:

- **The workspace decides what its calls are for.** The product sets no
  rule on service or sales calls, and adds no consent field, calling hours
  or per-contact cap in this version (§8).
- **A person starts each call, for one contact.** Routines and enrollments
  starting calls stay later (§11).
- **Voicemail: the agent hangs up** and leaves no message.
- **The agent need not say it is an AI, and never denies it.** Asked
  whether it is a person or a machine, it answers truthfully (§4).
- **Recording is on by default,** as for inbound calls. A version can turn
  it off.
- **Terms for the hosted service are deferred** (§11).

Proposed here:

- A version says whether it may place calls, so an admin decides that at
  publish (§3).
- The scope is the chosen record and its declared links, not every record
  that shares the number (§4).
- The conversation is stored before Twilio is asked to dial, and a dial
  with an unclear result is never repeated (§5).
- Voicemail is detected by three signals together (§6).
- Every call Twilio accepted becomes one event, answered or not (§7).

Considered and not chosen:

- **A routine tool first** (`customer-agents.md` §14). It needs a typed
  answer, suspend and resume, and a retry policy. A button needs none of
  them, and the tool can later call the same start route.
- **Twilio's synchronous detection.** It holds the call silent for several
  seconds until it decides, and people hang up
  ([AMD FAQ](https://www.twilio.com/docs/voice/answering-machine-detection-faq-best-practices)).
- **Leaving a message.** It needs `DetectMessageEnd`, a per-version
  message and a rule for what a message may reveal. Later.

## 3. Starting a call

**The version.** The voice channel gains two settings:

| Setting         | Holds                                                           |
| --------------- | --------------------------------------------------------------- |
| Outbound        | Whether people may have this agent place calls. Off by default  |
| Outbound opener | Optional: a line on how to open a call it placed                |

Versions published before this are off. The publish screen adds a line
when it is on: "People in this workspace can have this agent call a
contact. Whoever picks up can hear: …, and can change: …".

**The form.** On the agent's page, **Call a contact** asks for:

| Field   | Holds                                                                       |
| ------- | --------------------------------------------------------------------------- |
| Contact | One record of a type the version matches, with a number in a match field    |
| Number  | Asked only when the record holds several                                    |
| Request | Optional, up to 2,000 characters: what this call should achieve             |
| From    | Asked only when the agent has several assigned numbers                      |

- The request is optional because an agent can be built for one outbound
  job ("confirm tomorrow's appointment"). Then its instructions are enough
  and the form is a contact and a button.
- The request is given to the agent as the purpose of the call. It directs
  the conversation. It cannot add an action or a record.

**Who may start one.** A signed-in person with `write` who can see the
record, as for a preview (`customer-agents.md` §11). Agents and API keys
cannot in this version. The person is stored on the conversation and shown
on the event.

**What the start checks,** in one transaction, under the phone lock that
inbound admission uses:

1. The agent is published, not paused, and its active version allows
   outbound calls.
2. The record is visible to the person and the number is in one of the
   version's match fields.
3. The agent has an assigned phone number to call from. A WhatsApp call is
   never placed.
4. No other outbound call to this number is ringing or open.
5. The existing limits (§8).

It then stores the conversation, with `direction: outbound`, status
`ringing`, the number, the record, the request and the person, and answers
with its ID. A repeated start with the same idempotency key returns the
first conversation.

## 4. The scope and the session

**The scope** is the chosen record, plus the records linked to it through
the links the version declares, one step. Another record that holds the
same number is not in scope: the person chose whom to call.

**The brief** is built as today. It includes earlier conversations with
this agent on this number, in both directions.

**One fixed rule is added for every conversation,** inbound and outbound,
on every channel: You need not say that you are an AI. If the customer
asks whether you are a person, a machine or an AI, say truthfully that you
are an AI assistant. A version's instructions cannot change this, as they
cannot change the other fixed rules (`customer-agents.md` §5.1).

**The session** has three additions for an outbound call:

- **Fixed rules,** after Retainer's existing ones: You placed this call.
  Say which business is calling and ask for the contact by name. Before
  sharing anything from the brief or running an action, confirm you are
  speaking with them. If someone else answered, say only that the business
  called, and end the call. If you hear a voicemail greeting, a recorded
  announcement or a beep, say nothing and use the voicemail tool (§6).
- **The purpose:** the person's request, marked as coming from the
  workspace's team. It ranks below the fixed rules and the version's
  instructions.
- **The opening** is `{ outbound: true, opener? }` in place of the
  greeting.

**A call back.** The contact sees the agent's number. Calling it reaches
the agent's inbound line, and the brief shows the earlier outbound call
and its summary, so the agent knows why they are calling.

## 5. Dialing

1. **After the start commits,** the API asks Twilio to call: `To` the
   contact, `From` the agent's number, a ring timeout of 30 seconds, a
   time limit of the version's longest call, inline TwiML that streams to
   the voice runtime with the conversation's ID and a one-use admission,
   a status callback for the end of the call, and asynchronous answering
   machine detection (§6). The fallback line after the stream is the one
   inbound calls use.
2. **Twilio accepts.** The API stores the Call SID.
3. **Twilio refuses** (an invalid number, a country the account may not
   dial). The conversation ends as `failed`, the person sees the reason,
   and no event is logged, because no phone rang.
4. **The answer is lost,** or the API dies between the commit and the
   dial. The call is not placed again. Both callbacks carry the
   conversation's ID in their signed URL, so they settle the conversation
   even without a stored Call SID. If none arrives, the sweep ends it as
   `failed` when its admission expires.
5. **The contact answers.** Twilio opens the stream. The runtime takes the
   Call SID from Twilio's start frame and claims the conversation with the
   admission, as for an inbound call.

The admission lasts the ring timeout plus 30 seconds, not 60 seconds. The
reserved call time covers the ring and the call, and unused time is
refunded when the call finishes, as today.

**Every event against every status:**

| Event                                   | `ringing`                                 | `open`                                  | `ended` or later |
| --------------------------------------- | ----------------------------------------- | --------------------------------------- | ---------------- |
| Twilio accepts the dial                 | Stores the Call SID                       | Stores the Call SID                     | Stores it        |
| Twilio refuses the dial                 | Ends `failed`, no event                   | Cannot happen                           | Nothing          |
| Status: `no-answer`, `busy`, `canceled` | Ends with that outcome, logs the event    | Nothing; the runtime finishes           | Nothing          |
| Status: `failed`                        | Ends `failed`, logs the event             | Nothing; the runtime finishes           | Nothing          |
| Status: `completed`                     | Ends `failed`: answered, no stream came   | Nothing; the runtime finishes           | Nothing          |
| The runtime claims                      | Becomes `open`                            | Refused; the admission is used          | Refused          |
| Detection: `machine_start` or `fax`     | Marks the call as a machine, hangs up     | Marks it, hangs up                      | Nothing          |
| Detection: `human` or `unknown`         | Nothing                                   | Nothing                                 | Nothing          |
| The voicemail tool                      | Cannot happen                             | The runtime finishes as `voicemail`     | Nothing          |
| The runtime finishes                    | Cannot happen                             | Ends; `voicemail` if marked a machine   | The first answer |
| The person presses **Hang up**          | Cancels at Twilio; the status settles it  | Ends the call at Twilio                 | Nothing          |
| The sweep                               | Past the admission: ends `failed`         | Past the deadline: `failed`, as today   | Nothing          |

Each move is one guarded update, so a status callback and a claim that
arrive together settle on one of them.

## 6. Detecting voicemail

No single signal is reliable, so three are used.

| Signal                    | Catches                                           | How                                                                      |
| ------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------ |
| Twilio's call status      | Nobody answered, busy, rejected                   | The status callback. The stream never opens and no model runs            |
| Twilio's async detection  | A mailbox or a fax that answered                  | `MachineDetection=Enable`, `AsyncAmd=true`; the result arrives by webhook |
| The voice model listening | What detection missed: announcements, screening   | A runtime tool, `voicemail`, present on every outbound call              |

- **How Twilio decides.** It listens to the first seconds of the answering
  side. A person says a short "hello" and waits. A mailbox talks for
  several seconds, or beeps. It reports `human`, `machine_start`, `fax` or
  `unknown`
  ([Answering Machine Detection](https://www.twilio.com/docs/voice/answering-machine-detection)).
  It measures timing and tones, not words, so it does not depend on the
  language.
- **Asynchronous,** so the contact is connected to the agent at once and
  hears no silence while Twilio decides.
- **The agent does not speak first.** On an outbound call the runtime
  waits for the contact's first words, or two seconds of silence, before
  the model opens. A person expects that, detection needs to hear the
  answering side, and the model gets to hear a mailbox's greeting before
  it has said anything.
- **On `machine_start` or `fax`** the API marks the conversation and ends
  the call at Twilio. The conversation's outcome is then `voicemail`,
  whatever the runtime reports.
- **The model's tool** covers a wrong `human` or `unknown`: a carrier's
  "the subscriber is unavailable" recording, a call-screening prompt, a
  short mailbox greeting.
- **A person taken for a machine** is hung up on. Twilio says its accuracy
  is lower outside the United States. The release check measures it on
  Israeli carriers (§10), and an operator setting turns Twilio's detection
  off, leaving the model's tool.
- **No audio is kept** for a call that ends as `voicemail`.

## 7. The result

Every call Twilio accepted becomes one event, of the version's event type,
with `direction: outbound`, the contact as a participant, the person who
started it, and the request in its details. An unanswered call has no
text, as a missed inbound call has none. An answered call is recorded
when the version records calls, which is the default, and goes through the
recording pipeline as an inbound call does (`customer-agents.md` §10).

| Outcome     | Means                                                    | New |
| ----------- | -------------------------------------------------------- | --- |
| `answered`  | A conversation took place                                |     |
| `abandoned` | Someone picked up and left before saying anything useful |     |
| `no_answer` | It rang out, or was rejected                             | Yes |
| `busy`      | The line was busy                                        | Yes |
| `voicemail` | A mailbox or a recording answered                        | Yes |
| `canceled`  | The person hung up before anyone answered                | Yes |
| `failed`    | Twilio or the runtime failed                             |     |

The summary of an answered call says what came of the request. The form
shows the call's status while it runs (Ringing, In call) and then its
outcome with a link to the event. A typed answer for code is later (§11).

## 8. Limits

No limit is added for outbound calls, by decision (§2). These apply
because they already guard the operator's cost:

- The length of a call, the silence that ends one, and the writes in one
  conversation.
- Three calls at once per workspace, 120 call minutes per workspace a day,
  and the deployment's daily minutes. Outbound and inbound calls share
  them. Over one, the start is refused with the reason and no conversation
  is stored.
- One outbound call to a number at a time (§3).

Which countries can be dialed is Twilio's own account setting (voice
geographic permissions), set by the operator. The hosted service allows
Israel only. A refused country is a refused dial (§5).

## 9. Routes, data and settings

| Route                                           | Does                                                 |
| ----------------------------------------------- | ---------------------------------------------------- |
| `POST /v1/customer-agents/:id/calls`            | Start a call: record, number, request, key           |
| `GET /v1/customer-conversations/:id`            | One conversation's status and outcome                |
| `POST /v1/customer-conversations/:id/hang-up`   | End a ringing or open outbound call (starter, admin) |
| `POST /customer-agents/hooks/twilio/status`     | Twilio's signed status callback                      |
| `POST /customer-agents/hooks/twilio/detection`  | Twilio's signed detection callback                   |

`customer_conversations` already has `direction`. It gains the record
called, the request, the person who started the call, the idempotency key
and the detection result. `caller_number` holds the customer's number in
both directions.

| Setting                                  | Means                                         |
| ---------------------------------------- | --------------------------------------------- |
| `RETAINER_CUSTOMER_OUTBOUND_RING_SECONDS` | The ring timeout. Default 30                  |
| `RETAINER_CUSTOMER_OUTBOUND_DETECTION`   | `twilio` (default) or `off` (§6)              |

Outbound calls work when phone lines do (`customer-agents.md` §13). The
hosted service needs no new infrastructure: the two webhooks are on the
`api` function, at the public origin Twilio already calls.

## 10. Delivery and tests

One pull request in this repository.

- **Integration, against real Postgres:** each check of §3; the scope of a
  record that shares its number with another; each row of §5's table; each
  outcome's event; the budget refunded after an unanswered call.
- **Run concurrently:** the same start twice with one key; two starts to
  one number; a `no-answer` status and a claim; a detection result and a
  finish; a hang-up and a claim; a status callback delivered twice.
- **The voice runtime,** against the fake stream and model: it waits for
  the first words; it opens after two seconds of silence; the voicemail
  tool ends the call without speech; the Call SID comes from the start
  frame.
- **Release check, live:** call a phone that answers, one that rings out,
  one that rejects, one that is busy, and mailboxes on each Israeli
  carrier. Record how often detection is right, and how long a person
  waits before the agent speaks. Call back the agent's number and check
  that it refers to the earlier call.

## 11. Later

- **Calls started by code:** a tool for routines, enrollments and the
  chat, with a typed answer and suspend and resume
  (`customer-agents.md` §14).
- **Limits a workspace can set:** a consent field on the record, a
  do-not-call mark the agent can set when asked, calling hours in the
  contact's time zone, a cap per contact.
- **Retries** after no answer, and **leaving a message** on voicemail.
- **Call** from a record's page, and calling several contacts.
- **Outbound WhatsApp:** messages need templates Meta approved, and calls
  need the contact's permission.
- **Terms for the hosted service.** The law on automated calls is the
  workspace's and the operator's to check, and on the hosted service the
  operator's Twilio account places every call. Whether the hosted service
  sets its own terms for outbound calls is deferred.
