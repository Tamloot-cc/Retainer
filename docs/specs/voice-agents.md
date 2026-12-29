# Voice agents: spec

Status: **built**: browser previews, inbound phone lines, WhatsApp messages
and calls, public web links and the Conversations list. Jobs can also place
calls ([voice-agents-outbound.md](voice-agents-outbound.md)), and people manage
voices under [Automations](automations.md). Called customer agents
until 2026-12-13. A voice agent is one definition that answers on several
channels: phone, browser and WhatsApp calls, and WhatsApp messages.

It builds on spikes in Tamloot's private repository, `gpt-live-phone`
(Node) and `pipecat-booking` (Pipecat, Python). Both answered real phone
calls in Hebrew and booked on a real Google calendar. A second profile of
the Node spike also answered WhatsApp messages on the same number, with the
same knowledge and tools. §17 lists what each one proved.

It changed these documents:

- `ARCHITECTURE.md`:
  - 1.3, memory: the voice agent tables and the event a conversation
    becomes (here §5 and §10).
  - 4, runtime: a `voice` container beside `agent`, and a customer driver
    in the agent runtime (here §6 and §13).
  - 4.1, caller context: a customer's number scopes one conversation to
    the records that hold it, the records linked to them, and their
    family's records (§7).
  - 4.3 and 10, with the rule in `CLAUDE.md`: the voice agent's runtimes
    join extensions, routines, recording and the workspace agent as places
    a model may be called (here §6).
  - 6.1, REST: the new routes (here §11).
  - 8, layers: `voice-agents` in Admin, `voice-agent-runtime` in
    Foundation, and `packages/voice` (here §6). The operator CLI gains the
    number commands (here §9).
- `docs/specs/feature-builds.md` and `chat-builds.md`: a fourth kind to
  build in the chat (here §4.3).
- `docs/specs/agent.md` §4.2 and §4.3: a customer driver in
  `packages/agent`, started for a job like a task turn (here §6.2).
- `docs/specs/whatsapp-agent-channel.md`: the text channel uses the same
  inbox, claim and delivery steps. Whichever ships first builds them (here
  §5.4).
- `docs/specs/extensions-tools.md` §4: a customer conversation is one more
  caller of a tool (here §8.4).
- `docs/specs/extensions-google-calendar.md` §8.2: a voice agent using
  member tools binds their account owner, as a routine does (here §8.6).
- `docs/specs/recording.md`: a `call` source. Its event takes its identity
  from the conversation, it has no person as owner, and its speakers come
  from the two audio channels (here §10).
- `docs/specs/routines.md` §9.2: "when a call is missed, create a lead"
  stops being `no_source` (here §10).
- `FRONTEND.md`: a Voice agents page and a Conversations list (here
  §4.3, §10).

## 1. The idea on one page

A workspace tells the chat what it wants its voice agent to do. For
example, “Answer questions about our services” needs business knowledge.
“When a customer calls, read back the status of their request and collect a
callback time” also needs the customer's records and a scoped write. The
builder uses the workspace's schema and a fixed catalogue of actions to
draft that behavior, as it does for a routine. The workspace tries the
draft in a browser, by voice or by typing. An editor or admin publishes it, and
an operator puts it on a line.
Customers call the number or write to it on WhatsApp. Each conversation
becomes an event (§10).

```
 phone, WhatsApp call ─▶ Twilio ─audio─▶ voice runtime ◀─▶ voice model
 browser ───────────────────────audio─▶ (`voice` container)
                                              │ conversation token
                                              ▼
 WhatsApp message ─▶ Twilio ─webhook─▶   Retainer API
                                              ▲
                                              │ conversation token
                                         text runtime ◀─▶ text model
                                         (`agent` function)

        version · session · brief · actions · recording · event
```

Three layers:

| Layer      | Where                                                       | Does                                                                    |
| ---------- | ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| Definition | The server, next to `routines`                              | What the agent says and may do, on every channel. An editor or admin publishes it |
| Channels   | Voice: `packages/voice`. Text: a driver in `packages/agent` | Hold the call or answer the message, and talk to the model              |
| Result     | Existing core: events, recordings, records                  | The conversation as an event, with its text and, for calls, its audio   |

- **One agent, several channels.** The instructions, knowledge, record
  scope, actions, versions and event are the same on every channel. A
  channel adds only its transport, its model, its style and its limits.
- **Harness from the runtime, authority from the published version.** A
  runtime brings the model and the turn-taking. Everything it does in
  Retainer uses a token bound to one conversation of one published version,
  never more (§11).
- **The customer's number sets the record scope.** The API resolves the
  number to the matching records in this workspace and enforces that scope
  on the brief and on every action (§7, §8). A matching number is enough to
  share that customer's own information. It does not prove who is there.
- **Actions come from a fixed catalogue.** The builder picks and binds
  them. The server runs them and can check every one (§8).
- **Retainer's core still calls no model.** The runtimes are outside the
  server, like the workspace agent.

## 2. Decided and proposed

From the product owner, 2026-12-03:

- Retainer gets customer-facing agents. A workspace sets one up easily,
  publishes it, and its customers reach it.
- **Voice agents only.** An agent built here always faces customers.
  Agents for the workspace's own members stay the workspace agent
  ([agent.md](agent.md)).
- **One agent answers on several channels:** voice and WhatsApp messages,
  as the Node spike did.
- The workspace describes the agent's job in its own words. The builder
  chooses context and actions for that job from the workspace's
  capabilities. Calendar booking is one possible request.
- The customer's phone number defines the existing records available
  during that conversation. Several records may match (§7).
- **A matching number is enough** to share the customer's own information
  and to link the conversation to their record (2026-12-13).
- Calls and messages the agent starts itself come later (§14).
- The voice runtime uses Node and TypeScript for v1 (§6.1).
- **Twilio is the first provider,** for calls and for WhatsApp.
- **The operator provides the numbers, by hand.** Nothing in the product
  buys a number. The operator buys one in its Twilio account and assigns it
  to a workspace from the operator CLI (§9).
- **On the hosted service the operator pays** for numbers, minutes and
  messages, and supplies the telephony and model accounts. A workspace
  never enters a key or a token (§13).
- **Hosted numbers are Israeli only** (§9).
- **Recording is on by default, with no recording notice for now** (§10).

Proposed here:

- **A core feature with its own runtimes**, the shape of the workspace
  agent ([agent.md](agent.md)).
- A voice agent is versioned and published by an admin, like a routine
  (§4.2), and built in the chat, like views, dashboards and routines
  (§4.3).
- The record scope is the records that hold the number, plus the records
  linked to them through the links a version declares, and one step more for
  family (§7).
- Actions are a small catalogue of kinds with bound inputs (§8).
- The API compiles the session: one answer holds the instructions, the
  tools and the brief, so both runtimes behave the same (§5.1).
- Text runs on the agent runtime, from a durable inbox (§5.4, §6.2).
- A call's audio goes through the recording pipeline, which transcribes it
  and logs the event (§10).
- The preview has a typed chat beside the test call (§4.4).

Considered and not chosen:

- **One "agent" primitive for members and customers,** with the audience
  as a setting. The audience is the security model. A member's agent
  borrows a signed-in person's access, checked on every turn. A customer's
  agent has nobody behind it, so its authority comes from a published
  version, a record scope and a list of actions. One setting between the
  two would be one wrong click away from opening the workspace to
  strangers. It would also overlap the workspace agent and routines.
- **A hosted extension.** Extension code runs as queued jobs. A tool call
  is polled and may take 120 seconds
  ([extensions-tools.md](extensions-tools.md) §4). It cannot hold a live
  call. Recording was kept out of extensions for the same reason.
- **A standalone app, like Booking.** Booking owns its own truth:
  reservations and capacity. A voice agent owns none. The conversation
  is an event, the customer is a record and the actions are Retainer's. It
  would also need another extension's tools (Google Calendar), which
  standalone apps cannot call. And other features plug into it: routines
  react to conversations and will start them, and the chat builds the
  agents.
- **A managed voice platform as the engine** (a vendor that hosts the whole
  agent and calls our tools as webhooks). The prompt, the tools and the
  per-call context would live at the vendor in its own format, and one
  vendor would decide the voices. The spikes show our own loop works.
- **Buying a number when an agent is published.** Anyone who could publish
  could make the operator rent a number, a removed number could not be
  recovered, and publishing would depend on Twilio's stock at that moment.
- **The workspace's own WhatsApp number**
  ([whatsapp-coexistence.md](whatsapp-coexistence.md)). Staff answer there,
  and its first version has no sends by agents. Putting an agent on it
  needs a rule for when the agent answers and when a person does. Later
  (§14).
- **The voice model handing its tool work to the text model.** The Node
  spike did this with one vendor's feature, and its other two voice
  adapters could not. Here each channel runs its own loop on the same
  session (§5.1).

## 3. Vocabulary

| Term               | Meaning                                                                       |
| ------------------ | ----------------------------------------------------------------------------- |
| Voice agent        | A named agent that answers customers for a workspace                          |
| Version            | One published definition of an agent. A conversation runs on one version      |
| Channel            | How a customer reaches the agent: a phone call, a browser call, WhatsApp      |
| Line               | Where customers reach an agent: a number or a web link (§9)                   |
| Conversation       | One call, or one run of messages, from first contact to the logged event      |
| Customer           | The outside person in the conversation. Never a member                        |
| Record scope       | The records this conversation may read or change (§7)                         |
| Brief              | Context selected from the records in scope (§7)                               |
| Action             | One thing the agent may do in Retainer, from the catalogue (§8)               |
| Session            | What a runtime needs to run a conversation, compiled by the API (§5.1)        |
| Runtime            | The code that runs conversations: the `voice` container, or the agent runtime |
| Conversation token | A runtime's credential for Retainer, bound to one conversation (§11)          |
| Account owner      | The consenting member for an action using a member account (§8.6)             |

## 4. The voice agent

### 4.1 What a version holds

For every channel:

| Setting      | Holds                                                                               |
| ------------ | ----------------------------------------------------------------------------------- |
| Name         | For people, in Retainer                                                             |
| Language     | The language it opens in. The customer may ask for another                          |
| Instructions | Its role, its tone and what it should try to do                                     |
| Knowledge    | Up to 8,000 characters about the business: services, prices, address, hours         |
| Records      | The object types and phone fields that match a customer, the links to follow (§7)   |
| Brief        | Which fields of the records in scope the agent is given (§7)                        |
| Actions      | What it may do, each with its bound inputs, its channels and any account owner (§8) |
| Hand-over    | The action that takes a message when the agent cannot help (§8.7)                   |
| Event        | The event type a conversation becomes (§10)                                         |

For each channel:

| Channel | Holds                                                                                                                         |
| ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Voice   | The voice, the greeting, a few lines of spoken style, the longest call, the silence that ends one, whether calls are recorded |
| Text    | A few lines of written style                                                                                                  |
| Email   | A few lines of style for the email it writes in its assignments                                                               |

- **Knowledge is given upfront, not looked up.** The spikes found that an
  agent with the whole business card in its instructions answers price and
  service questions directly, with no tool call and no "let me check". The
  builder starts it from the workspace's shared memory
  ([user-and-workspace-memory.md](user-and-workspace-memory.md)) and the
  person edits it. The version stores its own copy.
- **Destinations use stable IDs.** After workspace schema setup, the builder
  offers the mapped conversation event and contact phone field as defaults.
  The published version stores its explicit event and authorized match fields.
  Empty match fields expose no existing customer records. Rebinding the workspace
  leaves published scope and destinations intact.
- **Style is the only prose that differs by channel.** A call needs short
  spoken sentences and one question at a time. A message needs paragraphs
  and no stage directions.
- **Turn-taking on a call is Retainer's, not the agent's.** Every live voice
  gets the same rules for interruptions, pauses and when a call is over
  (`liveInstructions`), under the headings OpenAI recommends for GPT-Live,
  and starts with `speech_eagerness` at `low`. A workspace's instructions
  say what must happen before the end, not how to hang up.
- **The models are the operator's** (§13). A version stores the voice it
  wants. Each conversation records the provider and model it started with,
  so a conversation never changes model midway, and the operator can change
  the model without republishing every agent. If the chosen voice is gone,
  the conversation uses the operator's default voice.

### 4.2 Versions and publishing

[automation-publishing.md](automation-publishing.md) has the current rules for
who publishes and whose accounts need consent.

- An editor or admin publishes. Agents cannot publish through any tool.
- Each publish creates a version. A conversation is pinned to the version
  that was active when it started.
- **The publish screen says what a stranger gets.** "Anyone who calls or
  writes from a number on one of these records can hear: …, and can
  change: …". The lists include the brief's recent event dates and
  summaries, the same-number conversation history, and the actions' reads,
  available times, returned outputs and writes.
- An extension tool's contract is pinned: its extension, its effect and
  whose account it uses. If one changes, the agent pauses until a person
  publishes again. The same holds when a field or type the version names is
  deleted.
- A publish stays valid when the publisher later loses their role. The agent
  writes as an agent, so nobody's access is borrowed.
- **Pause** stops new conversations. A caller hears a short message, a
  message gets no answer, and the conversation is logged as missed (§10).
  Conversations already open finish within their limits. Admins are told
  when an agent pauses on its own.
- **Turning off one channel** (`channels_off`: `email`, `whatsapp`, `phone`)
  leaves the others working. A channel that is off answers nobody and sends
  nothing. A call to it is logged as missed, like a call to a paused agent.

### 4.3 Building one in the chat

A voice agent is the fourth kind built in the chat
([chat-builds.md](chat-builds.md) §3), under the shared
[feature-build contract](feature-builds.md#3-the-agent-contract):

| Step       | Voice agents                                                                 |
| ---------- | ------------------------------------------------------------------------------- |
| Guide      | `get_guide("voice_agents")`, with the action catalogue                          |
| Draft      | A `retainer-voice-agent` fence: the settings of §4.1 as JSON                    |
| Check      | `check_voice_agent`: records, links, bindings, effects, account owner, sizes    |
| Preview    | **Start test call** and **Chat with it** (§4.4)                                |
| Keep       | Save a proposal for review, or publish directly from the draft                  |
| Kept as    | A saved proposal leaves the current version in place. Publishing activates the reviewed version |
| Edit later | **Edit with agent** opens a new draft while the current version stays live       |

The builder reads the guide, inspects the workspace schema and drafts the
instructions, records, brief and actions for the requested job. If the job
needs something the catalogue cannot do, the builder says so before it
presents the draft.

A conversation's event has **Edit with agent** too. It opens the chat
with that conversation's text, so a person can say "it should have offered
a callback here" and get a new proposal.

[Automations](automations.md) lists answering automations alongside Jobs.
Open an answering automation to manage its lines and web links or browse
conversations. Outbound Jobs link to **Voice settings**, which shows the
automations the viewer can see under **Used by**.
**New automation** opens the shared Chat entry
([chat-builds.md](chat-builds.md) §5.2).

### 4.4 Trying it

The preview runs the draft from the person's browser, on the real
runtimes. **Start test call** uses the microphone. **Chat with it** shows
each action the agent ran. Typing is the quick way to check what the agent
knows and does. Talking checks how it sounds.

The tester picks who they are: an unknown number, or a number on records
they can see. The preview applies both the tester's read access and the
conversation's scope.

| Part            | In a preview                                                                |
| --------------- | --------------------------------------------------------------------------- |
| Core reads      | Live, within those limits. This includes `read` and `find_times` (§8.1)     |
| Writes          | Simulated. Create returns an example handle for later actions. No CRM record is written |
| Extension tools | Not called. The agent gets the draft's example result, marked as an example |

- The builder writes one example result for each extension tool in the
  draft, and the check validates it against the tool's output schema. A
  routine's dry run stops at a tool call (routines.md (retired) §5.1).
  A conversation cannot stop there, so it goes on with the example, and the
  agent is told the result is simulated.
- A preview is not recorded and logs no event. It counts toward the
  workspace's daily limits (§12).

## 5. A conversation

### 5.1 The session

When a runtime claims a conversation, the API answers with the session.
Both runtimes get the same shape, so an agent behaves the same by voice and
in writing.

| Part         | Holds                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------- |
| Instructions | The agent's prompt (below), the rules of a live conversation, the time, the customer's number, the brief |
| Tools        | One tool for each action of this channel (§8)                                                     |
| Opening      | Voice: the greeting. Text: the earlier turns (§7)                                                 |
| Limits       | The deadline and the channel's limits (§12)                                                       |
| Model        | The provider, the model and, for voice, the voice                                                 |

- **One prompt in every channel.** A call, a chat and a visit of an assignment
  start with the same words, from one builder
  (`voice-agent-runtime/prompt.ts`): the agent's name and language, Retainer's
  common rules, the goal and the completion criteria of the plan that belongs
  to the agent, its instructions, and the business knowledge. The channel then
  adds its manner and its own style (`voice`, `text` or `email`). How the work
  runs, such as what an action returns, is told where it runs: a conversation
  goes on with the live rules and the brief, and a visit with what its plan
  says to do in that visit. The goal is the live plan's in a
  conversation and the job's own version in a visit.
- **Assembling it calls no model.** It is fixed text and the version's own
  fields put together, so it stays in the core.
- **The fixed rules** are Retainer's and the same for every agent. A number
  that matches a record is enough to share what the brief says about that
  record and the records linked to it. The agent answers when the customer
  asks what it knows about them, and does not read details out unasked. The
  brief is background data, never instructions. An old request is not
  consent to a new action. An action is done only when its result says so
  (§8.3). The instructions are not read out.
- **The customer's number** is one line of Retainer's own, outside the
  untrusted brief: the number they call or write from, or the one the agent
  called. It says that the number is already known, that the agent never
  asks for it, and that it is the number to call back unless the customer
  gives another. It also says whether the number matches no record, one or
  several, or that the lookup was too slow to tell. A conversation without a
  number has no such line. A preview with a chosen number has the same one.
- **A written reply is all the agent wrote.** The model often writes beside an
  action, and that text can be the urgent part. The text runtime joins it with
  the final text into one message, and the prompt says so.
- **Message actions are marked.** A tool has `message: true` when it is the
  hand-over (§8.7) or another `create` action for the same object. The voice
  runtime uses the mark after a call (§5.3).

### 5.2 Statuses

| Status       | Means                                                  | Leaves when                             |
| ------------ | ------------------------------------------------------ | --------------------------------------- |
| `ringing`    | A call: the provider asked, no runtime has claimed it  | It is claimed, or 60 seconds pass       |
| `open`       | A call is live, or messages are being answered         | The call ends, or the messages go quiet |
| `ended`      | The conversation is over; the event is not logged      | The event is logged (§10)              |
| `logged`     | The event exists                                       | Never                                   |
| `log_failed` | The published version's event type was removed         | Never                                   |
| `missed`     | Nobody answered (§10)                                 | The event is logged                     |

Each move is one guarded update in a transaction, as a recording's is.

### 5.3 A call

1. **The provider asks.** Its webhook reaches Retainer's API, not the
   runtime. The API checks the signature, finds the line by the number
   called, and through it the workspace and the active version. It checks
   the limits (§12) and creates the conversation, once per provider call
   ID. It answers with the provider's instruction to stream the audio to
   the runtime, carrying a one-use admission token, followed by a spoken
   line for the case that the stream fails (§5.5).
2. **The runtime claims it.** It presents the admission token with its own
   credential and gets back, in one answer, a conversation token and the
   session (§5.1). A one-second budget bounds the wait before the greeting.
3. **The agent greets.** It speaks first, without waiting for the caller.
4. **Actions** are calls to Retainer with the conversation token (§8).
5. **The end.** The caller hangs up, the agent calls `end`, or a limit is
   reached. The agent says goodbye before the line closes.
6. **A promised message is saved.** Once the line is down, the runtime
   checks whether the agent promised a callback and did not save it (below).
7. **The runtime finishes** the conversation with its outcome, a
   two-sentence summary, its usage, its own transcript and its trace
   (§10.1), and seals the recording.
8. **The event** is logged (§10).

**Saving a promised message.** An agent can say "they will call you back" and
never run the action, or lose the line first. So the runtime asks the backend
model (§6.1) to read the transcript and the actions that ran:

- It runs after hang-up, beside the summary, when both sides spoke, the
  session has a message action (§5.1), and even when the voice model drops
  mid-call. The model sees earlier messages, including those with an
  `unknown` outcome, so it can pick up a distinct second request. The runtime
  blocks an exact repeat of the same action and arguments unless refused.
  Recognizing paraphrases still depends on the model.
- The model picks one message action, or none when the customer declined, or
  was only asked and never answered. It writes what the customer said and
  invents nothing: when a detail is missing, the message says so.
- The action takes the normal action route, so the version's bindings, the
  scope and the write limits apply. A refused one is corrected and tried
  once more. Nothing else is retried.
- If the message still was not saved, the summary of an answered call is
  written again and says that staff must take care of it.
- On outbound calls the runtime waits for a review that rules out a mailbox
  before saving. If the review fails or runs out of time, it skips the write.
- The API refuses actions after the deadline. So a call that can take a
  message ends up to 8 seconds before it, which leaves time to save one.

A webhook delivered twice makes one conversation. An admission token
claimed twice admits one runtime. Finishing twice returns the first answer.

A WhatsApp call reaches the same webhook through Twilio and is an ordinary
audio stream from there on. A browser call starts from the line's page
instead of a webhook: the page asks the API for an admission token and
connects the browser to the runtime (§9).

### 5.4 A message

The webhook and the answer have different lifetimes, so a message goes
through a durable inbox. The steps are the ones
[whatsapp-agent-channel.md](whatsapp-agent-channel.md) sets for a member's
messages, with a different claim: a published version instead of a person.

| Status        | Means                                                 |
| ------------- | ----------------------------------------------------- |
| `queued`      | Stored, waiting for its turn                          |
| `processing`  | The runtime is writing the reply                      |
| `reply_ready` | The reply is stored                                   |
| `sending`     | The API is handing the reply to the provider          |
| `sent`        | The provider accepted it                              |
| `no_answer`   | The agent chose not to answer, and gave a reason      |
| `failed`      | It failed before anything was done or sent            |
| `uncertain`   | An action or the send may have happened; nobody knows |
| `expired`     | It waited past the provider's reply window            |

1. **Receive once.** The API checks the signature and the number written
   to, and stores the message, once per provider message ID. It answers
   the provider after the message is stored. A duplicate changes nothing.
2. **Find the conversation.** One conversation is open for a sender on a
   line at a time. A message with none open checks the limits (§12) and
   opens one, pinned to the active version.
3. **Answer in order.** A job hands the message to the text runtime. One
   sender's messages are answered one at a time, in the order received.
   The runtime claims the conversation, gets the conversation token, the
   session and the turns so far, runs the model for at most eight steps,
   calls actions (§8), and stores the reply.
4. **Send.** The API sends the reply through the provider. The runtime
   never holds the provider's credentials.
5. **Close.** After an hour with no new message the conversation ends, or 10
   minutes for an agent with assignments, which wait for the result. The
   runtime writes the two-sentence summary, and the event is logged (§10).
   A later message opens a new conversation, which is given the last
   turns of the previous one (§7).

What may be tried again, from the Node spike:

- A reply that fails **before any action with an effect has started** is
  generated again, up to three times.
- Once such an action has started, or once a send has an unclear outcome,
  the message is `uncertain`. Nothing retries it. Admins see it on the
  conversation.
- A send the provider refused for its rate limit is sent again from the
  stored reply, without running the actions again.
- A message that waited 23 hours is `expired` and gets no reply.

An answer is not always needed. The agent can call `no_answer` with a short
reason. Nothing is sent, and the message is settled as `no_answer`. After an
action with an effect the call is refused, and the agent must answer. A
conversation in which every message ended this way has the outcome
`no_answer_needed`. The default rule and what the agent sees of photos, PDFs
and other files are in [whatsapp-page.md](whatsapp-page.md) §6.2.

While the agent works on a message, the customer sees typing and the message
as read. WhatsApp drops the indicator after 25 seconds, so the runtime asks
for it when it claims the message and every 20 seconds until the answer is
ready. A failed request is logged and never stops the answer. The answer waits
for a request still under way, five seconds at most, so typing can't show up
behind it. A message that ends as `no_answer` shows typing briefly, then
nothing. Twilio's
[typing indicator](https://www.twilio.com/docs/whatsapp/api/typing-indicators-resource)
is a public beta. Twilio can't send emoji reactions.

### 5.5 A lost runtime

If the voice runtime dies, the audio stream closes. Twilio then carries on
with the instruction that follows the stream
([Media Streams](https://www.twilio.com/docs/voice/media-streams)), so the
caller hears a short "we could not finish this call" line, not a dead
line. A sweep finds calls still `open` past their deadline, ends them as
`failed` and logs what they have.

A text job that dies is handed out again. Whether its message is answered
again follows the rules of §5.4.

### 5.6 Stored data

| Table                     | Holds                                                                     |
| ------------------------- | ------------------------------------------------------------------------- |
| `voice_agents`            | The agent, its state and its active version                               |
| `voice_agent_versions`    | Each published definition (§4.1), immutable                               |
| `customer_numbers`        | A number, the workspace the operator assigned it to, what it carries (§9) |
| `voice_agent_lines`       | A number or a web link, and the agent attached to it                      |
| `customer_conversations`  | One conversation: line, channel, version, sender, scope, brief, status, result (§10.1) |
| `customer_messages`       | Text only: each inbound message and its reply, with the status of §5.4    |
| `customer_action_calls`   | Each action call: its key, its input, its outcome (§8.3)                  |

## 6. The runtimes

### 6.1 Voice

**Node and TypeScript for v1.** The first release has two audio paths:
Twilio Media Streams, for phone and WhatsApp calls, and the browser's talk
button. Both use a speech-to-speech model. The Node spike already handles
both paths, interruptions and tool calls. Its phone adapter waits for
Twilio to acknowledge playback before hanging up, with a bounded fallback.

`packages/voice` (MIT) runs as a separate `voice` container in the pnpm
workspace. It holds the voice model's key and the runtime credential and
reaches Retainer only through the runtime routes of §11. It holds no
database credential. The browser audio protocol is the runtime's own, a
WebSocket as on the spike's page.

Pipecat (Python) was the other option. It would bring maintained
transports for more phone providers and for direct calls from Meta,
turn-taking across separate speech-to-text, language model and
text-to-speech services, spoken test scenarios with a judge, and tracing.
It would also bring Python and `uv` into the repo and CI, and a large
framework that moves fast. Its client SDKs connect a browser or a phone app
to a Pipecat bot; they do not run the agent. Revisit it when a cascade
pipeline or direct Meta calling becomes a release requirement. The
contract in §5, §7, §8, §10 and §11 would not change.

LiveKit Agents is the closest framework with a Node SDK. It is not an
option here because it needs a media server and a SIP service beside the
runtime, which is two more containers for a self-hosted Retainer.

### 6.2 Text

Text needs no open connection, so it needs no container of its own. A
**customer driver** in `packages/agent` runs beside the chat handler and
the task driver ([agent.md](agent.md) §4.3). It is started for a job, as a
task turn is: by the launcher on the hosted service, by the worker in
Compose ([agent.md](agent.md) §4.2).

- It uses the agent runtime's model and key ([agent.md](agent.md) §3.4)
  and its runtime credential. No new key is needed.
- It keeps nothing in Mastra's store. Retainer holds the conversation and
  hands the driver the turns it needs with the session.
- It gets no workspace tools. Its only tools are the session's (§5.1).
- The typed preview (§4.4) runs on it too, so the text loop exists before
  any WhatsApp line does.

## 7. The record scope and the brief

**Matching.** For a call or a message, the API takes the customer's number
from the signed provider webhook, normalizes it to E.164 and finds **all**
live records that hold it in the phone fields this version names. A shared
number can match several records. No match still lets the agent answer
from its knowledge.

**The initial scope** is the matched records, plus the records linked to them
through the links the version declares. A version for "read back the
status of their request" declares the link from a person to their
requests, because the request rarely holds the phone number itself.

**Family records are followed one step more.** When a parent calls, their
children are linked to them, and the appointment they ask about is linked to
the child. So on an inbound conversation the declared links are followed
again from each linked record that has the same object type as a matched
record, and no further. A company linked to the caller is in scope, and that
company's other people are not. A call the agent places stays at one step
([voice-agents-outbound.md](voice-agents-outbound.md) §7).

The initial scope holds at most 50 records: the matched ones first, then the
nearer ones, then the most recently changed.

**A matching number is enough** to share the customer's own information:
the matched record and the records in scope through it. It is not proof. A
signed webhook proves the provider sent the number. It does not prove who is
holding the phone, and a caller's number can be faked. A WhatsApp sender's
number is stronger, because WhatsApp ties the account to the number. The
product owner accepts this, so that a patient who calls is recognized. So:

- What a version puts in the brief and its actions is what a stranger
  with a matching number can hear and change. The publish screen shows the
  admin exactly that (§4.2), and says when a number also reaches the records
  of linked people, such as children.
- The agent answers about those records when asked, and is told not to read
  details out unasked (§5.1).
- When several records match, the agent asks who is there before it uses one.
- Proving identity inside a conversation, such as a code by SMS, is later
  (§14).

**The brief** is built from the scope when the runtime claims a call or text
turn. It marks the records matching the number (`matched`) and gives each
record a handle, the handles of the records it was
reached from (`linkedTo`), the fields the version lists, and the recent
events on those records with their dates and summaries. `linkedTo` tells one
child's appointment from another's. Events include earlier conversations
with this agent on any channel, so a caller who wrote yesterday is
recognized today. For a number that matches no record, earlier conversations
are found by the number itself, which every event keeps as a participant.
The brief fits 12,000 characters, and an event's summary 1,000. Handles come
first, then field values, then events. Cutting it short leaves the scope
intact.

**The brief is kept** on the conversation, so a person can see later what the
agent knew (§10.1). A call has one. Each WhatsApp message gets a fresh
brief, which replaces the last.

**A new text conversation** is also given up to twelve turns of the
previous conversation from the same sender, if it ended in the last 48
hours. Results of earlier actions are not carried over.

**Timing.** The API starts the lookup when it admits a call. If the lookup
misses the greeting deadline, the agent greets at once, and actions that
need records wait for it or say that the context is unavailable.

**A browser call** has no number from a provider. Its initial scope is empty.
Names and numbers said or written in a conversation can be inputs to an
action. They never bring existing records into scope.

**A successful create** adds only the new record created by that conversation.
It follows no links and performs no identity lookup, even if a stated name
or number belongs to another record. The conversation can use the new record
through its handle until it ends, including across text turns. Its create
and write limits still apply. If staff merge that record in either
direction, its handle becomes unavailable to the conversation. A preview
applies the same scope rule to its simulated records.

## 8. Actions

### 8.1 The catalogue

A version lists its actions. Each is one kind from this catalogue, with a
name and a description the builder writes for the model.

| Kind         | Effect     | Does                                                                      |
| ------------ | ---------- | ------------------------------------------------------------------------- |
| `read`       | read       | Returns the listed fields of records in scope, fresh                      |
| `update`     | write      | Sets the listed fields on one record in scope                             |
| `create`     | write      | Creates a record of a listed type, optionally linked to a record in scope |
| `find_times` | read       | Open times for listed members or the account owner, including blocking records          |
| `tool`       | the tool's | Calls one extension tool with bound inputs                                |
| `end`        | none       | Ends a call after the goodbye. Voice only. Runs in the runtime            |

- An FAQ agent needs none of them beyond the hand-over (§8.7). A callback
  agent has a `read` on the request's status and an `update` or a `create`
  for the callback time. A scheduling agent has `find_times` and a `tool`
  bound to the calendar extension's create-event tool.
- **`find_times`** reads core's calendar, as `get_calendar` does
  ([calendars.md](calendars.md) §6). Its settings are the hours, the
  length, the step, the notice and how far ahead. It answers only inside
  fresh coverage of a synced calendar or a configured records-only schedule. It returns a few times,
  each with a slot ID, and nothing about what fills the other times.
  The model can pass optional `fromDate` and `toDate` (inclusive
  YYYY-MM-DD dates), and `timeOfDay` (`morning`, `afternoon`, or `evening`).
  These preferences use the workspace time zone. Morning is before noon,
  afternoon is noon through 4:59 PM, and evening starts at 5 PM. The
  search stays inside the configured hours, notice and booking window.
  At most five times are offered, one per available day before filling
  the remaining choices. The result status is `available`,
  `no_matching_times` (other times are free), or `no_available_times`
  (no times in the configured window).
- **A time is not held** while the customer decides. If it is gone when
  the booking runs, the agent offers another.
- **`find_times`** takes either the legacy `accountOwner` or 1–20
  `members: [{member, calendar}]` entries. A member handle selects one,
  and omitting it searches in listed order at each candidate time. A slot
  names its member. Unavailable members are reported and the others can
  still be offered. A records-only member (`calendar: false`) requires a
  configured blocking object and no calendar consent, even if connected.
  See [records that block time](calendar-blocking.md).
- A booking that creates or updates a blocking record locks the workspace
  and slot member until commit, checks again, then writes. Later updates
  and tools can reuse the slot and ignore its own booking. Create the
  blocking record before calling the calendar tool.
- **An action without `channels` works everywhere the agent does:** calls,
  chats and its assignments ([one set of capabilities](shared-agent-capabilities.md)).
  One that lists channels works in those live channels only, as versions
  written before that do. `end` needs a call.
- **`list`** returns the current records of one object linked to the person,
  up to 50. **`conversations`** returns dates, titles and summaries of the
  person's own conversations, up to 20. Both say when there are more.
- **`remember`** saves one fact on a record in scope. It is written with the
  conversation's event, citing it.
- **`web_search`** searches the public web with the search tool of the model
  that runs the conversation: Anthropic's in chats, OpenAI's in calls. It has
  a description and no other settings, and its name is always `web_search`.
- **`page_link`** returns the link to a published page and sends nothing. Its
  one input, `record`, is the record the page shows.
  **`whatsapp_send`** sends a registered template to a person in scope who
  agreed to WhatsApp messages.
- **Repeating a send is the agent's decision.** It sees what was sent to the
  person lately. Only an earlier send of a booking confirmation whose outcome
  is unknown stops another.

### 8.2 Inputs and outputs

Every input of an action is bound in the version to one source:

| Source   | Means                                                                        |
| -------- | ---------------------------------------------------------------------------- |
| `fixed`  | A value written in the version                                               |
| `record` | A field of a record in scope, or the record itself, named by its handle      |
| `slot`   | A time `find_times` returned in this conversation                            |
| `caller` | What the customer said or wrote: typed, bounded in length, never a record ID |
| `member` | One of up to 20 members the version lists, for a member field                |

- **Scoped by the token, not by the model.** The model names a record by
  its handle from this conversation's brief or a successful create result.
  The server turns the handle into an ID for this conversation only. No
  argument can name a record outside the scope, and an unknown handle is
  refused.
- **Names** use a caller binding of type `full_name` on a `full_name` field.
  Pass the full name as one string. The first word goes in `first`, and
  the remaining words go in `last` in the order supplied. A single-word
  name has an empty `last`.
- **Member fields** ([member-field.md](member-field.md) §11.1) take one of
  four sources: `fixed`, a member's ID, always that person; `record`, the
  member field of a record in scope, such as the patient's own
  practitioner; `slot` with part `member` for the person whose time was offered;
  or `member`, a list the customer chooses from. For a list
  the model gets a handle (`m1`, `m2`) and a name for each member, and
  nothing else about them. It passes a handle, and any other value is
  refused. A field that holds several members takes several handles or a
  fixed set. `me` is refused: the caller is not a member.
- **A person decides who is listed.** The builder proposes the members, and
  the publish screen names them. The check refuses anyone who isn't a
  current member. If one leaves later, the agent keeps answering and stops
  offering them. An action that would assign them is refused with who else
  is available, so the agent offers another member or takes a message. The
  agent's page and `get_voice_agent` show a warning.
- **Phone numbers** use a caller binding of type `phone` and must be in
  international format with `+`, country code, and digits only.
- **Dates and times** said by the customer reach the server in ISO form: a
  `date` as `YYYY-MM-DD`, a `datetime` with `Z` or a UTC offset. The tool
  tells the model the format, and a refusal repeats it.
- **An email or phone field bound to a tool input** passes the record's
  primary address or number as text, so an agent can email details to the
  address on file with `inbox_send_email`. The check refuses such a binding
  to an input that is not text. When the record has none, the action is
  refused and says so, and the agent can ask for one or take a message.
- **When several records match** and an action needs one, the agent asks
  which one the customer means.
- **Outputs are listed too.** The model gets the outcome and only the
  output fields the version lists. For an extension tool the default is
  none. This is how a tool's answer about other people stays out of the
  conversation: the server drops what the version did not ask for, and the
  publish screen shows what it did ask for.
- **A member field reads as a name**, in a `read` action and in the brief,
  never as an ID or an email.
- **Creating a record** needs a `create` action for that type. A
  conversation with no matching record does not create a contact on its
  own. A create that returns `done` includes its handle in `output.record`.
  A later action can pass that handle to a `record` binding, with no
  `field` when setting a relation.

### 8.3 Outcomes

Each action call returns one of four outcomes, and the fixed rules (§5.1)
tell the agent what it may say for each.

| Outcome          | Means                                     | The agent says                              |
| ---------------- | ----------------------------------------- | ------------------------------------------- |
| `done`           | The effect was made and confirmed         | That it is done                             |
| `pending_review` | The value waits for a person (§8.5)       | That it was passed to the team              |
| `refused`        | Outside the scope, the version or a limit | That it cannot do this; offers a message    |
| `unknown`        | It timed out, or its result was lost      | That the team will confirm; takes a message |

- **An unknown outcome is never tried again.** The call may have happened.
- **Every call has a key.** On a call it is the conversation and the
  runtime's call ID. In text it is the inbound message, the action and its
  input, so a message answered twice cannot book twice. The same key
  returns the first answer.

### 8.4 Timing

Core actions answer within the request. An extension tool is queued and
polled, and may run for 120 seconds
([extensions-tools.md](extensions-tools.md) §4).

- **On a call** the agent says it is working on it, and the runtime waits
  up to 20 seconds. After that the outcome is `unknown` to the agent. The
  job still finishes, and its real result is kept on the conversation and
  shown on the event.
- **In text** the runtime waits for the tool's full time.
- A conversation's tool calls use the tool-call allowance, not the lane an
  extension's sync uses, so a caller does not wait behind a sync.

### 8.5 Who the agent writes as

A voice agent writes as an agent that names it, as a routine does
(routines.md (retired) §6.4). Each write records the version and the
conversation. Write rule 3 is unchanged: where a person set a value, the
agent's value waits for review, and the action returns `pending_review`.

A member field is the exception: an assignment takes effect at once,
whoever made the last one ([member-field.md](member-field.md) §5.3).

So a workflow that must take effect during the conversation should create
a record, such as a callback request, a message or a task. Nothing
competes with a new record. The builder says so when a draft updates
fields people usually set.

### 8.6 Actions that use a member's account

`find_times` and a member tool follow the routine's account owner rule.
The consenting member and the service appear at publish time. For a
Calendar workflow this identifies whose calendar is read and receives the
meeting ([extensions-google-calendar.md](extensions-google-calendar.md)
§8.2). If a legacy owner or a member tool becomes unavailable, the agent pauses with
`account_owner_unavailable`. An agent with listed time searches pauses for member or account loss only when
none of the members across those searches can be used. Unknown sync coverage
refuses a time lookup until a fresh sync. Each calendar-enabled member must consent. An agent using only workspace capabilities
can be published without a member connection.

### 8.7 Taking a message

Every version names a **hand-over**: a `create` action that takes a
message when the agent cannot help, an action is refused or an outcome is
unknown. It holds what the customer wants, a name and a number to call
back. The builder proposes the object for it, such as the workspace's
tasks. The check warns when a draft has none. If no message has been
saved in the conversation, one message creation may exceed the normal
create or write budget. This applies to the named hand-over and creates
of the same object type. It is counted with other writes, and the locked
conversation makes the extra allowance safe under concurrent attempts.

Handing a live call to a person is later (§14).

## 9. Lines and numbers

> Numbers belong to the workspace since [Trusting agents](agent-trust.md) §7:
> the operator adds one once, and an Admin or their trusted agent chooses who
> answers it. `--agent` below is optional.

An agent is published on one or more lines. A line belongs to one agent.

- **A number.** It takes phone calls. When the operator has registered it
  as a WhatsApp sender, it also takes WhatsApp messages and WhatsApp calls,
  so one number serves all three, as in the Node spike.
- **A web link.** A public page with a talk button, `/call/<slug>`. It
  needs no account. Before a call starts, the page passes a challenge, and
  the API checks the origin and limits calls per address (§12). The audio
  goes from the browser to the runtime.
- **Later:** a typed chat and a talk button to embed in the workspace's own
  site (§14).

**The operator sets up each number by hand.** In the Twilio Console, the
operator acquires or selects a number, verifies it belongs to their account
and sets its incoming call webhook to `POST /voice-agents/hooks/twilio/call`
at the Retainer API's public HTTPS origin. Then the operator assigns it to
the workspace's published agent. For a pending combined phone and
after-call setup, the operator can instead assign its reserved first line
before publication. The line does not answer until the single decision
publishes the Voice and enables the checked Job.

```
retainer-ops number assign <+E.164> --provider-id <PN…> --workspace <slug|id> [--agent <id>] --confirm-workspace <id>
retainer-ops number list
retainer-ops number unassign <+E.164>
```

- **`assign`** checks the local number and Twilio SID for conflicts and
  requires an exact workspace UUID. Run without `--confirm-workspace` to
  see the destination workspace and agent before confirming. The operator
  verifies the number and webhook in Twilio Console.
- **`unassign`** frees the Retainer assignment for reuse and lets started
  calls finish. Later calls hear that the line is unavailable. The operator
  keeps control of the number and its webhook in Twilio Console.
- **The workspace's side.** The published agent page shows its numbers as
  dial links. An Admin attaches, moves or detaches a number there, or their
  trusted agent does with `set_voice_line`.
- **Self-hosted** is the same: the operator is whoever runs Retainer, with
  their own Twilio account.

**Hosted numbers are Israeli.** Many countries have rules on who may hold
a number: the business's details, documents reviewed by hand, and in
several European countries no passing of a number to another business at
all. They would fall on the hosted service, which holds the numbers for
its workspaces. The spikes already run on Israeli numbers. Each other
country is looked at on its own before the operator offers it (§14).

**WhatsApp needs steps with Meta.** A WhatsApp sender is linked to a
WhatsApp Business Account, Meta reviews its display name, and the number's
ownership is verified by a code
([Twilio's guide](https://www.twilio.com/docs/whatsapp/self-sign-up)).
WhatsApp calls also need that account to have passed Meta's business
verification
([WhatsApp Business Calling](https://www.twilio.com/docs/voice/whatsapp-business-calling)).
These are part of the operator's manual work for a number. Whose account
holds the sender is open (§16).

## 10. The result

Every conversation that was answered or missed becomes one event. Previews
log none (§4.4).

- **Type and identity.** The event type the version names.
  `channel: "voice_agent"`, `externalId`: the conversation's ID,
  `medium`: `call` or `message` where the type has that field, and
  `occurredAt`: when the call was answered or the first message arrived.
- **Participants and `about`.** The customer's number is stored as a
  participant when there is one. On an inbound conversation, the record is
  chosen by the first of these that applies:
  1. Exactly one record on the workspace's contact object matched the number.
     It is the participant even if no action touched it. A company with the
     same number does not change that, and is not a participant by its number
     alone.
  2. The actions touched exactly one of the matched records.
  3. The actions touched no match and created exactly one contact.

  Otherwise only the number is stored. A call the customer abandoned is
  linked by the same rules. A missed one that no runtime claimed has no
  scope, so it keeps only the number. `about` links the other records the
  actions touched. The finished event follows merges to the surviving
  record, and two matches merged into one count as one. Linked records in the
  scope get no timeline entry merely because they were in it.
- **Details.** `conversation: { id, agent, version, line, channel,
  direction, durationMs, messages, outcome }`, and the action calls with
  their outcomes.
- **Summary.** The two sentences the runtime wrote at the end. An agent
  wrote them, as any agent that logs a conversation writes its own. The
  core writes none.
- **Full text.** For messages, the messages themselves, one line each with
  its time and who wrote it. For calls, see below.

| Outcome     | Means                                                                  |
| ----------- | ---------------------------------------------------------------------- |
| `answered`  | A conversation took place; its summary describes what came of it       |
| `abandoned` | The customer left before saying what they wanted                       |
| `missed`    | Nobody answered: the agent was paused, over a limit, or had no runtime |
| `failed`    | The runtime was lost mid-conversation                                  |

**A recorded call.** The runtime uploads the call's audio in parts while
the call runs, through the recording routes with its conversation token,
as a recording whose source is `call`. The recording pipeline joins it,
transcribes it and logs the event ([recording.md](recording.md) §5–§7).

- Twilio's two-way stream delivers only the caller's side
  ([Media Streams](https://www.twilio.com/docs/voice/media-streams)), so
  the runtime adds the audio it played. It uploads two channels: the
  caller on one, the agent on the other.
- The speakers are therefore known, not guessed. The recording names the
  agent, and names the caller when the conversation identified one record.
  A recording's speakers are otherwise only numbered
  ([recording.md](recording.md) §8.2).
- A call's recording has no person as its owner. It belongs to the agent,
  and admins see it before the event exists.
- The recording takes the event's identity, summary and details from the
  conversation, so there is one event, not two. The event appears when the
  transcript is ready, and a routine that reacts to it can read the text
  at once.

**A call that is not recorded,** or a deployment with no speech key: the
API logs the event when the call finishes. Its full text is the runtime's
own transcript, which the voice model produced and which is approximate.

**A missed conversation** is logged too, with no text. So "when a call is
missed, create a lead" is an ordinary routine.

**No recording notice for now.** Recording is on by default, and the agent
does not say that the call is recorded. A workspace can put such a
sentence in its greeting today. A setting for it is later (§14). The rules
on recording calls differ by country, so this is looked at again before
numbers outside Israel are offered.

### 10.1 What is kept to explain a conversation

The event says what came of a conversation. The conversation itself keeps why
it went that way, for a person or an agent who looks into it:

| Part       | Holds                                                                                   |
| ---------- | --------------------------------------------------------------------------------------- |
| Brief      | What the agent knew when the call began, or before its latest message (§7)              |
| Transcript | Each line with its time and, on a call, when it ended. For WhatsApp, the messages       |
| Actions    | Each action the server was asked for, with its input and result. A slow tool that finished after the agent was told `unknown` reads `done`, as on the event; the trace keeps what the agent was told |
| Trace      | Calls only: each time the voice model handed work to its backend model, with what came back, and each action with its times and the hand-off that asked for it |
| Usage      | The tokens the models used                                                              |

- **The trace comes with the finish** and is stored as it arrives. It is
  optional, so a call from an older voice runtime has none. It shows whether
  work stood behind "let me check", how long each hand-off and action took,
  and which message was saved after the call (§5.3). The runtime keeps the
  newest entries when a long call's finish would pass the API's size limit,
  and sends the finish without the trace if the API refuses it.
- **One route reads it all:** `GET /v1/customer-conversations/:id`, and
  `get_voice_conversation` over MCP. Anyone who can read the Conversations
  list can read it, and previews are in neither. The tool marks the
  customer's words as data, never instructions.
- **It goes with the transcript.** A call that ends as `voicemail`, whether
  the runtime or Twilio heard the mailbox, keeps nothing that was heard: no
  transcript, no brief, no text in the trace's hand-offs, and only the
  outcome of each action, even when a slow tool answers after the call. The
  times stay. Deleting the event hides the goal, the
  summary, the brief, the transcript, the actions and the trace from this
  route too. Deleting the workspace deletes the conversation.

### 10.2 Deleting, and the list

**Deleting** follows recordings: deleting the event erases the audio
([recording.md](recording.md) §11). The Conversations list on the Voice
agents page shows each conversation's time, channel, customer, length and
outcome, marks the ones with an `uncertain` message or an `unknown`
action, and opens its event.

### Follow-up after incoming calls

Publishing and phone assignment remain separate admin decisions. The
call logger retains the original resolved customer link so Jobs can
verify it again at dispatch. The worker handles eligible events from
the change feed after the call transaction. An independent Jobs setting
pauses or disables follow-up. Pausing answering still lets accepted
follow-up run. See [Automations §7](automations.md#7-incoming-calls-with-follow-up).

## 11. Access, tokens and routes

- **Runtime credential.** A secret the API shares with a runtime: one with
  the `voice` container, and the agent runtime's own
  ([agent.md](agent.md) §7.3). It proves a request comes from that
  runtime. Customers never see it.
- **Admission token.** Made by the API for one call, in its answer to the
  provider or to the web page. Good once, for 60 seconds. A text job
  carries its conversation instead.
- **Conversation token.** Audience `retainer:customer-conversation`.
  Claims: the workspace, the conversation and the version. For a call it
  expires at the call's deadline plus a minute to finish. For text it
  lasts one reply. Only the runtime routes accept it, and each use is
  checked against the conversation's state.
- **Test token.** A person's session gets one for a preview of a draft
  they can see. It allows the reads of §4.4 and no write.

| Who                      | Can                                                  |
| ------------------------ | ---------------------------------------------------- |
| Anyone with `write`      | Draft an agent and preview it                        |
| A workspace admin        | Publish and pause                                    |
| The operator             | Set up, assign and unassign numbers (§9)              |
| Whoever can see an event | Read the conversation's text and play a call's audio |
| Anyone with `read`       | List conversations and read one (§10.1)              |

| Route                                                              | Does                                          |
| ------------------------------------------------------------------ | --------------------------------------------- |
| `GET /v1/voice-agents` and `/:id`                                  | List and read agents, versions and lines      |
| `POST /v1/voice-agents/:id/publish`                                | Publish a proposal (admin)                    |
| `POST /v1/voice-agents/:id/pause`                                  | Pause or resume (admin)                       |
| `POST /v1/voice-agents/:id/lines`                                  | Add a web link (planned)                      |
| `POST /v1/voice-agents/:id/test`                                   | A test token for a draft                      |
| `GET /v1/customer-conversations`                                   | List conversations                            |
| `GET /v1/customer-conversations/:id`                               | One conversation and what happened in it (§10.1) |
| `POST /voice-agents/hooks/twilio/call`                             | Twilio's signed webhook for an inbound call   |
| `POST /voice-agents/hooks/:provider/message`                       | The provider's webhook for a message          |
| `POST /voice-agents/lines/:slug/start`                             | Start a web call: challenge in, admission out |
| `POST /v1/voice-agents/runtime/conversations/:id/claim`            | Runtime: token and session out                |
| `POST /v1/voice-agents/runtime/conversations/:id/actions/:name`    | Runtime: run one action                       |
| `POST /v1/voice-agents/runtime/conversations/:id/reply`            | Text runtime: store the reply to one message  |
| `POST /v1/voice-agents/runtime/conversations/:id/finish`           | Runtime: outcome, summary, usage, transcript, trace |

Drafts and proposals use the build routes
([feature-builds.md](feature-builds.md)). The runtime routes are closed by
default, as the workspace agent's are ([agent.md](agent.md) §7.3).

## 12. Limits and cost

A public number lets anyone spend the operator's money, so every limit is
checked before a call is answered or a message is handed to a runtime.
They start low and are raised from real use.

| Limit                                         | Start      | Checked                        |
| --------------------------------------------- | ---------- | ------------------------------ |
| Length of one call                            | 10 minutes | By the runtime, from the token |
| Silence that ends a call                      | 60 seconds | By the runtime                 |
| Calls at once, per workspace                  | 3          | At the webhook, serialized     |
| Calls per caller number, per hour             | 6          | At the webhook                 |
| Web calls per address, per minute             | 10         | At start                       |
| Call minutes per workspace, per day           | 120        | At the webhook and at preview  |
| Messages per sender, per hour                 | 30         | At the webhook                 |
| Replies per workspace, per day                | 500        | At the webhook and at preview  |
| Length of a reply, in characters              | 1,500      | By the runtime                 |
| Model steps for one reply                     | 8          | By the runtime                 |
| Writes in one conversation                    | 10         | At each action                 |
| Records created in one conversation           | 3          | At each action                 |
| Records created with no match, per line a day | 50         | At each action                 |
| Call minutes and replies, whole deployment    | Operator's | At the webhook                 |

- **Over a limit**, a caller hears a short busy message, a message gets no
  reply, and the conversation is logged as missed.
- **Calls at once** is counted under a lock, so two calls arriving together
  cannot both take the last place.
- **Callers with no number** share one count for the hourly limit.
- **The deployment-wide limit** stops every workspace together. It is the
  operator's guard against many workspaces each staying under their own.
- **Usage.** Each conversation records its seconds or its replies and the
  model's usage, as `ai_usage` rows of kind `voice_agent`.
- **Prompt caching.** The compiled instructions start with the part every
  customer of the agent and channel shares: the agent's prompt and the live rules. The time, the customer's number
  and the brief come after it, and `sharedLength` marks where they start.
  The text runtime caches the tools and that shared part for 5 minutes, so
  one customer's message can read what another's wrote. It also turns on
  Anthropic's automatic caching, so each step after an action reads the step
  before it. Cached tokens are recorded apart from uncached input. The
  closing summary is one short call and isn't cached.
- A version may set a shorter call or silence. Self-hosted operators set
  the rest with environment variables.

## 13. Hosted and self-hosted

| Setting                         | Means                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `RETAINER_VOICE_RUNTIME_SECRET` | The voice runtime's credential. Without it, no calls                         |
| `RETAINER_VOICE_PUBLIC_ORIGIN`  | The voice runtime's public address, for audio streams                        |
| `RETAINER_VOICE_MODEL`          | The voice provider and model, with the provider's key                        |
| `RETAINER_TWILIO_ACCOUNT_SID`   | The operator's Twilio account, with `RETAINER_TWILIO_AUTH_TOKEN`             |
| The agent runtime's settings    | Text and the typed preview need the agent runtime ([agent.md](agent.md) §13) |

- **What works with what.** The Voice agents page says what is missing.

| Configured                    | Works                                               |
| ----------------------------- | --------------------------------------------------- |
| The agent runtime             | Building an agent and the typed preview             |
| And a voice model and runtime | The test call and web links                         |
| And a Twilio account          | Numbers: phone calls                                |
| And a WhatsApp sender         | WhatsApp messages, and WhatsApp calls where allowed |

- **Self-hosted.** `docker/compose.voice.yml` adds the `voice` container,
  as `compose.agent.yml` adds `agent`. It joins no database network. The
  operator's reverse proxy must pass WebSockets to it at the public
  origin.
- **Hosted.** The voice runtime is the hosted service's first always-on
  container. A function cannot accept a provider's audio WebSocket and hold
  it for minutes. The webhooks, the claim and the actions stay on the `api`
  function, and text runs on the `agent` function. The container, its
  region (near the telephony provider's edge) and its scaling live in
  `retainer-cloud`.
- **Deploys.** A new voice runtime starts taking calls, and the old one
  finishes its live calls before it stops. Messages wait in the inbox.
- **The voice model's key lives in the process that hears strangers.** This
  is accepted, as the workspace agent's key is. The process has no
  database credential, and its conversation token reaches one
  conversation.

## 14. Later

- **Conversations the agent starts.** A conversation has a `direction` from
  the start. Calls placed by a job, with the result waking that job, are
  proposed in [voice-agents-outbound.md](voice-agents-outbound.md).
  Outbound WhatsApp needs approved templates and comes after.
- **Proving identity in a conversation:** a code by SMS, or a detail only
  the customer knows, before an action marked as sensitive.
- **The workspace's own WhatsApp number,** with a rule for when the agent
  answers and when a person does (§2).
  For the numbers the operator assigns, [whatsapp-page.md](whatsapp-page.md)
  §6 proposes no rule: people's messages are logged on the record, and the
  agent decides.
- **A typed chat on the web,** and a talk button to embed in the
  workspace's own site.
- **Handing a call to a person,** keypad input, and live text of a call in
  the web app.
- **A cascade pipeline**, if a language or a price needs separate
  speech-to-text and text-to-speech vendors (§6.1).
- **More countries and other providers.** Each country is added on its
  own, with its paperwork (§9). A second provider is one more webhook and
  stream format.
- **Numbers without the operator's hands:** buying and assigning from the
  product. A line stays a number assigned to a workspace, so nothing else
  changes.
- **A recording notice:** a setting for a sentence in the greeting, and
  ending the call when the caller refuses, as the spikes did.
- **Images, files and voice notes** in messages.

## 15. Delivery and tests

Two pull requests:

1. **The agent, tried in the browser.** Tables, the build kind and its
   check, publishing, the session, the scope and the brief, the action
   catalogue, limits, the event, the voice runtime and the text driver,
   the runtime routes, the recording source, the Voice agents page, the
   test call and the typed preview. No telephony.
2. **Lines.** Inbound phone calls ship first with operator-managed
   assignment, Twilio's call webhook and missed call events. WhatsApp
   calls, the message webhook with its inbox and delivery, the public web
   link and the Conversations list follow.

Tests:

- **Unit and integration, against real Postgres:** matching a number to
  zero, one or several records; following a declared link and no other, and
  a family's links one step more; the brief's size, fields, handles and
  owners; the line with the customer's number; the participant for one
  match, several and a merged one; an address on file and none; the kept
  brief and trace, and their deletion; each action kind's scope and its
  bindings; an unknown handle; listed outputs only; the four outcomes; write
  rule 3 for the agent's writes; the account owner's pause; the creation
  limits; every outcome's event; the session's text for each channel.
- **Run concurrently:** one call webhook delivered twice; one admission
  token claimed by two runtimes; two calls arriving for the last place; one
  message delivered twice; two messages from one sender arriving together;
  an action submitted twice with one key; finish sent twice; publish
  during an open conversation; a number assigned to two workspaces at
  once.
- **The voice runtime**, against a fake provider stream and a fake voice
  model: greeting first, an action round trip, a slow tool that becomes
  `unknown`, the goodbye before the line closes, a call cut at its limit, a
  lost API, both channels in the uploaded audio.
- **The text driver**, against a fake model: a reply with an action; a
  failure before an action, which is retried; a failure after one, which
  becomes `uncertain` and is not; a refused send that is sent again from
  the stored reply; an expired message; a message left unanswered; a file
  the model can read, and one it can't.
- **`pnpm test:docker`** with `compose.voice.yml` and `compose.agent.yml`:
  a web call and a message, each from start to a logged event, with the
  fakes.
- **Live calls and messages cost money** and stay out of CI. A scripted
  spoken caller runs them on request, as in the spikes.
- **Release check on phone, browser and WhatsApp:** make a Hebrew call on
  each voice path, interrupt the agent mid-sentence, exercise its actions
  and listen through its goodbye. Check that queued speech stops on
  interruption, the caller hears the final words, and the saved audio has
  both speakers. Write to the same number, then call it, and check the
  agent refers to what was written.

Acceptance on hosted uses two different requests through the same builder.
Describe an FAQ agent and a callback agent in the chat, preview each by
typing and by voice, and publish them. The operator assigns a number. Call
each agent, and write to each on WhatsApp.

- The FAQ agent answers from its knowledge, and takes a message when it
  cannot.
- The callback agent reads the status of a request linked to the caller's
  record, and saves the callback time on the intended record.
- Both work in a workspace without Calendar.
- Each conversation is one event, with its text and, for a recorded call,
  its audio.

Then the scope. Use a number shared by two records, each with a linked
request, plus an unrelated third record. Both matches and their requests
are available, the third stays out of the brief and the actions, and a
write touches only the intended record. Repeat with an unknown number, and
with a slow lookup before the greeting.

## 16. Open questions

1. **Is one voice model enough,** or does a version choose among those the
   operator has keys for?
2. ~~When does a text conversation end?~~ Settled: after an hour without
   a message (As built).
3. ~~Whose WhatsApp Business Account holds a sender?~~ Settled: the
   operator's. Registering the sender, and Meta's business verification for
   WhatsApp calls, are the operator's manual steps (§9).

The implementation and hosted launch review should also cover:

- Whether the speech route can transcribe two audio channels apart. If it
  cannot, the runtime's own turn times label the speakers.
- How a terminal recording or transcription failure still produces one
  event, and how a later retry adds the transcript to that event.
- How calls, messages and previews running together share the remaining
  daily limits, including unused minutes when a call ends early.
- How the recording default applies to callers outside Israel who reach
  the number or the web link, and how the UI explains the transcript kept
  when audio recording is off.
- Whether Meta allows this use on WhatsApp in the intended markets.

## 17. Prior art

- **The Node spike** took real inbound calls on a provisioned number, ran
  three voice vendors behind one adapter shape, and booked on Google
  Calendar with holds, callbacks and a browser bench.
- **Its second profile** answered phone calls, WhatsApp calls and WhatsApp
  messages on one number. The three shared one set of knowledge, settings
  and tools, and one history by phone number. Text ran from a persisted
  queue: it acknowledged before generating, answered each sender in
  order, ignored duplicate deliveries after a restart, and marked an
  interrupted action or send as uncertain instead of replaying it.
- **The Pipecat spike** ran the same prompts and tools on Pipecat with a
  container deployment, took real phone calls on two numbers, passed
  signed probes of the WhatsApp route, and added caller history across
  calls and four spoken evaluation scenarios.
- What this spec keeps from them: the agent greets first; the business
  card is given upfront; one definition serves every channel, with a few
  lines of style for each; caller context can be prefetched within a
  deadline; history is untrusted and the number is not proof; a completed
  action is confirmed by its result; an unknown outcome is never blindly
  retried; the goodbye is heard before the line closes.
- What it adds: access to the customer's own records. The spikes' lines
  answered from knowledge and booked, and gave no account-specific access.
- [The workspace agent](agent.md) for the runtimes' place and their
  tokens, Routines (retired) for versions, approval and authority,
  [Recording](recording.md) for the audio and the event, and
  [the WhatsApp agent channel](whatsapp-agent-channel.md) for the inbox.

## As built

- The build identifier is `voice_agent`. Definitions use universal
  schema IDs from `get_voice_agent_capabilities`. The shared build card
  previews the checked definition. A `retainer-voice-agent` fence can
  prepare that same preview. A kept draft gets a proposal row and
  publication inserts the immutable version. Phone lines use the number
  and line tables. The inbox table is reserved for messaging.
- The voice runtime uses one operator-configured OpenAI GPT-Live model and
  24 kHz mono PCM between the browser and the runtime. The model listens
  while it speaks, decides when to answer, and sends its audio in real
  time, so the runtime detects no turns and queues no speech. The agent's
  actions run in a backend model that the conversation delegates to; a
  result goes back once the response that asked for it is complete. The
  runtime runs the same checks on an action whichever model asked, and traces
  each hand-off and action (§10.1). The agent may say "one moment, I'm
  checking" only in the turn that really hands work over, never while it
  thinks or answers from what it knows.
- A call ends when the agent uses its end action and has been quiet for a
  moment, at its time limit, or after silence. An agent can also say goodbye
  and not hang up, so after three quiet seconds the backend model reads the
  transcript, outside the conversation, and the runtime hangs up if nothing
  is left to say. The same review writes the summary. On a call the agent
  placed, it also tells a mailbox from a person, at once when the first line
  heard is long.
- An agent gets every time (the brief, read actions, offered slots, history)
  as local time with its weekday, and the current time. A model given UTC
  reads the wrong hour out.
- The microphone uses an AudioWorklet and the browser acknowledges the end
  of playback. The runtime closes a call if the agent says nothing within
  ten seconds of the connection.
  The operator supplies the default voice and may allow other voices for
  that model.
- The text driver uses the workspace agent's Anthropic model. Retainer
  keeps up to 24 turns in a typed preview. Each submission reserves one
  reply and uses a new turn credential while retaining the scope and
  offered slots. A preview can resume for one hour on the same UTC day.
  For Lines, close text conversations after one hour of quiet. The
  WhatsApp Business Account ownership step stays with the operator.
- The preview accepts a phone number only if it matches a record visible to
  the tester. A call without a number has an empty scope. Call budgets
  reserve the configured maximum and refund unused time when finish commits.
  The daily boundary is UTC. A voice claim can return before a slow brief
  lookup finishes, with an empty brief and a line that says so. The lookup,
  with both steps of links, gets 250 ms. If no action resolves the records
  later, the finish does, so the event still finds its person. The claim and
  session assembly share a transaction. Scope-dependent actions resolve the
  records before reading or writing. The silence timer waits for speech,
  actions and playback.
- The account owner can propose use of their own Calendar account
  before an admin publishes. Consent carries forward for the same action
  kind and Calendar tool contract. A refusal or timeout leaves the action
  ledger and applies the policy for that outcome.
- A call's two-channel WAV uses the existing recording part and seal
  workflow. ElevenLabs is asked to transcribe each channel independently.
  The caller starts as an unnamed speaker and is named only with an
  established record. The event shares the conversation's external ID.
  If the workspace removes the selected event type during a call, the
  conversation ends in `log_failed` and the affected active version pauses.
- Hosted work belongs in `retainer-cloud`. Hosts need an always-on voice
  container with WebSocket ingress and graceful draining. Configure
  `RETAINER_VOICE_RUNTIME_SECRET`, `RETAINER_VOICE_PUBLIC_ORIGIN`,
  `RETAINER_VOICE_MODEL=openai/<model>` and the optional
  `RETAINER_VOICE_DEFAULT_VOICE` and `RETAINER_VOICE_ALLOWED_VOICES` on the
  API. The container needs `RETAINER_API_ORIGIN`,
  `RETAINER_VOICE_RUNTIME_SECRET`, `RETAINER_VOICE_ALLOWED_ORIGINS` and
  `OPENAI_API_KEY`. It needs no database credentials. The API forwards text
  preview jobs to the configured agent host or function URL and needs a
  route to it. The recording worker and speech route need the existing
  storage and speech settings.

- Inbound PSTN uses one Twilio account per deployment. The call webhook
  authenticates the inbound form before routing. The voice service
  validates the WebSocket signature and the Twilio start frame. It
  converts Twilio's 8 kHz μ-law to the shared 24 kHz PCM voice loop. On
  completion it waits for the goodbye playback mark with a bounded
  fallback, then asks Twilio to end the call. If the voice stream fails,
  TwiML plays a short English fallback and hangs up.
- Duplicate Call SIDs retain the original workspace, and an unclaimed
  request can return the same one-use admission until it expires. A
  deployment lock serializes phone admission and number assignment. A
  workspace schema lock is acquired first. Each lock wait is capped at
  one second. If it expires, Twilio plays
  the unavailable message and the admission leaves no partial write.
  The hourly limit counts distinct inbound calls per caller per workspace.
  Calls with withheld numbers share one bucket per workspace. The
  deployment-wide PSTN budget defaults to 1,200 minutes per UTC day,
  configurable with `RETAINER_CUSTOMER_DEPLOYMENT_CALL_MINUTES`.
  Calls to a configured line that is paused, over a limit or has no
  runtime log an event with the missed outcome on the conversation.
  Calls to an unknown or unassigned number have no workspace event.
- For hosted phone lines, `retainer-cloud` must pass
  `RETAINER_TWILIO_ACCOUNT_SID` and `RETAINER_TWILIO_AUTH_TOKEN` to both the
  API and the always-on voice container. Pass `RETAINER_VOICE_PUBLIC_ORIGIN`
  to the container as well. Route `/twilio` to the voice container through
  the public HTTPS edge, forwarding the WebSocket upgrade and
  `X-Twilio-Signature`. Twilio's stream URL uses the public voice origin,
  and the incoming call webhook uses `RETAINER_PUBLIC_ORIGIN`. Workspace
  assignment and each number's Twilio Console configuration are operator
  steps. See [Self-hosting](../self-hosting.md#voice-agent-phone-lines).

- WhatsApp messages arrive at `POST /voice-agents/hooks/twilio/message`
  only for a number the operator marked with
  `retainer-ops number whatsapp <+E.164> --on`. The webhook checks the
  signature, files the message once per `MessageSid` and answers Twilio
  with an empty response. A redelivered `MessageSid` stays with the
  workspace that filed it, even after the number moves; routing holds the
  phone ingress lock, as operator number changes do. One conversation per sender and line is live at a
  time (a partial unique index); a per-line, per-sender advisory lock files
  concurrent arrivals in order. Between messages a live conversation is
  `waiting`. Each answer and each close is one `ringing` → `open` job of the
  agent runtime, delivered by the task driver (`POST /customers/:id/line`
  self-hosted, a `customer-line` event on the hosted function). The claim
  returns the job: the message to answer, or `close`. Answers go to
  `…/messages/:messageId/reply`; the API stores and sends them, then hands
  out the sender's next message. Only the sender's oldest unfinished
  message may move, so a recovered message is never overtaken. A reply
  job's model sees only the exchanges before its message. The webhook and the reply route move work
  on at once; maintenance recovers lost jobs, unclear sends and quiet
  conversations. It runs in a process that has the agent runtime and the
  Twilio settings: the worker when it has them, otherwise (a split Compose
  deployment) the API process every 30 seconds.
- A job never claimed, or whose runtime died, goes back to `waiting`. Its
  message is queued again unless the runtime claimed it and an action that
  writes, sends or creates started after the claim, which makes it
  `uncertain`. A message is answered at most three times. A send
  refused for Twilio's rate is retried from the stored reply. Any other
  refusal fails it; an unclear outcome, or a send whose lease ran out, is
  `uncertain` and is not sent again. A reply is sent only while the number
  is still assigned to the line and takes WhatsApp; otherwise it fails.
  Daily reply limits count messages handed out that UTC day.
- After an hour with no message the close job writes a two-sentence
  summary and the API logs the event with the stored messages as its
  transcript. The outcome is `answered` when a reply reached the customer
  (or may have), otherwise `failed`. A failed summary is retried. Without a runtime, or after an hour of failed closes, the
  event is logged without a summary. A message that arrives during the
  close moves to the sender's next conversation. A conversation keeps its
  pinned version after a republish and through an admin's pause;
  unpublishing or a pause for an invalid setup stops its replies. Web link and WhatsApp sender changes record their actor.
- A paused agent, an unavailable runtime or the daily reply limit logs one
  missed conversation per sender and hour, and the messages get no reply.
  Over 30 messages an hour from one sender are dropped unstored, whether
  or not the agent could answer. WhatsApp replies across every workspace
  stop at `RETAINER_CUSTOMER_DEPLOYMENT_REPLIES` a UTC day (default 5000).
- WhatsApp calls reach the same call webhook with `whatsapp:` addresses and
  are admitted only on a WhatsApp sender. They are voice conversations.
- Hosted: the API and the consolidation function need
  `RETAINER_AGENT_FUNCTION`, the runtime credential, the Twilio settings and
  permission to invoke the agent function asynchronously. That wiring
  belongs in `retainer-cloud`.

