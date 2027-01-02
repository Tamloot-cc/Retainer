# Agents: one entity, rebuilt

**Status** · Being built. As of 2026-12-31, steps 1 to 4 are built and on for
the hosted service, and the first half of step 5 is built
([delivery](#13-delivery)).
High level. It replaces the direction in
[Persistent agents](persistent-agents.md) and would replace
[Jobs](jobs.md), [Automations](automations.md), the
[fenced agent](jobs-agent-fence.md) and the engine half of
[Voice agents](voice-agents.md). Those specs describe today's product until
this one is built. Visual page:
[`artifacts/agents-rebuild/retainer-agents-rebuild.html`](../../artifacts/agents-rebuild/retainer-agents-rebuild.html).

Automations, Jobs and voice agents were built in steps. Today one
automation is a voice agent record, a job plan whose code wraps the agent,
a live conversation engine and a layer that joins them on screen. This spec
designs the feature again from the start, as one entity with one loop.

## 1. Principles

1. **An agent builds the agent.** A person describes what they want to the
   Assistant, Claude or ChatGPT. That agent writes the definition, the
   code and the triggers, tests them and turns them on. A person never
   edits a definition by hand, as with views, dashboards and pages.
2. **Trust the model.** Today's models follow instructions well. We rely on
   Anthropic and OpenAI to resist prompt injection. Instructions are the
   first tool for every behavior.
3. **Safety on demand.** We add a check when a real case or a paying user
   asks for it. Nothing is built in advance (§8).
4. **Lean but extensible.** Few concepts, each with one obvious place to add
   more later.
5. **No backward compatibility.** There are no users. Existing automations
   are rebuilt or deleted, and tables and names can change.

## 2. The idea on one page

```text
Agent         instructions, tools, channels, triggers, one code file
  Assignment  a goal the agent pursues over time
    Run       one short visit: read what is new, act, decide what is next
```

| Concept    | Meaning                                                    | Example                              |
| ---------- | ---------------------------------------------------------- | ------------------------------------ |
| Agent      | A versioned role that works by itself                      | Treatment coordinator                |
| Assignment | A goal, with its notes, inbox, wake-ups and history        | Get Dana from consultation to start  |
| Event      | Something that deserves attention                          | A reply, a timer, a changed record   |
| Run        | Seconds or minutes of thinking and acting on new events    | Answer Dana and set a timer          |
| Action     | One tool call, saved before it is carried out              | Send the summary email               |

An assignment lasts minutes or months. Each run is short. Nothing stays
running between events.

What changes from today:

| Today                                                   | Rebuilt                                                |
| ------------------------------------------------------- | ------------------------------------------------------ |
| Plan code wraps the agent and offers it slots           | The agent runs the loop and calls code as tools        |
| A live conversation engine and a job engine, with a brief and a report between them | One loop. A WhatsApp message is an event like an email |
| A voice agent record that became "the agent"            | An agent. Voice is one of its channels                 |
| State kept as flags in a plan's notes                   | The agent's own notes plus the action history          |
| A plan with no agent for simple routines                | A routine: a function on the same agent                |

## 3. The agent

A definition has six parts. The builder writes all of them.

| Part         | Holds                                                                 |
| ------------ | --------------------------------------------------------------------- |
| Instructions | The role in plain words: goal, how to work, when to stop, what it knows |
| Tools        | What it may do: native tools, extension tools and its own functions (§4) |
| Channels     | Email, WhatsApp and phone, each bound to a connected account or number |
| Triggers     | What starts or wakes work (§6)                                        |
| Code         | One file of functions: tools, routines and a context builder (§4)     |
| Limits       | Days, runs, sends and model spend per assignment                      |

Definitions are versioned, and a version never changes. A run uses the
active version at its start and keeps it to its end, also when another
worker finishes it after a crash, so a saved decision is carried out by the
code it was made for. The next run takes the version active then. An edit
returns an undo, as other agent writes do ([agent trust](agent-trust.md)),
and an undo is a new active version under the same rule. The account, the
limits and the stop rule are checked each time an action is carried out,
not once per version.

A simple automation is still an agent. "Send a fixed email when a field
changes" is an agent with one trigger and one routine, and no model call.
The product has one entity, one list and one page.

## 4. Code: the agent calls it

Each agent version may carry one code file. It runs in the sandbox Jobs
uses today. It exports up to three kinds of function.

| Kind      | Called by            | For                                                         |
| --------- | -------------------- | ----------------------------------------------------------- |
| Tool      | The agent, in a run  | Anything that must be exact: a designed email, a price, a check before a send |
| Routine   | A trigger, directly  | Work that needs no judgement: confirm a visit, refresh a page |
| `context` | The runtime, before each run | Extra data to load into the prompt (§7.1)           |

```ts
// Illustrative. The real signatures come with the build.
export const tools = {
  sendLetter: tool({
    description: 'Send a designed email. kind: summary, proposal or nudge.',
    async run({ kind, text }, ctx) {
      if (kind === 'nudge' && !ctx.history.sent('sendLetter', { kind: 'summary' }))
        return refuse('Send the summary first.');
      return ctx.email.send({ to: ctx.contactEmail, ...compose(kind, text) });
    },
  }),
};

export const routines = {
  async confirmVisit(event, ctx) { /* email the new or moved visit */ },
};

export async function context(ctx) {
  return { appointments: await ctx.records.query('appointment', /* upcoming */) };
}
```

A function can read and write records, send through the agent's channels
and call a model for one step.

**A routine runs as a run.** A trigger that names a routine starts an
assignment whose runs call that function in place of the model. Its sends
and writes go into the same action log, under the same limits, stop rule,
attempts and recovery (§9). There is one execution path, not one for agents
and one for routines. Most routines finish in one run. One that must come
back, such as a reminder the day before a visit, ends with a wait and a
wake-up like any run, and is called again when it comes due. The page keeps
these assignments apart from the ones a person follows. A routine can also
start or wake an assignment the model handles, when fixed work turns into
work that needs judgement.

Each step inside a function that sends, books or writes is its own action
(§9).

What is dropped is code as the orchestrator: a `main()` that decides when
the agent may act, hands it slots and keeps a state machine in notes.

## 5. The assignment

An assignment belongs to one agent and owns everything that lasts: the
goal, instructions added for this work, the agent's notes, the standing
call brief (§7.2), an inbox of events, pending wake-ups, the action history and usage.

It has one optional link, **`about`**: a record of any object. The page
lists assignments by it, a trigger can keep one live assignment per record,
and the context builder loads it. Many assignments have none.

Who the agent talks to is not a field. An assignment owns the **addresses**
it has written to or been reached on: phone numbers and email threads. A
reply finds its assignment through the address. An address has one live
owner at a time (§6).

| Agent                 | `about`   | Talks to                     | Assignments                          |
| --------------------- | --------- | ---------------------------- | ------------------------------------ |
| Treatment coordinator | The child | The parent's phone and email | One per child                        |
| Receptionist          | None      | Whoever calls or writes      | One per call or chat, then it finishes |
| Opportunity scout     | None      | Nobody                       | One per schedule tick, or one standing |
| Deal follow-up        | The deal  | The deal's contacts          | One per deal                         |
| Renewals              | The contract | The buyer, and the account manager inside | One per contract            |
| Enrichment            | The company | Nobody                     | One per new company, then it finishes |

A standing assignment keeps its notes between wakes, so a weekly scout
remembers what it already reported. A new assignment per tick starts clean.
The trigger chooses.

One run at a time per assignment. Assignments are independent of each
other.

The clinic's coordinator is the first agent, not the model for the design.
The others in the table test it: enrichment for volume (§9), the scout for
memory with no record and no conversation, renewals for two parties and a
wait that a change can cancel (§7).

## 6. Events and triggers

Everything that reaches an assignment is an event in its inbox: an incoming
message, a call that ended, a wake-up coming due, a watched record change,
an instruction from a member, an answer to a question the agent asked.

A **trigger** belongs to the agent. It names what to listen for and what to
do.

| Listens for                          | Does                                                    |
| ------------------------------------ | ------------------------------------------------------- |
| A record change, with a filter       | Starts or wakes an assignment, or runs a routine        |
| A schedule                           | Starts a new assignment, wakes a standing one, or runs a routine |
| An incoming message or call on a channel | Wakes the assignment that owns the address, or starts one |
| A person or an agent asking          | Starts an assignment by hand, with a goal and instructions |

Routing an incoming message:

1. If an assignment of this agent owns the address, it gets the event.
2. Otherwise the channel's incoming trigger starts an assignment. With no
   such trigger the message is kept and shown, and nobody answers.

**One owner per address.** The first assignment to write to an address
owns it until it ends, as threads work today. A parent of two children has
one WhatsApp number and two assignments:

- The second assignment's send there is refused, with the owner named. It
  passes its message to the owner, which writes to the parent.
- The owner's context lists the agent's other live assignments linked to
  the same person. "Can we move both appointments?" reaches one run. It
  answers, and tells the other assignment what changed.
- Each assignment changes only its own notes, wake-ups and watches.

Email threads are separate addresses, so each child can have its own. A
builder who expects one conversation for the family makes one assignment
per parent.

**Messaging the agent.** A member, or a member's agent, can write to it
from the agent's page, MCP, the CLI or the SDK. This is today's job note,
made one operation with two targets:

- To an assignment: the message is an event. It wakes the assignment, and
  the agent reads it as a member's word, not the customer's.
- To the agent: it starts an assignment with the message as its goal, such
  as "call Dana and ask about Thursday".
- From another assignment of the same agent, through a tool every agent
  has: the same event, read as a colleague's word.

Each message carries a key, so a retry does not deliver it twice.

An assignment's own writes do not wake it. A late reply to a finished
assignment goes through routing again and never reopens it silently.

## 7. A run

```text
Event → inbox → claim → build context → model ⇄ tools → ending → settle
```

1. Claim the assignment and the events waiting in its inbox.
2. Build the context (§7.1).
3. Let the model call tools until it ends its turn or reaches a limit.
   Events that arrive meanwhile are read between steps.
4. Save the ending and mark the events handled, in one transaction.

Each run ends one of three ways. **Wait** names what it waits for: a
wake-up, a reply, a call. **Ask** puts a question to a member. **Finish**
records an outcome. A run with no ending, or a wait with nothing to wake
it, is an error. The assignment stays live, shows the error and tries
again, as jobs do today.

Every agent has a few tools for its own assignment: update its notes, set
and cancel wake-ups, watch a record, read older history, ask a member,
finish. An assignment can hold several wake-ups and watches.

Wake-ups and watches belong to an assignment, and the agent sets them
during a run. Triggers belong to the definition, and the builder writes
them. An agent does not edit its own definition in a run.

A wake-up and a watch can cover the same wait: "Friday, unless the contract
is renewed first". Whichever comes first wakes the agent, and it cancels
the other. A wake-up left behind costs one short run, which sees the
current state and ends.

A watch is checked when it is set. The runtime compares the record with
what the run was shown in its context. If the change has already happened,
the watch fires at once, so an assignment never waits for something that is
already true.

### 7.1 Context

Each run starts fresh, seconds or months after the last one. The agent must
not spend its first steps finding out who it is talking to, and during a
call a tool call is a silence on the line. So the runtime loads the context
before the first model step, the same way for email and chat. A call
gets a shorter form of it, the call brief (§7.2).

The rule for what to load: **if the agent could not know to look for it,
load it.** The rest can wait behind a tool.

| Part               | Holds                                                         |
| ------------------ | ------------------------------------------------------------- |
| Why now            | The event that started the run, and everything that arrived since the last run |
| Where we left off  | The goal, added instructions, the last ending, the agent's notes and the open items |
| What is true today | Current values of the `about` record, its linked records and facts, the record an address matches, the conversation, and whatever the agent's `context` function adds |

Nothing is carried from one run's context to the next. Records are read
again every time, so a run a month later sees today's values.

The first two parts and the records are the default, built by Retainer.
For a record it is what `get_context` returns today. The agent's `context`
function, if it has one, adds to it: a renewals agent loads the contract, a
weekly scout the deals that changed since Monday.

**Open items.** The runtime lists what is still open on every run, however
old it is:

- Questions the agent asked a member, with the answer when there is one.
- Pending wake-ups and watches.
- Actions whose result is unknown (§9).

It knows these because they went through its tools. A promise or a standing
instruction that exists only in a conversation is different: "I'll call you
Friday", "check with me before you contact legal". The agent writes those
in its notes before it ends the run, and the default instructions tell it
to. Notes are loaded whole and never summarized, so an instruction from
three months ago is still in front of the agent.

**Long conversations.** The conversation is loaded whole while it fits.
When it outgrows its share of the prompt, the runtime saves a summary of
the older part on the assignment, with the last event it covers. Later runs
reuse that summary and add the newer messages word for word. The assignment
page and `get_assignment` show the summary. Its cost counts against the
assignment. When summarizing fails the agent sees how many messages are
missing and how to retrieve them. The summary is
rewritten only when the newer part grows too long again. Exact old wording
stays reachable through the history tool. Coding agents call this
compaction and do it in the harness, around the model. Here the assignment
is the long session. The summary preserves preferences and commitments,
with notes always loaded in full.

**Order and size.** The prompt is put together in this order:

1. The instructions and the tool list. They are fixed for an agent version.
2. The assignment: goal, added instructions, notes and the last ending.
3. The open items.
4. The records: `about` and any record an address matches.
5. What the `context` function returned.
6. The conversation: the summary, if there is one, then the recent messages.
7. The new events and the time.

The loaded part has a size limit. When it is over, the older conversation
is cut first, then linked records. Notes, open items and new events are
never cut. If the `context` function fails or runs too long, the run goes
on with the default and the context says what is missing.

**The prompt cache.** It lasts minutes, so it does nothing for runs that
are weeks apart. Part 1 is the same for every assignment of an agent and
comes first, so the cache helps in three places: between the model steps of
one run, between runs minutes apart in a chat, and across the assignments
of a busy agent.

This one step replaces the brief a live conversation gets today and the
loading each plan's code does by hand.

### 7.2 Channels

Text needs no engine of its own. An email and a WhatsApp message are both
events, and both wake a run. Agents can use the workspace’s single Resend
inbox once an admin enables the extension. Each assignment inherits its
agent’s inbox. Personal mailboxes are outside step 1. Today a separate live conversation answers
WhatsApp and reports back afterwards.

People send several short messages in a row: "Can you book me", "Thursday",
"after 3". Each is saved when it arrives. A chat run starts after a short
pause since the latest message, with a limit on the total wait, so they
reach the model together. An email starts its run at once.

A phone call needs an open audio connection and a speech model, so the
voice runtime stays a separate container. It becomes a transport:

- Its tool calls go through the same dispatch and land in the same action
  history.
- The transcript joins the assignment's history, and the end of the call is
  an event. Other events wait in the inbox while the call is live.

An incoming call with no assignment starts one, as a message does.

A call and a run of the same assignment do not act side by side. No run
starts while a call is live. A call that comes in during a run is answered
at once, from the brief. The run learns of it between steps, sends nothing
more to that person and ends with a wait. Both write to the same action
log, so the run after the call sees what each did.

**Voice is not text with sound.** The speech model has less room than the
text model and follows a long prompt less reliably. A tool call is a
silence on the line, and a call starts talking at once, with no time to
read first. So the text agent thinks before and after the call, and the
speech model talks from a short **call brief**.

| Call                              | The speech model starts with                                      |
| --------------------------------- | ----------------------------------------------------------------- |
| Outgoing                          | The agent's voice instructions and a brief the text agent writes in the run that places the call: why we call, how to open, what to find out, the few facts that matter, what to leave out |
| Incoming, on a live assignment    | The voice instructions, the assignment's **standing brief**, and fresh open items and key record values from the runtime |
| Incoming, from an unknown number  | The voice instructions only                                       |

The standing brief is a short text on the assignment: "if they call, here
is where things stand". The agent updates it at the end of a run, and the
default instructions tell it to. No model runs between the ring and the
answer. The runtime's fresh part covers what changed since the brief was
written, and it has its own, smaller size limit for voice.

During the call the speech model keeps its tools for the rare lookup.
After the call the transcript arrives as an event, and the text agent does
the work in a normal run: records, the follow-up, the next wake-up.

### 7.3 What an agent produces

| Output             | What                                              | Where a person sees it                    |
| ------------------ | ------------------------------------------------- | ----------------------------------------- |
| Records            | Writes to the CRM, each with an undo              | On the record, with the agent as the actor |
| Messages and calls | Sent through its channels                         | The conversation, on the agent's page and the record |
| Words for the team | A question (the ask ending) and an outcome (finish) | The agent's page, on the assignment      |
| Its trail          | Notes, runs and actions                           | The agent's page                          |

**Post an update** collects a short plain-text finding for workspace readers
without a record. Show updates newest first on the agent and in Home’s
existing activity list. List them through REST, MCP, SDK and CLI. The run
and tool call identify one post across retries. Tests hold the post.

**Team messages.** Write to the agent’s answering WhatsApp number from
your account’s linked WhatsApp. The signed Twilio form must have a visible
From matching WaId. Use the existing signed-in, code-verified link, unique by
phone, active before receipt, still fresh in this workspace with phone matching
on. Require a current non-viewer member with WhatsApp access. A matching CRM
person, hidden number, expired link or uncertain identity means external.
An attributed message counts as activity on the link. An expired link stays expired.
Only the individual delivery carries the member’s name and ID. It follows
the conversation it belongs to or starts work through the normal trigger.
A signed Twilio [OriginalRepliedMessageSid](https://www.twilio.com/docs/messaging/guides/webhook-request)
(available for replies within seven days) must identify a sent agent message in this workspace and chat. Its author
identifies the live, non-test assignment of the agent owning or answering
this chat. An unmatched quote stops there. Never transfer the conversation.

Without a quote, find open questions for that member on this agent. With none,
continue the conversation. With several, return numbered question excerpts
in TwiML. Save their ordered IDs on the inbound message. A number in the next
text within 15 minutes selects the original text for that question after checking membership,
agent and open recipient again. Above ten, ask for a direct reply or the app.
With one question, an exact option or a direct free-text response to a
free-form question uses the app’s answer operation under the assignment lock.
Record the member, WhatsApp and the original message SID. A follow-up question,
attachment, unmatched choice or request such as “Please check” gives guidance
and keeps the question open. A quote without a pending question gives guidance.
A direct answer to a listed question invalidates the pending text. After
selection or expiry reserve list numbers for one day to prevent a stale pick
answering another question. A member can type `Answer 2` for a numeric answer.
This grants no configuration rights.

[Resend’s received email](https://resend.com/docs/api-reference/emails/retrieve-received-email)
exposes headers and From without a documented trusted mailbox identity.
Even passing SPF, DKIM and DMARC can establish domain alignment only.
Keep email external, including mail from a member’s verified address.

## 8. Safety: two levels

1. **Instructions.** The default for every behavior.
2. **Code in a tool.** When something must be exact, the builder gives the
   agent a function of its own in place of the raw tool. The function
   checks and then acts, or refuses with a reason the agent reads. Order of
   messages, "send once", contact hours and "call only when asked" all fit
   here.

The runtime keeps what it has today because it is built and it bounds
cost: the limits of §3, the stop rule (a filter on the `about` record that
ends an assignment and blocks its sends) and the gap between proactive
sends. Workspace isolation, row-level security and actors taken from the
credential do not change.

Not built until someone asks:

- A data fence. The agent reads what its tools allow, across the workspace.
- Declared contact hours or "once" as settings.
- A per-action approval.
- Prompt-injection detection or a policy language.

Each has an obvious home when its time comes: a declared rule on the agent,
checked where tools are dispatched.

### 8.1 Limits and guardrails today

Read from the code on 2027-01-02. The defaults marked * are server settings.

**What an agent cannot reach.**

- Building views, dashboards, pages or agents. The model can search and fetch through Anthropic. It and code can read individual records, totals, members, saved views and guides and write batches of up to 50 records.
- MCP servers. Outside tools are installed extensions only.
- A shell or files. Its code file has no imports, network or files, and a run
  cannot change it.
- Personal mailboxes (§7.2).
- Other agents: only code starts an assignment, and only of the same agent.

**How much it can do.**

- **Assignment**: days, runs, sends and model spend, all set by the builder.
- **Run**: 100 model answers, and 100 writes and sends together.
- **Run time**: 840 seconds per attempt, with or without code, in up to 3 attempts.
- **Context**: about 60,000 tokens, 30,000 of them for the conversation. A
  tool result is cut at 60,000 characters.
- **Code call**: 200 steps and 192 MB. `context` gets 20 seconds. `ctx.model`
  has 1,000 calls a day per workspace *.
- **Workspace**: 4 runs at once *.
- **Calls**: 10 minutes each, 120 minutes a day and 3 at once per workspace *,
  and 6 incoming calls an hour from one number.
- **Triggers**: 20 per agent. A schedule fires at most every 15 minutes.

**Guardrails that are always on.**

- An Editor, an Admin or a connection that person trusts turns an agent on. It
  acts for that member and stops when they lose access.
- Only an account's owner gives its tools to an agent.
- Writes carry the agent as actor, with history and undo, and do not overrule
  a value a person set.
- A booking is refused when the time is taken or cannot be confirmed as free.
- An unknown send holds every other send to that person (§9).
- A conversation has one owner (§6), and WhatsApp free text has its window.
- The voice on a call updates records and sends nothing.
- An agent's own writes do not fire its triggers. A chain of starts ends 8 deep.
- An ending stands only when it is real (§9).
- A test holds sends and record writes. Pause stops effects at once.

**Decided on 2027-01-02.** Make the agent more capable first: web search and
fetch, the Assistant's record tools, and longer runs. MCP servers as tools need
a design. A computer of its own, with a shell, files and network, is deferred.

## 9. Durability

"Durable" covers three guarantees. They are built in different places.

| Guarantee  | Question                                                              | Answered by                          |
| ---------- | --------------------------------------------------------------------- | ------------------------------------ |
| Execution  | If a worker dies mid-run, is the work picked up without repeating an action? | The runtime core and the saved decision, below |
| History    | Can the agent look up what happened?                                  | Events, conversations and the action log, through tools |
| Continuity | Does a run three weeks later know where it left off, before any tool call? | The context (§7.1)              |

A durable execution engine gives only the first. It does not decide what
the model sees. Continuity is where this design does its new work.

For execution, keep the decision Jobs made: the assignment holds the state
and every run starts fresh. An agent cannot be replayed, so replay engines
add nothing here.

Keep the core of today's `job-runtime`: claim and lease, settlement, the
inbox and delivery receipts, thread ownership, and the action log with its
provider identities. It is built, tested and model-checked. Delete the plan
layer above it.

The core already holds these, and the rebuild keeps them:

- **Conversations before bulk work.** A workspace has a limit on runs in
  progress. An event from a person (a message, a call, a member's word) is
  claimed before work a trigger started, so an import of 5,000 companies
  does not delay a chat.
- **No ending over unread input.** A message that arrives during a run's
  last step gets one more run, whether the run ended with finish or wait.
- **Three attempts.** A run that fails three times is shown as failed on
  the assignment, which stays live and tries again later.
- **No duplicate events.** A provider's repeated delivery is recognized on
  arrival.
- **Pause and Stop.** Stop takes effect at once, also on a run in progress.

Add two things:

- **Several wake-ups and watches** per assignment, in place of one timer.
- **A saved decision.** The model's tool calls are saved, with stable
  action IDs, before any is carried out. A worker that takes over after a
  crash continues from them and does not ask the model again. An outside
  action whose result is unknown, a send or a booking, blocks a repeat
  until it is resolved. The runtime asks the provider by action ID where
  the provider can answer. Where it cannot, the action is an open item
  (§7.1) and the agent checks or asks a member.

**Inside a function.** A tool or a routine may take several outside steps:
book, then send, then write. The saved decision covers the call to the
function, not the steps inside it. So each `ctx` call that sends, books or
writes is its own action, saved before it is carried out, under the calling
action's ID and a name the code must give the step. After a crash the
function runs again from its start:

- A step that finished returns its saved result and does not act again.
- A step whose result is unknown blocks, as above, and the runtime refuses
  every later step of that call.
- A read made through `ctx` is saved too, so "find a free slot, then book
  it" sees the same slot the second time.
- A step that comes back with a different request under the same name is an
  error on the assignment, not a second send.

Today's action log already keys actions by a name from the plan's code and
refuses a changed request under the same name.

The four crash cases are in the
[evaluation](persistent-agents-evaluation.md). A fifth was added: a function
that dies between its second and third step. All five were run on
2026-12-30 against today's claim, dispatch and settlement code, with each
worker killed as a real process, and
[all five pass](persistent-agents-evaluation-results.md). The core needed
one new table and one branch, no fake plan and no second engine.

The experiment also sharpened two rules. An unknown send holds back every
send to the same person, on any channel and however it is worded, and the
server works out who "the same person" is. An ending stands only if the
other calls in the same answer finished and no event arrived after the
model last read the inbox.

No third-party engine owns this state.

| Considered                         | Why not                                                         |
| ---------------------------------- | --------------------------------------------------------------- |
| Absurd                             | The closest fit: Postgres only, small. Its checkpoints would sit beside our action log. First choice if our own saved decision grows into an engine |
| Restate                            | A separate server with its own store, for us and every self-hoster |
| Workflow DevKit, Postgres world    | Needs an always-on worker, and it is built on replay            |
| DBOS                               | Postgres only, but built around a long-lived process            |
| Mastra durable agents              | See below                                                       |
| AWS durable functions              | Cannot be self-hosted                                           |

Dependencies are welcome where others' work helps us directly: the model
loop, the voice model SDK and the sandbox.

**Mastra runs the model loop, not the durability.** The Assistant already
runs on Mastra and this loop does too. Mastra can also save a snapshot of
an agent or workflow so it suspends and resumes. We do not use that here:

- An assignment's state must commit in one transaction with its limits,
  its handled events and the action log. A Mastra snapshot would be a
  second copy of the state, in Mastra's own tables.
- It covers the smaller half. It has no inbox, no lease per assignment, no
  routing by address and no rule against repeating a send whose result is
  unknown.
- Durable agents are in beta, and the hosted deployment already skips
  Mastra-only table changes.

The docs of `@mastra/core` 1.91.0 were read on 2026-12-30 and confirm it.
Mastra's own text says a tool call whose result is not in the snapshot runs
again after a crash, and its answer is to make tools idempotent, which is
our action log. Three ideas are borrowed: save the model's response before
any tool in it runs, never use the model's tool-call ID as an action's
identity because providers reuse them, and check the lease in the same
statement as each write. The loop hooks we use are in the
[step 1 contract](agents-rebuild-step-1.md#54-the-mastra-hooks).

### 9.1 Where it runs

The runtime does not know where it runs. It has one entry point: handle the
events waiting for this assignment. Self-hosting calls it inside the server
process.

Hosted starts on Lambda. An event starts its run directly, without waiting
for a poll. Chat latency is measured in step 3 (§13).

If a WhatsApp answer is too slow, add an always-on worker for chat events
and leave bulk work on Lambda:

- It is a second small task on the cluster the voice runtime uses. It reads
  events from Postgres, so it needs no load balancer.
- It removes the cold start, holds the chat pause in memory and makes it
  possible to steer a run in progress.
- It is one more service to deploy and watch.

It does not share the voice task. That task is small and holds live audio:
a heavy text run beside a call risks the audio, and every runtime deploy
would cut calls in progress.

## 10. Building and managing

A person says what they want. The building agent:

1. Reads the schema, the tools, the connected accounts and the guide.
2. Writes the definition, the code file and the triggers.
3. Reviews direct send tools that can bypass code and tests allowed and
   disallowed requests on a real record. A test run sends nothing and writes nothing:
   each send and write returns what it would have done, and the result is
   that list. Today's preview does this for a plan.
4. Turns it on, if it is trusted to act for its person
   ([agent trust](agent-trust.md)). Otherwise the person gets a link and
   decides.

The same operations exist in MCP, REST, the CLI and the SDK: create, edit,
test, turn on, pause, start an assignment, instruct one, stop one, and read
definitions, assignments, runs and actions. Names come back beside IDs, and
errors say how to fix the call.

People see one list and one page per agent: its assignments and where each
stands, its conversations, and its setup in plain words. A person can
pause, message the agent or one assignment (§6), answer a question or stop
it. To change the setup they ask an agent.

States and errors are kinds and codes with the actions allowed next, never
English to be parsed, so agents and screens read the same thing.

Left out on purpose, as §8 does for safety: a required hand-over action, a
comparison of what each version may do, a checked dry run with a result
card, and a pause when a member's account is lost. Instructions, trust
given at connect and a clear tool error cover them.

## 11. What goes and what stays

| Goes                                                        | Stays                                              |
| ----------------------------------------------------------- | -------------------------------------------------- |
| Plan code as orchestrator, slots, the agent bridge          | The runtime core of §9                             |
| Plan drafts, per-step grants, the family fence              | The sandbox                                        |
| The text conversation engine, the brief and the report      | The voice container, as a transport                |
| The Automations layer that joins a voice agent and a plan   | Email and WhatsApp adapters, templates, numbers    |
| The names `voice_agents`, `job_plans`, `jobs`               | Trust, undo, the stop rule, the send gap, limits   |

`jobs`, `job-runtime`, `voice-agents` and `automations` are about 29,000
lines of server code today, without tests. Most of the first, third and
fourth go.

## 12. The clinic's agent, mapped

The live automation in the clinic workspace is one agent with an 885-line
plan. Under this design:

| What the plan does today                                  | Becomes                                              |
| --------------------------------------------------------- | ---------------------------------------------------- |
| Answers, books, replies, chooses its next wake-up         | The agent                                            |
| Picks which child a parent's follow-up is about           | One assignment per child. The parent's number has one owner (§6) |
| Loads the card, family, facts, conversations and visits   | The default context, plus a short `context` function |
| Designed HTML emails                                      | A tool: the agent writes the words, the code builds and sends |
| Fills the card from a recorded meeting, contacts nobody   | A routine with one model step, in one short run      |
| Refreshes the patient's page when the card changes        | A routine                                            |
| Confirms a new or moved visit, reminds the day before     | A routine on the appointment                         |
| Sets the stage to booked                                  | A routine                                            |
| Summary before nudge, page sent once, a call only when asked | Checks inside the tools that send                 |
| Contact hours and "may write first now"                   | Instructions, and a check inside the proactive send tool |
| Three unanswered messages, then ask the team              | Instructions, with the count in the context          |
| Stop when treatment started or on "do not contact"        | The stop rule, as today                              |

About 250 to 300 lines remain as tools and routines. That is an estimate
until the agent is rebuilt, and part of the difference moves into
instructions and evals. The measure that counts is the acceptance test of
§13: an outside agent can build this agent and keep it working. Behavior
that moves from code to the model needs an eval run before the switch.

## 13. Delivery

Build it as a new feature beside today's, then delete the old one.

| Step | Status on 2026-12-31 |
| ---- | -------------------- |
| 1. The loop | Built and on for the hosted service since 2026-12-30 ([live results](agents-rebuild-step-1.md#the-live-tests-on-the-hosted-service)) |
| 2. Code and triggers | Built and on since 2026-12-30 (#567). The merged code has not run on a real mailbox ([done means](agents-rebuild-step-2.md#13-done-means)) |
| 3. Channels | Built and on since 2026-12-31 (#569, #570). Tried on real phones; one check is left, a template delivered after a real closed window ([done means](agents-rebuild-step-3.md#12-done-means)) |
| 4. Building and screens | Built and on since 2026-12-31 (#572, #573): the test run, the reads, the Assistant and the screens. The Assistant built an agent there, and its tests saved nothing ([done means](agents-rebuild-step-4.md#13-done-means)) |
| 5. Switch | The first pull request is built: what agents lacked for the clinic, and the evals of a made-up one ([results](agents-rebuild-step-5.md#55-what-the-first-runs-showed)). The switch and the deletion have not started ([build contract](agents-rebuild-step-5.md)) |

1. **The loop** ([build contract](agents-rebuild-step-1.md)). Agent,
   assignment, events, runs, context, the saved decision, the assignment
   tools, on Mastra's model loop. Email only, through the admin-enabled
   workspace Resend inbox.
   The five crash cases of §9 passed on a prototype, which is the
   starting point.
2. **Code and triggers** ([build contract](agents-rebuild-step-2.md)).
   Tools, routines, the `context` function, extension tools, and triggers for
   record changes, schedules and new incoming email.
3. **Channels** ([build contract](agents-rebuild-step-3.md)). WhatsApp on the same loop, then voice as a transport.
   Chat latency was measured on Lambda (median 9.3 s, 0.1 s of it waking), so
   the worker of §9.1 was not added.
4. **Building and screens** ([build contract](agents-rebuild-step-4.md)).
   The guide, MCP, CLI, SDK, the list and the page.
5. **Switch** ([build contract](agents-rebuild-step-5.md)). Rebuild the
   clinic's agent, run its evals, delete Jobs, the text conversation engine and
   the Automations layer.

**Acceptance.** An external agent builds the clinic's agent from a plain
request using only MCP or the CLI. The journey in
[Persistent agents §12](persistent-agents.md#12-first-acceptance-test)
passes, with a routine and a tool check added. Two continuity cases are
added to it:

- An instruction given three months ago, no longer among the recent
  messages, is still followed.
- A linked member supplies the answer by WhatsApp in the same assignment. The next day the patient
  calls, and the agent knows the answer before it says hello.

## 14. Open items

Each has the suggested answer, or what was decided and built.

Before step 1:

| # | Open item | Suggested answer |
| - | --------- | ---------------- |
| 1 | **The step 1 contract.** [Written](agents-rebuild-step-1.md), with the crash results in it, and reviewed by Claude Code and Codex | Built, and on for the hosted service |
| 2 | **The code file's API** (step 2). What a tool or routine gets in `ctx` | Built in step 2: `ctx` offers the same operations the agent's tools do, with SDK shapes, and the code names every step ([contract §4.2](agents-rebuild-step-2.md#42-ctx)) |
| 3 | **Renaming the tables** (step 5). Agents run on the `job_*` tables until plans are deleted | Rename in one migration at step 5. Interfaces use the new names from step 1 |

With the step that needs them:

| # | Open item | Suggested answer |
| - | --------- | ---------------- |
| 5 | **Sharing an address** (step 3). "Can we move both appointments?" | Built in step 3: one live assignment owns a channel, number and person, across agents ([contract §5.1](agents-rebuild-step-3.md#51-whose-conversation-it-is)). The two-children case is checked in the clinic's eval in step 5 |
| 6 | **The chat pause** (step 3) | Built with 4 seconds since the latest message and 15 in total. Tune on real chats |
| 7 | **Chat speed on Lambda** (step 3) | Measured: a median of 9.3 s, of which waking and starting take 0.1 s. No worker ([contract §12](agents-rebuild-step-3.md#12-done-means)) |
| 8 | **Events during a call** (step 3) | Built as suggested: they wait, and the run after the call handles them |
| 9 | **Asking the text agent during a call.** A tool the speech model calls when the brief is not enough | Not built. Later, if real calls show the brief falling short |
| 11 | **Summary quality** (built) | The agent's own model writes it, told to keep commitments and preferences. Notes are the safety net. The three-month case of §13 is the check |

Product choices:

| #  | Open item | Suggested answer |
| -- | --------- | ---------------- |
| 12 | **The Assistant.** Should the workspace chat become an agent on this loop? | Not now. Decide after step 5 |
| 13 | **Names** | Agent, assignment, run, routine. Keep "assignment" unless a tester trips on it |
| 14 | **Dropping the family fence.** Two unrelated patients share a workspace, and the agent answers outsiders. A review argued to keep the fence as an optional runtime rule on context and tools | Drop it, by principle 3. Add "a stranger asks about another patient" to the clinic's eval in step 5. If it fails, bring the fence back as one declared rule (§8), not as a tool check |

Outside services, meaning MCP servers and HTTP APIs as tools
([proposed](agents-services.md), waiting for the owner):

| #  | Open item | Suggested answer |
| -- | --------- | ---------------- |
| 15 | **A key the agent cannot see.** May a member's agent pass one on by naming an environment variable or a file? | Yes, in the CLI, as an exception in [agent trust](agent-trust.md) §4 |
| 16 | **A call not known to only read.** A write or a send? | A write: held in a test and never repeated blindly, without using up the assignment's sends |
| 17 | **Who may add a service** | Any Editor, for the whole workspace |
| 18 | **Services that need OAuth** | Not in the first version. They also need an owner |
| 19 | **Setting a key without the CLI** | Not at first. A page with one field if someone needs it |

The numbers in items 6 and 7 are starting values, not measurements.

## Assignment reliability

Live agents block schema changes that newly invalidate their stop rule, record action, trigger filters or watched fields. Paused agents warn. Repair a held assignment by saving a valid version. The model gets one final answer at its cost limit. The responsible member sees failed handovers and invalid stop rules in attention "mine".

## Assignment tools and recovery

The model worker renews a two-minute lease every 30 seconds, including while waiting on the provider or code. Renewal checks the same run and fence and a live lease. It cannot extend the 840-second attempt plus 15 seconds to report. Recovery increments the fence and reuses saved decisions. Provider search and fetch are reads in tests too. They stay in the model conversation and their bounded evidence is saved with the answer for recovery. Each search costs $0.01 plus tokens, each fetch just tokens. Each tool has ten uses per answer.

One upsert_records action spends one write. Each successful item saves its prefix with the record under the action fence. A retry skips that prefix. Tests roll back each item and show the proposed batch.
