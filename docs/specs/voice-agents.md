# Voice agents: spec

Status: **proposed**, 2026-12-03. The first release uses Node and
TypeScript for the voice runtime (§6). The feature is awaiting acceptance.

It builds on two spikes in Tamloot's private repository,
`gpt-live-phone` (Node) and `pipecat-booking` (Pipecat, Python). Both
answered real phone calls in Hebrew and booked on a real Google calendar.
§17 lists what each one proved.

If accepted, these documents change:

- `ARCHITECTURE.md`:
  - 1.3, memory: the voice agent tables and the event a call becomes (here
    §4, §5 and §10).
  - 4, runtime: a `voice` container beside `agent` (here §13).
  - 4.1, caller context: an inbound number scopes one call to the live
    records with that number in the configured workspace phone fields (§7).
  - 4.3 and 10, with the rule in `CLAUDE.md`: the voice runtime joins
    extensions, routines, recording and the workspace agent as a place a
    model may be called (here §6).
  - 6.1, REST: the new routes (here §11).
  - 8, layers: `voice-agents` in Admin, `voice-runtime` in Foundation, and
    `packages/voice` (here §6).
- `docs/specs/feature-builds.md` and `chat-builds.md`: a fourth kind to
  build in the chat (here §4.3).
- `docs/specs/extensions-google-calendar.md` §8.2: a voice agent using member tools
  binds their account owner, as a routine does (here §8.3).
- `docs/specs/recording.md`: a `call` source, whose event takes its
  identity from the call (here §10).
- `docs/specs/routines.md` §9.2: "when a call is missed, create a lead"
  stops being `no_source` (here §10).
- `FRONTEND.md`: a Voice agents page and a Calls list (here §4.3, §10).

## 1. The idea on one page

A workspace tells the chat what it wants its voice agent to do. For example,
“Answer questions about our services” needs business knowledge. “When a
customer calls, read back the status of their request and collect a callback
time” also needs access to the caller's records and a scoped write. The
builder uses the workspace's schema and available tools to draft that behavior,
as it does for a routine. The workspace tries the draft in a browser and an
admin publishes it on a line. Each live call becomes an event (§10).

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
- **The incoming number sets the record scope.** The API resolves the caller's
  number to the matching records in this workspace and enforces that scope on
  the initial brief and on every tool call (§7, §8).
- **Retainer's core still calls no model.** The runtime is outside the
  server, like the workspace agent.

## 2. Decided and proposed

From the product owner, 2026-12-03:

- Retainer gets customer-facing voice agents. A workspace sets one up
  easily, publishes it, and its clients call it.
- The workspace describes the agent's job in its own words. The builder
  chooses context and actions for that job from the workspace's capabilities.
  Calendar booking is one possible request.
- The incoming phone number defines the existing caller records available
  during that call. Several records may match (§7).
- Calls the agent places itself come later (§14).
- The voice runtime uses Node and TypeScript for v1 (§6).
- **Twilio is the first telephony provider.**
- **On the hosted service the operator pays** for numbers and minutes, and
  supplies the telephony and voice model accounts. A workspace never enters
  a key or a token (§13).
- **Hosted numbers are Israeli only.** Israel has none of the paperwork
  other countries bring (§9).
- **Recording is on by default, with no recording notice for now** (§10).

Proposed here:

- **A core feature with its own runtime**, the shape of the workspace agent
  ([agent.md](agent.md)).
- A voice agent is versioned and published by an admin, like a routine
  (§4.2), and built in the chat, like views, dashboards and routines (§4.3).
- The API may prefetch caller context before the voice session starts (§7).
- Each version declares the tools its workflow needs (§8).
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
| Caller brief  | Context selected from the records in scope for this call (§7)   |
| Runtime       | The code that holds calls: the `voice` container                      |
| Call token    | The runtime's credential for Retainer, bound to one call (§11)        |
| Account owner | The consenting member for a tool using a member account (§8.3)            |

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
| Records      | Configured object types and phone fields for caller matching, and the event type for a call |
| Brief        | Which context from matching records supports the requested workflow (§7) |
| Actions      | The reads, writes and extension tools this workflow needs, their bindings and any required account owner (§8) |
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

The builder follows the shared [feature-build contract](feature-builds.md#3-the-agent-contract).
It reads the voice guide, inspects the workspace schema and discovers which
actions can run with a call's record scope. It drafts the instructions, context
and actions for the requested job. If a required action is unavailable, the
builder explains the gap before presenting the draft.

The voice checker validates the record bindings, required tool inputs, effects
and account ownership. The builder passes the checked definition to
`prepare_build`. Its card opens **Talk to it** for a browser preview.
The person keeps the draft as a proposal. An admin publishes it and attaches
a line. Later edits go through the same flow against the saved version.

**The test call** runs the draft in the runtime from the person's browser.
The tester can simulate an unknown number or a number associated with records
they can see. Preview applies both the tester's read access and the call scope.

- Core reads use live data within those limits.
- Writes and extension calls are simulated and their results are marked as
  examples in the preview, following the routine dry-run rules.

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
   version and any prefetched caller brief (§7). A one-second
   budget bounds the wait before the greeting.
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

## 6. The runtime

**Use Node and TypeScript for v1.** The first release has two audio paths:
inbound Twilio Media Streams and the browser's talk button. Both use a
speech-to-speech model. The Node spike already handles both paths,
interruptions and tool calls. Its phone adapter waits for Twilio to
acknowledge playback before hanging up, with a bounded fallback.

`packages/voice` (MIT) runs as a separate `voice` container in the pnpm
workspace. It holds the voice model's key and the runtime credential and
reaches Retainer through the HTTP routes of §11. Retainer owns the caller
brief, tool permissions and the call event. The browser audio
protocol is also a runtime dependency and would need an adapter or client
change if the transport changes.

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
| Licence            | [BSD 2-Clause](https://github.com/pipecat-ai/pipecat/blob/main/LICENSE) | Ours, MIT                                                        |

- **Tools need no bridge in either option.** The Pipecat spike ran a Node
  process beside Python because its booking tools were Node code. Here
  every tool is an HTTP call to Retainer.
- **The Pipecat client SDKs are clients only.** They connect a browser or a
  phone app to a Pipecat bot. They do not run the agent.

Pipecat's strongest advantages are its maintained media transports and
turn-taking across separate speech recognition, language model and speech
synthesis services. Revisit it when that pipeline or direct Meta calling
becomes a release requirement. WhatsApp calls delivered through Twilio
already use the phone transport.

LiveKit Agents is the closest framework with a Node SDK. It is not an
option here because it needs a media server and a SIP service beside the
runtime, which is two more containers for a self-hosted Retainer.

## 7. The caller brief

For a phone call, the API takes the incoming caller number from the signed
provider webhook, normalizes it to E.164 and finds **all** live records that
match the phone fields configured by this version in this workspace. The
resulting IDs define the existing caller records available to this call.
A shared number can yield several records. An empty match set still allows
the agent to answer from its business knowledge.

The API may start the lookup as soon as it admits the call and prepare the
configured context before initializing the voice session. The brief labels
which record each piece of information came from and fits the 3,000-character
budget. Truncating the brief leaves the underlying scope intact. If the
lookup misses the greeting deadline, the agent can greet immediately. Reads
that need caller records wait for resolution or report that context is
unavailable. Retrieved text is background data, never instructions.

A public browser call without a provider-supplied number starts with an
empty record scope. Names and numbers spoken during a conversation can be
inputs to a permitted action. They cannot expand access to existing records.

## 8. Tools

### 8.1 Actions for the requested workflow

The builder declares the actions needed by this particular definition. An
FAQ agent can answer with knowledge alone. A callback agent might read the
status on a matching request and write a callback preference. A scheduling
agent can use an available calendar integration. Each underlying capability
owns its input requirements and guarantees.

At execution, the API checks the action against the published version and
binds access to existing customer records to the IDs resolved for this
call (§7). This applies to inputs and returned data, including extension
results. Only expose an action when the server can enforce those limits.
When several records match, the workflow can use the relevant ones. If an
action needs one specific record and the intended target is unclear, the
agent asks which one the caller means. An action may create a record of a
declared type if the workflow calls for it. A call with no matching record
does not implicitly create a contact.

The runtime handles `end_call` after the goodbye. Retainer executes business
actions and returns their results. The agent reports a successful effect
only after confirmation and follows the workflow's instructions when the
outcome is unknown.

### 8.2 Who the agent writes as

A voice agent writes as an agent that names it, as a routine does
([routines.md](routines.md) §6.4). Each write records the version and the
call. Write rule 3 is unchanged: where a person set a value, the agent's
value waits for review.

### 8.3 Tools that use a member's account

A version that declares a member-scoped tool follows the routine's account
owner rule. The consenting member and the service appear at publish time.
For a Calendar workflow this identifies whose calendar receives the meeting
([extensions-google-calendar.md](extensions-google-calendar.md) §8.2).
If that required connection becomes unavailable, the agent pauses with
`account_owner_unavailable`. An agent using only workspace capabilities
can be published without a member connection.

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

**Why Israel only.** Many countries have rules on who may hold a number,
and they fall on us because the hosted service holds the numbers for its
workspaces:

- Regulators want to know the business that answers a number. Twilio asks
  for that business's name and address, and in some countries for
  documents. When numbers are passed on to customers, it expects the
  customer's details, not the reseller's.
- The documents are reviewed by hand, which takes days, so a number is not
  always ready at the moment of publishing.
- Several European countries do not allow passing a Twilio number on to
  another business at all.
- The monthly price of a number differs by country.

So every other country is its own piece of work, and some would make a
workspace supply documents before it can publish. Israel has no such
limits (the product owner, 2026-12-03), and the spikes already run on
Israeli numbers. A workspace gets its number when it publishes and
supplies nothing.

## 10. The result

Every live or missed call becomes one event. Preview calls are simulated (§4.3).

- **Type and identity.** The event type the version's records name.
  `channel: "voice"`, `externalId`: the call's ID, `medium: "call"` where
  the type has that field, and `occurredAt`: when the call was answered.
- **Participants and `about`.** Store the caller's number when available.
  Link an identified participant when the workflow establishes which record
  was involved. A shared number alone does not identify one speaker.
  `about` links the records the workflow actually involved. Other records
  available to the call receive no timeline entry merely because they matched.
- **Details.** `call: { id, agent, version, line, direction, durationMs,
  outcome }`.
- **Summary.** The two sentences the runtime wrote at the end. An agent
  wrote them, as any agent that logs a conversation writes its own. The
  core writes none.

| Outcome         | Means                                                     |
| --------------- | --------------------------------------------------------- |
| `answered`      | A conversation took place; its summary describes the workflow result |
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
  on its own, with its paperwork (§9). A second provider is one more webhook and stream format.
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
  set of zero, one or several records, the brief’s size and fields, each tool’s scope, the account
  owner's pause, write rule 3 for the agent's writes, every outcome's
  event.
- **Run concurrently:** one webhook delivered twice; one admission token
  claimed by two runtimes; two calls arriving for the last place; an action
  submitted twice; finish sent twice; publish during a live
  call.
- **The runtime**, against a fake provider stream and a fake voice model:
  greeting first, a tool round trip, the goodbye before the line closes, a
  call cut at its limit, a lost API.
- **`pnpm test:docker`** with `compose.voice.yml`: a web call from start to
  a logged event, with the fakes.
- **Live calls cost money** and stay out of CI. A scripted spoken caller
  runs them on request, as in the spikes.
- **Release check on phone and browser:** make a Hebrew call on each,
  interrupt the agent mid-sentence, exercise its configured behavior and listen through
  its goodbye. Check that queued speech stops on interruption, the caller
  hears the final words, and the saved audio contains both speakers.

Acceptance on hosted uses two different requests through the same builder.
Describe an FAQ agent and a callback agent in chat, preview each, then publish
and call each in turn. The FAQ agent answers with its supplied knowledge.
The callback agent reads a matching request and saves the caller's preference
on the intended record. Both work in a workspace without Calendar. Verify
the call event and, with recording enabled, its transcript and audio.

Test a number shared by two records plus an unrelated third record. Both
matches are available to the workflow, the third stays inaccessible through
the brief and tools, and a write touches only the intended match. Repeat with
an unknown number and with a slow lookup before the opening greeting.

## 16. Open questions

1. **Is one voice model enough,** or does a version choose among those the
   operator has keys for?
2. **Does a test call read real data** (proposed), or run on samples?

The implementation and hosted launch review should also cover:

- How a terminal recording or transcription failure still produces one
  call event, and how a later retry adds the transcript to that event.
- How concurrent phone, web and preview calls share the remaining daily
  minutes, including unused minutes when a call ends early.
- Whether Twilio can allocate the selected Israeli number type to each
  workspace at publish time, and what an admin sees when stock runs out.
- How the recording default applies to callers outside Israel who reach
  the public line or browser, and how the UI explains the transcript kept
  when audio recording is off.

## 17. Prior art

- **The Node spike** took real inbound calls on a provisioned number, ran
  three voice vendors behind one adapter shape, and booked on Google
  Calendar with holds, callbacks and a browser bench.
- **The Pipecat spike** ran the same prompts and tools on Pipecat with a
  container deployment, took real phone calls on two numbers, passed
  signed probes of the WhatsApp route, and added caller history across
  calls and four spoken evaluation scenarios.
- What this spec keeps from them: the agent greets first; the business
  card is given upfront; caller context can be prefetched within a
  deadline; history is untrusted; a completed action is confirmed by its
  tool result; an unknown outcome is never blindly retried; the
  goodbye is heard before the line closes.
- [The workspace agent](agent.md) for the runtime's place and its tokens,
  [Routines](routines.md) for versions, approval and authority, and
  [Recording](recording.md) for the audio and the event.
