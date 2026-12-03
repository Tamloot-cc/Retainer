# Voice agents: spec

Status: **proposed**, 2026-12-03. Not accepted and not built. The runtime is
an open choice between Pipecat and Node (§6); the rest of the spec is the
same for both.

It builds on two spikes in Tamloot's private repository,
`gpt-live-phone` (Node) and `pipecat-booking` (Pipecat, Python). Both
answered real phone calls in Hebrew and booked on a real Google calendar.
§17 lists what each one proved.

If accepted, these documents change:

- `ARCHITECTURE.md`:
  - 1.3, memory: the voice agent tables and the event a call becomes (here
    §4, §5 and §10).
  - 4, runtime: a `voice` container beside `agent` (here §13).
  - 4.1, how memory gets written: a caller's phone held by exactly one
    live record matches it (here §7).
  - 4.3 and 10, with the rule in `CLAUDE.md`: the voice runtime joins
    extensions, routines, recording and the workspace agent as a place a
    model may be called (here §6).
  - 6.1, REST: the new routes (here §11).
  - 8, layers: `voice-agents` in Admin, `voice-runtime` in Foundation, and
    `packages/voice` (here §6).
- `docs/specs/feature-builds.md` and `chat-builds.md`: a fourth kind to
  build in the chat (here §4.3).
- `docs/specs/extensions-google-calendar.md` §8.2: a voice agent has an
  account owner, as a routine does (here §8.3).
- `docs/specs/recording.md`: a `call` source, whose event takes its
  identity from the call (here §10).
- `docs/specs/routines.md` §9.2: "when a call is missed, create a lead"
  stops being `no_source` (here §10).
- `FRONTEND.md`: a Voice agents page and a Calls list (here §4.3, §10).

## 1. The idea on one page

A workspace describes a voice agent in the chat, talks to it in the browser
and publishes it on a phone number. Customers call that number. The agent
knows the caller from the workspace's memory, books a time on a member's
calendar, and takes a message when it cannot help. When the call ends it is
an event on the caller's timeline, with its transcript and its audio.

```
 caller ──phone──▶ telephony provider ──audio──▶ voice runtime ◀──▶ voice model
 browser ─────────────────────────────audio──▶  (its own container)
                                                     │ call token
                                                     ▼
                                                Retainer API
                         version · caller brief · tools · recording · event
```

Three parts:

| Part       | Where                                      | Does                                                          |
| ---------- | ------------------------------------------ | ------------------------------------------------------------- |
| Definition | The server, next to `routines`             | What the agent says and may do. Versioned; an admin publishes |
| Runtime    | `packages/voice`, in a `voice` container   | Holds the live call and talks to the voice model              |
| Result     | Existing core: events, recordings, records | The call as an event, with transcript and audio               |

- **Harness from the runtime, authority from the published version.** The
  runtime brings the audio, the voice model and the turn-taking. Everything
  it does in Retainer uses a token bound to one call of one published
  version, never more (§11).
- **The caller is a stranger.** A caller is not a workspace member, and a
  phone number does not prove who is speaking. The agent gets a short brief
  about this caller and a few narrow tools. It never gets search, queries or
  the workspace's memory (§7, §8).
- **Retainer's core still calls no model.** The runtime is outside the
  server, like the workspace agent.

## 2. Decided and proposed

From the product owner, 2026-12-03:

- Retainer gets customer-facing voice agents. A workspace sets one up
  easily, publishes it, and its clients call it.
- The agent connects to context and tools: what the workspace knows about
  the caller, and Google Calendar for booking.
- Calls the agent places itself come later (§14).
- This spec carries both runtime options, Pipecat and Node (§6). The choice
  is not made yet.
- **Twilio is the first telephony provider.**
- **On the hosted service the operator pays** for numbers and minutes, and
  supplies the telephony and voice model accounts. A workspace never enters
  a key or a token (§13).
- **Hosted numbers are Israeli only at first**, because each country brings
  its own paperwork (§9).
- **Recording is on by default, with no recording notice for now** (§10).

Proposed here:

- **A core feature with its own runtime**, the shape of the workspace agent
  ([agent.md](agent.md)).
- A voice agent is versioned and published by an admin, like a routine
  (§4.2), and built in the chat, like views, dashboards and routines (§4.3).
- The caller's context is loaded before pickup, not fetched by a tool (§7).
- A small fixed set of tools, scoped to the caller (§8).
- The call's audio goes through the recording pipeline, which transcribes
  it and logs the event (§10).
- One phone number for each workspace at first, since the operator pays for
  every number (§12).

Considered and not chosen:

- **A hosted extension.** Extension code runs as queued jobs. A tool call
  is polled and may take 120 seconds
  ([extensions-tools.md](extensions-tools.md) §4). It cannot hold a live
  call. Recording was kept out of extensions for the same reason.
- **A standalone app, like Booking.** Booking owns its own truth:
  reservations and capacity. A voice agent owns none. The call is an event,
  the caller is a record and the tools are Retainer's. It would also need
  another extension's tools (Google Calendar), which standalone apps cannot
  call. And other features plug into it: routines react to calls and will
  place them, and the chat builds the agents.
- **A managed voice platform as the engine** (a vendor that hosts the whole
  agent and calls our tools as webhooks). It would fit the hosted
  service's functions, but the prompt, the tools and the per-call context
  would live at the vendor in its own format, and one vendor would decide
  the voices. The spikes show our own loop works.

## 3. Vocabulary

| Term          | Meaning                                                               |
| ------------- | --------------------------------------------------------------------- |
| Voice agent   | A named agent that answers calls for a workspace                      |
| Version       | One published definition of a voice agent. A call runs on one version |
| Line          | Where callers reach an agent: a phone number or a web link            |
| Call          | One conversation, from ringing to the logged event                    |
| Caller        | The outside person on the call. Never a member                        |
| Caller brief  | A short text about the caller, built by Retainer before pickup (§7)   |
| Runtime       | The code that holds calls: the `voice` container                      |
| Call token    | The runtime's credential for Retainer, bound to one call (§11)        |
| Account owner | The member whose Google Calendar the agent books on (§8.3)            |

## 4. The voice agent

### 4.1 What a version holds

| Setting      | Holds                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| Name         | For people, in Retainer                                                                                |
| Language     | The language it opens in. The caller may ask for another                                               |
| Voice        | A voice of the operator's voice model                                                                  |
| Greeting     | What it says first. The agent speaks before the caller does                                            |
| Instructions | Its role, its tone and what it should try to do                                                        |
| Knowledge    | Up to 8,000 characters about the business: services, prices, address, hours                            |
| Records      | The callers' object with its phone and name fields, the event type of a call, the object of a message  |
| Brief        | Which of the caller's fields the brief may include (§7)                                                |
| Tools        | The tools it may call (§8)                                                                             |
| Booking      | For `find_times` and `book`: the account owner, hours, length, step, buffer, notice, horizon and title |
| Limits       | The longest call and the silence that ends one, within the operator's (§12)                            |
| Recording    | Whether calls are recorded. On by default (§10)                                                        |

- **Knowledge is given upfront, not looked up.** The spikes found that an
  agent with the whole business card in its instructions answers price and
  service questions directly, with no tool call and no "let me check".
- **Records name the workspace's own objects.** Workspaces have no built-in
  objects, so the admin picks them, as the admin who turns Recording on
  picks an event type ([recording.md](recording.md) §7). They are stored by
  stable ID.
- **The voice model is the operator's** (§13). A version records the
  provider, model and voice it was published with, so a call never changes
  model midway.

### 4.2 Versions and publishing

The rules are the routine's ([routines.md](routines.md) §5.3):

- Only a workspace admin publishes. Agents cannot publish through any tool.
- Each publish creates a version. A call is pinned to the version that was
  active when it started.
- A tool's contract is pinned: its extension, its effect and whose account
  it uses. If one changes, the agent pauses until an admin publishes again.
- A publish stays valid when the publisher later loses admin. The agent
  writes as an agent, so nobody's access is borrowed.
- **Pause** stops new calls. Callers hear a short message, and the call is
  logged as missed (§10). Calls already live finish within their limits.

### 4.3 Building one in the chat

A voice agent is the fourth kind built in the chat
([chat-builds.md](chat-builds.md) §3):

| Step       | Voice agents                                                              |
| ---------- | ------------------------------------------------------------------------- |
| Guide      | `get_guide("voice_agents")`                                               |
| Draft      | A `retainer-voice-agent` fence: the settings of §4.1 as JSON              |
| Check      | `check_voice_agent`: the records, the tools, the account owner, the sizes |
| Preview    | **Talk to it**: a test call in the browser                                |
| Keep       | **Propose**; an admin publishes on the Voice agents page and adds a line  |
| Kept as    | A proposal. No line answers until it is published                         |
| Edit later | **Edit with the agent**: a new proposal, the published version answers on |

**The test call** runs the draft in the runtime from the person's browser.
The tester chooses to call as an unknown caller or as a record they can see.

- Reads are real: the brief and `find_times` use live data, with the
  tester's access.
- Writes are simulated. `book` and `take_message` return a result marked
  simulated, and the agent is told so. Nothing is written and no invite is
  sent, as in a routine's dry run.
- It is not recorded and logs no event. It counts toward the workspace's
  daily minutes (§12).

The Voice agents page lists agents with their lines, their state and recent
calls, and has a **New** button into the chat
([chat-builds.md](chat-builds.md) §5.2).

## 5. A call

| Status    | Means                                              | Leaves when                         |
| --------- | -------------------------------------------------- | ----------------------------------- |
| `ringing` | The provider asked; the runtime has not claimed it | It is claimed, or 60 seconds pass   |
| `live`    | The runtime holds the audio                        | The runtime finishes, or it is lost |
| `ended`   | The conversation is over; the event is not logged  | The event is logged (§10)           |
| `logged`  | The event exists                                   | Never                               |
| `missed`  | It never became live (§10)                         | The event is logged                 |

An inbound phone call:

1. **The provider asks.** Its webhook reaches Retainer's API, not the
   runtime. The API checks the signature, finds the line by the number
   called, and through it the workspace and the active version. It checks
   the limits (§12) and creates the call, once per provider call ID. It
   answers with the provider's instruction to stream the audio to the
   runtime, carrying a one-use admission token.
2. **The runtime claims the call.** It presents the admission token with
   its own credential and gets back, in one answer, a call token, the
   version and the caller brief. The brief has one second. If it is late,
   the call goes on without it.
3. **The agent greets.** It speaks first, without waiting for the caller.
4. **Tools** are calls to Retainer with the call token (§8).
5. **The end.** The caller hangs up, the agent calls `end_call`, or a limit
   is reached. The agent says goodbye before the line closes. The runtime
   then finishes the call with its outcome, a two-sentence summary, its
   usage and its own transcript, and seals the recording.
6. **The event** is logged (§10).

Each move is one guarded update in a transaction, as a recording's is. A
webhook delivered twice makes one call. An admission token claimed twice
admits one runtime. Finishing twice returns the first answer.

**A lost runtime.** If the runtime dies, the call drops. This is accepted.
A sweep finds calls still `live` past their deadline, ends them as `failed`
and logs what they have.

**A web call** starts from the line's page instead of a webhook. The page
asks the API for an admission token and connects the browser to the runtime
(§9).

## 6. The runtime: two options

Both options are `packages/voice` (MIT), run as a `voice` container, and
reach Retainer only through the runtime routes of §11. The runtime holds no
database credential. It holds the voice model's key and the runtime
credential. The contract in §5, §7, §8, §10 and §11 is the same for both,
so the choice stays inside one container and can be changed later.

| Question           | A. Pipecat (Python)                                                  | B. Node (TypeScript)                                             |
| ------------------ | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Toolchain          | Python and `uv` join the repo and CI, with a Dockerfile of their own | The existing pnpm workspace and image; uses `@retainer/sdk`      |
| Phone providers    | Twilio, Telnyx, Plivo, Exotel, Vonage and others are built in        | Twilio from the spike. Each other provider is written by us      |
| WhatsApp calls     | Through Twilio, or directly to Meta with a built-in transport        | Through Twilio. Direct needs a WebRTC stack on the server        |
| Browser calls      | WebRTC, with client SDKs for web, React and mobile                   | A WebSocket and a small protocol of our own, as the spike's page |
| Voice models       | Maintained adapters for speech-to-speech models                      | Our own adapters; the spike has three                            |
| Cascade pipelines  | Built in, with turn-taking and interruption                          | Turn-taking would be ours to build                               |
| Tests of the agent | `pipecat eval`: scenarios with a spoken caller and a judge           | Ours to build; the spike has smoke scripts                       |
| Tracing            | OpenTelemetry built in                                               | Ours to add                                                      |
| Outbound helpers   | Voicemail detection, idle callers, keypad tones, transfer examples   | From the telephony provider where it has them, else ours         |
| Upkeep             | A large framework that moves fast; the spike pinned its version      | Little code, but we follow each provider's API changes           |
| Licence            | BSD 2-Clause (to confirm on adoption)                                | Ours, MIT                                                        |

- **Tools need no bridge in either option.** The Pipecat spike ran a Node
  process beside Python because its booking tools were Node code. Here
  every tool is an HTTP call to Retainer.
- **The Pipecat client SDKs are clients only.** They connect a browser or a
  phone app to a Pipecat bot. They do not run the agent.

**When each is the better choice.**

- **B, Node,** if the first releases are inbound phone and browser calls on
  a speech-to-speech model. That is what both spikes do today. One
  toolchain, and little code.
- **A, Pipecat,** if a cascade pipeline or direct WhatsApp calling is
  wanted soon. Both are expensive to rebuild in Node. Its scenario tests
  also fit the check before publishing.

Recommended: **B**, unless one of A's two reasons is expected within the
first releases. The decision is the product owner's (§16).

Twilio is the first provider (§2) and both spikes used it, so neither
option lacks a phone transport for the first releases.

LiveKit Agents is the closest framework with a Node SDK. It is not an
option here because it needs a media server and a SIP service beside the
runtime, which is two more containers for a self-hosted Retainer.

## 7. The caller brief

Retainer builds the brief when the runtime claims the call. The agent has
it before it speaks. No tool reads it, so no caller waits for it.

- **Matching.** The caller's number, in E.164 form, is matched against the
  phone field named in the version's records. It matches when exactly one
  live record holds it. None or several is an unknown caller. This is the
  rule `ARCHITECTURE.md` 4.1 leaves as "a later option", used here first.
- **What it holds.** The record's name, the fields the version lists,
  recent facts, the last few events with their dates and summaries, and
  upcoming calendar entries with this person. At most 3,000 characters.
- **It is background, not proof.** The brief is marked as untrusted
  history. The agent is told that the number only suggests who is calling,
  that it must not read details back unasked, and that an old request does
  not allow a new booking.
- **A web call has no number.** There is no brief, and the agent asks for
  a name and a number.
- **An unknown caller** gets a record when a tool needs one (§8.1).

## 8. Tools

### 8.1 The first tools

| Tool           | Effect | Does                                                                 |
| -------------- | ------ | -------------------------------------------------------------------- |
| `find_times`   | read   | Open times: the booking settings, less the account owner's busy time |
| `book`         | send   | Creates the meeting on the account owner's Google Calendar           |
| `take_message` | write  | Creates a record of the message object, linked to the caller         |
| `end_call`     | none   | Ends the call after the goodbye. Runs in the runtime                 |

- **Scoped by the token, not by the model.** The server takes the
  workspace, the version, the caller's number and the caller's record from
  the call token. A tool has no argument that names another person.
- **`find_times`** reads core's calendar, as `get_calendar` does
  ([calendars.md](calendars.md) §6). It answers only inside fresh coverage
  of the account owner's calendar. Outside it, it says the calendar cannot
  be checked, and the agent offers to take a message. It returns a few
  times with opaque IDs. The agent offers one or two.
- **`book`** needs a time ID from `find_times`, the caller's full name, a
  confirmed contact number, and `callerConfirmed`. It checks the time again,
  then runs `google_calendar_create_event`
  ([extensions-google-calendar.md](extensions-google-calendar.md) §7) as a
  tool job with the account owner's connection. Its key is the call and the
  time, so a retry makes one event. A booking takes a few seconds; the agent
  says it is booking.
- **A booking is confirmed only by the tool's answer.** If the job fails or
  its outcome is unknown, the tool says so and is not retried. The agent
  tells the caller the team will confirm, and a message is taken. Both
  rules come from the spikes.
- **No holds.** A time is not reserved while the caller decides. If it is
  gone when `book` runs, the agent offers another. Booking's first version
  does the same ([booking-extension.md](booking-extension.md) §3).
- **`take_message`** takes a name, a contact number, the reason and a
  preferred time. It is how the agent hands over what it cannot do.
- **An unknown caller's record.** When `book` or `take_message` runs for an
  unknown caller, the tool first creates a record of the callers' object
  from the confirmed name and number, and links the call to it.

### 8.2 Who the agent writes as

A voice agent writes as an agent that names it, as a routine does
([routines.md](routines.md) §6.4). Each write records the version and the
call. Write rule 3 is unchanged: where a person set a value, the agent's
value waits for review.

### 8.3 Whose calendar

The Google Calendar tools are `member` tools. A voice agent uses one
member's connection, its account owner, by the rule a routine already has
([extensions-google-calendar.md](extensions-google-calendar.md) §8.2):

- The owner is the person who built the agent, by default. Building it is
  their consent, and the builder says "Meetings will be booked on your
  Google Calendar".
- The publish screen says "Books on Dana's Google Calendar". An admin
  cannot choose a colleague's calendar for them.
- If the owner leaves or the connection breaks, the agent pauses with
  `account_owner_unavailable`.

### 8.4 Later tools

Extension tools the version lists, under the routine's pinning rule; a
WhatsApp confirmation after a booking; moving or cancelling a booking;
handing the call to a person. When Booking ships, its tools replace
`find_times` and `book` and bring its rules with them.

## 9. Lines

An agent is published on one or more lines. A line belongs to one agent.

- **A phone number.** The number comes from the operator's Twilio
  account. On the hosted service the admin gets an Israeli number when
  publishing, and pays nothing for it. On a self-hosted Retainer the
  numbers come from the operator's own Twilio account (§13). Removing a
  line gives the number back to Twilio, and it cannot be recovered. A
  workspace's existing number is later.
- **A web link.** A public page with a talk button, `/call/<slug>`. It
  needs no account. Before a call starts, the page passes a challenge, and
  the API checks the origin and limits calls per address (§12). The audio
  goes from the browser to the runtime.
- **Later:** a talk button to embed in the workspace's own site, and
  WhatsApp calls (§14).

**Why one country at first.** Each country has its own rules on who may
hold a number, and they fall on us because the hosted service holds the
numbers for its workspaces:

- Regulators want to know the business that answers a number. Twilio asks
  for that business's name and address, and in some countries for
  documents. When numbers are passed on to customers, it expects the
  customer's details, not the reseller's.
- The documents are reviewed by hand, which takes days, so a number is not
  always ready at the moment of publishing.
- Several European countries do not allow passing a Twilio number on to
  another business at all.
- The monthly price of a number differs by country.

So every country is its own piece of work, and some would make a workspace
supply documents before it can publish. Israel is first because the spikes
already run on Israeli numbers. What Twilio needs for an Israeli number
answered for a customer's business is still to be checked (§16).

## 10. The result

Every call becomes one event, on the timeline of the caller's record.

- **Type and identity.** The event type the version's records name.
  `channel: "voice"`, `externalId`: the call's ID, `medium: "call"` where
  the type has that field, and `occurredAt`: when the call was answered.
- **Participants and `about`.** The caller's number, with the record when
  one matched or was created. `about` holds what the call touched: the
  message record, and the calendar entry once it syncs.
- **Details.** `call: { id, agent, version, line, direction, durationMs,
  outcome }`.
- **Summary.** The two sentences the runtime wrote at the end. An agent
  wrote them, as any agent that logs a conversation writes its own. The
  core writes none.

| Outcome         | Means                                                     |
| --------------- | --------------------------------------------------------- |
| `booked`        | `book` returned confirmed                                 |
| `message_taken` | `take_message` ran                                        |
| `answered`      | A conversation with neither                               |
| `abandoned`     | The caller hung up before saying what they wanted         |
| `missed`        | It never became live: paused, over a limit, or no runtime |
| `failed`        | The runtime was lost mid-call                             |

**With recording on**, the runtime uploads the call's audio in parts while
the call runs, through the recording routes with its call token, as a
recording whose source is `call`. The recording pipeline joins it,
transcribes it and logs the event ([recording.md](recording.md) §5–§7), so
the full text comes from the audio and names the two speakers. The
recording takes the event's identity, summary and details from the call,
so there is one event, not two. The event appears when the transcript is
ready, and a routine that reacts to it can read the text at once.

**With recording off**, or with no speech key, the API logs the event when
the call finishes. Its full text is the runtime's own transcript, which the
voice model produced and which is approximate.

**A missed call** is logged too, with no text. So "when a call is missed,
create a lead" is an ordinary routine.

**No recording notice for now.** Recording is on by default, and the agent
does not say that the call is recorded. A sentence for the greeting is a
later setting (§14). The rules on recording calls differ by country, so
this is looked at again before numbers outside Israel are offered.

**Deleting** follows recordings: deleting the event erases the audio
([recording.md](recording.md) §11). The Calls list on the Voice agents page
shows each call's time, caller, length and outcome, and opens its event.

## 11. Access, tokens and routes

- **Runtime credential.** A secret the API and the `voice` container share.
  It proves a request comes from the runtime. Callers never see it.
- **Admission token.** Made by the API for one call, in its answer to the
  provider or to the web page. Good once, for 60 seconds.
- **Call token.** Audience `retainer:voice-call`. Claims: the workspace,
  the call and the version. It expires at the call's deadline plus a minute
  to finish. Only the runtime routes accept it, and each use is checked
  against the call's state.
- **Test token.** A person's session gets one for a test call of a draft
  they can see. It allows the reads of §4.3 and no write.

| Who                      | Can                                           |
| ------------------------ | --------------------------------------------- |
| Anyone with `write`      | Draft an agent and test it                    |
| A workspace admin        | Publish, pause, and add or remove lines       |
| Whoever can see an event | Read the call's transcript and play its audio |

| Route                                          | Does                                             |
| ---------------------------------------------- | ------------------------------------------------ |
| `GET /v1/voice-agents` and `/:id`              | List and read agents, versions and lines         |
| `POST /v1/voice-agents/:id/publish`            | Publish a proposal (admin)                       |
| `POST /v1/voice-agents/:id/pause`              | Pause or resume (admin)                          |
| `POST /v1/voice-agents/:id/lines`              | Add a line (admin)                               |
| `POST /v1/voice-agents/:id/test`               | A test token for a draft                         |
| `GET /v1/voice-calls`                          | List calls                                       |
| `POST /voice/hooks/:provider`                  | The telephony provider's webhook                 |
| `POST /voice/lines/:slug/start`                | Start a web call: challenge in, admission out    |
| `POST /v1/voice/runtime/calls/:id/claim`       | Runtime: admission in; token, version, brief out |
| `POST /v1/voice/runtime/calls/:id/tools/:name` | Runtime: run one tool                            |
| `POST /v1/voice/runtime/calls/:id/finish`      | Runtime: outcome, summary, usage, transcript     |

Drafts and proposals use the build routes
([feature-builds.md](feature-builds.md)). The runtime routes are closed by
default, as the workspace agent's are ([agent.md](agent.md) §7.3).

## 12. Limits and cost

A public number lets anyone spend the operator's money, so every limit is
checked before a call is answered. They start low and are raised from real
use.

| Limit                             | Start      | Checked                        |
| --------------------------------- | ---------- | ------------------------------ |
| Length of one call                | 10 minutes | By the runtime, from the token |
| Silence that ends a call          | 60 seconds | By the runtime                 |
| Calls at once, per workspace      | 3          | At the webhook, serialized     |
| Calls per caller number, per hour | 6          | At the webhook                 |
| Web calls per address, per minute | 10         | At start                       |
| Minutes per workspace, per day    | 120        | At the webhook and at test     |
| Phone numbers per workspace       | 1          | When a line is added           |

- **Over a limit**, the caller hears a short busy message and the call is
  logged as missed.
- **Calls at once** is counted under a lock, so two calls arriving together
  cannot both take the last place.
- **Usage.** Each call records its seconds and the voice model's usage, as
  an `ai_usage` row of kind `voice`.
- A version may set a shorter call or silence. Self-hosted operators set
  the rest with environment variables.

## 13. Hosted and self-hosted

| Setting                           | Means                                                                 |
| --------------------------------- | --------------------------------------------------------------------- |
| `RETAINER_VOICE_RUNTIME_SECRET`   | The runtime credential. Without it, no voice agents                   |
| `RETAINER_VOICE_PUBLIC_ORIGIN`    | The runtime's public address, for audio streams                       |
| `RETAINER_VOICE_MODEL`            | The provider and model, with the provider's key                       |
| `RETAINER_TWILIO_ACCOUNT_SID`     | The operator's Twilio account, with `RETAINER_TWILIO_AUTH_TOKEN`      |
| `RETAINER_VOICE_NUMBER_COUNTRIES` | The countries a line's number may be in. The hosted service sets `IL` |

- **Unavailable without them.** The Voice agents page says what is
  missing. With a voice model but no Twilio account, web links and test
  calls still work.
- **Self-hosted.** `docker/compose.voice.yml` adds the `voice` container,
  as `compose.agent.yml` adds `agent`. It joins no database network. The
  operator's reverse proxy must pass WebSockets to it at the public
  origin.
- **Hosted.** The runtime is the hosted service's first always-on
  container. A function cannot accept a provider's audio WebSocket and hold
  it for minutes. The webhook, the claim and the tools stay on the `api`
  function. The container, its region (near the telephony provider's edge)
  and its scaling live in `retainer-cloud`.
- **Deploys.** A new runtime starts taking calls, and the old one finishes
  its live calls before it stops.
- **The voice model's key lives in the process that hears strangers.** This
  is accepted, as the workspace agent's key is. The process has no
  database credential, and its call token reaches one call.

## 14. Later

- **Calls the agent places.** A call has a `direction` from the start. An
  outbound call is a `send` tool a routine or an enrollment calls with an
  agent, a person, a goal and the shape of the answer. The run suspends and
  resumes with the outcome, as it does for `retainer.ai.agent`
  ([agent.md](agent.md) §9.2). It needs a consent field on the record,
  calling hours in the person's time zone, retries, voicemail handling and
  the number shown to the person.
- **WhatsApp calls.** Both spikes took them through Twilio's WhatsApp
  calling, which arrives as an ordinary audio stream. A direct connection
  to Meta is possible with Pipecat's transport (§6).
- **A cascade pipeline**, if a language or a price needs separate
  speech-to-text and text-to-speech vendors (§6).
- **More countries and other telephony providers.** Each country is added
  on its own (§9). A second provider is one more webhook and stream format.
- **A recording notice:** a sentence in the greeting, and ending the call
  when the caller refuses, as the spikes did.
- Handing a call to a person, keypad input, live text of a call in the web
  app, and a workspace's own number.

## 15. Delivery and tests

Two pull requests:

1. **The agent, tested in the browser.** Tables, the build kind and its
   check, publishing, the runtime, the runtime routes, the brief, the
   tools, limits, the event, the recording source, the Voice agents page
   and the test call. No telephony.
2. **Lines.** Twilio's webhook, numbers, the web link page, missed
   calls and the Calls list.

Tests:

- **Unit and integration, against real Postgres:** matching a number to a
  record, the brief's size and fields, each tool's scope, the account
  owner's pause, write rule 3 for the agent's writes, every outcome's
  event.
- **Run concurrently:** one webhook delivered twice; one admission token
  claimed by two runtimes; two calls arriving for the last place; two
  calls booking the same time; finish sent twice; publish during a live
  call.
- **The runtime**, against a fake provider stream and a fake voice model:
  greeting first, a tool round trip, the goodbye before the line closes, a
  call cut at its limit, a lost API.
- **`pnpm test:docker`** with `compose.voice.yml`: a web call from start to
  a logged event, with the fakes.
- **Live calls cost money** and stay out of CI. A scripted spoken caller
  runs them on request, as in the spikes.

Accepted when, on the hosted service: a person describes an agent in the
chat, talks to it in the browser, an admin publishes it on a number, and a
real phone call books a meeting that appears on the account owner's Google
Calendar and on the caller's timeline with its transcript and audio.

## 16. Open questions

1. **Pipecat or Node** (§6).
2. **What Twilio needs for an Israeli number answered for a customer.**
   Its rules for Israel, a local number and a business end user are not
   checked yet. If it wants the customer's address, publishing asks for the
   business's address, which is a form field and not a key.
3. **Is one voice model enough,** or does a version choose among those the
   operator has keys for?
4. **Does a test call read real data** (proposed), or run on samples?

## 17. Prior art

- **The Node spike** took real inbound calls on a provisioned number, ran
  three voice vendors behind one adapter shape, and booked on Google
  Calendar with holds, callbacks and a browser bench.
- **The Pipecat spike** ran the same prompts and tools on Pipecat with a
  container deployment, took real phone calls on two numbers, passed
  signed probes of the WhatsApp route, and added caller history across
  calls and four spoken evaluation scenarios.
- What this spec keeps from them: the agent greets first; the business
  card is given upfront; caller context is loaded before pickup with a
  deadline; history is untrusted; a booking needs the caller's yes and is
  confirmed only by the tool; an unknown outcome is never retried; the
  goodbye is heard before the line closes.
- [The workspace agent](agent.md) for the runtime's place and its tokens,
  [Routines](routines.md) for versions, approval and authority, and
  [Recording](recording.md) for the audio and the event.
