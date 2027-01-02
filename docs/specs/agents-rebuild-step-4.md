# Agents, rebuilt: the build contract for step 4

**Status** · Built, and on for the hosted service since 2026-12-31 (#572, #573).
What ran, and what did not, is in [done means](#13-done-means).
The design is [Agents, rebuilt](agents-rebuild.md).
Steps [1](agents-rebuild-step-1.md), [2](agents-rebuild-step-2.md) and
[3](agents-rebuild-step-3.md) are built, and everything they say still holds
unless this file changes it. Where this file and the design differ, this file
wins for step 4 and the design is corrected.

Step 4 is "building and screens": the agent that builds an agent can try it
before it acts, and a person can see what agents do and step in. Today the
guide says to turn an agent on to try it, so a schedule or an incoming message
can start real work before anyone tried it once. The Assistant cannot build an
agent. A person cannot see one, and its questions reach nobody.

Server paths are relative to `packages/server/src/`.

## 1. Scope

| In step 4                                                  | Not in step 4                                       |
| ---------------------------------------------------------- | --------------------------------------------------- |
| The test run                                               | A test over several messages or days; a test that must pass before turning on |
| Building from the Assistant, MCP or CLI, and a link for a person to turn it on | Editing a definition on screen; approval requests |
| The agent list, one page per agent, the record page        | Notifications, briefing, reports                    |
| Agent questions on Home                                    | Hearing what the voice says on a call, in a test    |
| Versions, conversations and progress reads in every interface | Moving the live agent, renaming tables, deleting old features (step 5) |

Already shipped in every interface, and not repeated here: create, save,
restore, turn on, pause, archive, start, message, answer, resolve, stop, the
capabilities, the reads of agents, one version, assignments, runs, actions and
trigger activity, and the `agents` guide.

## 2. Decisions already made

1. A person never edits a definition. They ask an agent.
2. A test run sends nothing and writes nothing. It spends model money. Nothing
   requires one, and live work never depends on one.
3. A test run is an ordinary run on a **test assignment**, with its effects
   held. There is no second runtime.
4. Acting is as [agent trust](agent-trust.md) has it, with one addition: an
   untrusted connection can prepare a draft (§4). Reading needs the read
   scope, as in step 1. No new approvals.
5. Old automations stay reachable until step 5, because one deployment still
   runs on them. Nothing else is kept compatible.

## 3. Where the code lives

| Code                                                        | Change                                             |
| ----------------------------------------------------------- | -------------------------------------------------- |
| `packages/shared/src/agents.ts`                             | The test input and the new read shapes             |
| `agents/{service,versions,triggers,start}.ts`               | Who may prepare; a start built from a sample; the new reads |
| `agents/{runtime,run,functions,routines,tools,local-tools,extension-tools,context}.ts`, `packages/agent/src/assignment.ts` | Holding effects in a test |
| `job-runtime/{engine,actions}.ts`, `db/agent-work.ts`, `worker/agents.ts` | Claiming and ending a test; leaving tests out |
| `agents/{mail,inbound,call-view,call-log}.ts`, `whatsapp-channel/messages.ts` | Reading conversations            |
| `reads/`, `api/routes/web-read.ts`, `auth/session.ts`       | Questions on Home; `agentsAvailable`               |
| `mcp/{server,guides,agent-tools}.ts`, `agent-sessions/{tools,service,context}.ts`, `agents/guide.ts` | The Assistant and the guide |
| `api/routes/agents.ts`, `mcp/tools/agents.ts`, `auth/cli-routes.ts`, `packages/sdk`, `packages/cli` | The new operations |
| `packages/web/src/routes/agents/` (new)                     | The list and the agent page. `routes/agent/` stays the Assistant |
| `packages/web/src/{main.tsx,ui/shell.tsx,accounts/simple-sidebar.tsx}`, `routes/{review,records}/` | Routes and navigation; Home and record pages |

## 4. Building

### 4.1 Who can do what

Today `Agents.member` wants a trusted connection even to create. A
write-scoped connection of a current Editor or Admin can now also:

- create an agent,
- save a new version of its person's draft that was never turned on, and
- test that draft (§5).

For a save, use the member of the pending version (`pending_version_id`,
which a failed check keeps) if present, otherwise the active one. For a test, use the member of the exact version being
tested. Another member's version needs trust. Use `member_user_id`, which
also reflects a restore (`agents/versions.ts`), not the highest version
number or the original author.

Everything else keeps today's member check, including a save on a live or
paused agent. The never-on condition is checked under the lock the save takes,
so a save racing a turn-on cannot change a live agent. No person behind a key
means no acting as one.

For turning a draft on, `trust_required` carries the absolute link to its
page, and the person presses **Turn on** there. For a change to a live agent,
an untrusted connection gets the link to its connection settings, or the
person asks a trusted agent.

Turn-on is refused with `version_checking` while a newer version of a draft is
still being checked. Today an older passed version would be turned on, and the
pending one would go live when its check ends.

### 4.2 Changing a live agent with care

A save on a live agent goes live once its code passes, so a trusted builder
tests first, on a copy:

1. Create a draft copy with the changed definition.
2. Test the copy.
3. Save the same definition to the live agent, and archive the copy.

Creating and saving return warnings on the agent when code and direct sends
coexist, or when a call can be followed by a message on another channel. They
describe the definition submitted, even while it is pending.
A started test returns review instructions with the assignment ID, including on
replay. Check held actions and refusals against the requested result and test
alternative routes. A successful ending alone does not establish correctness.

Saving checks the triggers against the schema. A draft can use the same
triggers because it registers none until turn-on
(`agents/versions.ts`). The copy binds accounts as any agent does, so a member who
cannot use an account of the live agent is told which. A test on a record with
live work reports `address_owned` for a send to a person that work owns.
Pausing is not the way: a paused agent misses calls.

## 5. The test run

### 5.1 Input

`test` takes the agent, `versionId`, `idempotencyKey` and exactly one sample.

`versionId` is the version that would run: the one a save returned, once it
passed its check. Refuse a version still checking with `version_checking`,
a failed one with `version_check_failed`, and any other with `version_changed`, each
naming the current one if there is one. The test keeps the requested
version even if another save wins before claim. Bind its accounts at claim
(`job-runtime/engine.ts`, `activeTarget`). Drafts, paused agents
and agents that are on can be tested, archived ones cannot.

| Sample | Fields | Meaning |
| ------ | ------ | ------- |
| `goal` | `goal`, `instructions?`, `about?` | As starting by hand |
| `trigger`, record change | `trigger`, `about` | The record as it is after the supposed change. Object, entered value and filter are checked against it |
| `trigger`, schedule | `trigger`, `about?` | One tick now. A sweep needs one matching `about`, a plain tick none |
| `incoming`, email | `channel`, then `eventId`, or `from`, `subject`, `text` | A new message in the agent's mailbox. A pretend one gets a reference that `email_reply`, `event.email.eventId` and `get_event_content` accept |
| `incoming`, WhatsApp | `channel`, `from`, `text` | A message now on the agent's number, with the free text window open |
| `incoming`, phone | `channel`, `from`, `turns` | A call that was answered and has ended, as step 3 hands it to the run. No speech model, dial or audio |

- A trigger or channel sample takes the trigger's goal and instructions.
  An `incoming` sample may name one of its channel's triggers in a `trigger`
  field, and must when there are several. Without a trigger for the channel it needs `goal`. Refuse an
  unconfigured channel or a trigger that belongs to another channel.
- A supplied record ID that does not exist is an error. A record outside the trigger returns
  `not_matched` with the reason and no assignment. An email `eventId` must
  be a readable inbound message of the configured Resend Inbox.
- The sender is matched to a record as for a real message, or to none.
- A trigger that names a routine calls it once, with the event it would get.
- Use the trigger in the saved definition by name. A draft has no
  `job_triggers` rows. The sample assumes delivery to this agent. It does
  not test cron timing, old values, repeats, reentry, ownership routing
  or which agent would win.

### 5.2 What happens

A matching sample creates a test assignment, claimed by the ordinary workers
as soon as a member's message would be, and counted against the workspace's
run limit. It gets one run for the requesting member. As on a live start,
a matching stop rule ends it with `stop_rule` before the model runs.
The context, model, `context` function, tools, functions,
`ctx.model`, step names, limits and time limits are the real ones. A pending
step works as today.

A test differs in how it is claimed and ended: it runs while the agent is a
draft or paused, it makes no member question, it is never retried, and a
lost worker ends it as failed.
Neither success nor failure changes the agent's failure streak. Test watches
and timers count when validating a wait, but never receive live events.
For a standing schedule, use the next tick from the definition for that
check even on a draft (`agents/wakes.ts` normally reads enabled triggers).

### 5.3 Held effects

Each call, and each named step inside a function, is validated and then
recorded in the ordinary action log. Hold effects as **proposals** before
any live reservation, claim or dispatch, including the reply thread claims
in `agents/runtime.ts` and `agents/functions.ts`. Run custom functions for
real and hold their steps individually.

| Operation                                       | In a test |
| ----------------------------------------------- | --------- |
| Reads, WhatsApp info, extension tools that read | Real. A lost account fails as usual |
| History                                         | The sample and this test only |
| Record writes, `remember`, `log_event`, `link_event` | Held. Returns the normal result, with the existing ID or a made-up one |
| Email, WhatsApp, templates                      | Refused when a real one would be (stop rule, gap, window, template, owner, limit). Else held, and it counts as sent inside the test, so a wait for a reply is accepted |
| Extension tools that write or send              | Held. The extension is not called |
| `assignment_start`, `assignment_message`, `action_resolve` | Held. A start returns a made-up reference. Only actions of the test can be resolved |
| Notes, call brief, wake-ups, watches, cancels   | Saved on the test assignment. None fires |
| `wait`, `ask`, `finish`, `phone_call`, a routine's wait | Validated, recorded, and the test ends. Nobody is contacted |

- A held send or extension write returns the `{ settled: true }` shape that code
  already handles (`packages/shared/src/agent-code.ts`), with no provider
  output. No booking, availability or delivery is made up.
- The model is told this is a test: held calls changed nothing, go on as if
  they worked, and later reads show the real data. A read of a made-up ID is
  the ordinary "not found".
- For `wait` for a reply, count the sampled inbound thread or chat and
  held email or WhatsApp sends without creating a thread or provider ID
  (`agents/runtime.ts`, `refuseEnding`).
- A test claims no address, sends no typing indicator and waits no chat pause.
  An address owned by any live assignment refuses the send, as it would live.
- A failure, or a refusal that code catches, keeps the proposals before it.

### 5.4 The result

`test` returns `not_matched` or the assignment ID at once. Poll the existing
assignment read until it ends. Reuse start receipts under a separate test
key per agent and member, including for `not_matched`. A retry returns
the original result even after a version change.
Reusing the key with another version or sample conflicts. A real start can
use that same key independently.

- `get_assignment` has `test: { ending, failure }`. `ending` is its kind with,
  for a question, the text, recipient and options; for a wait, what it waits for;
  for a finish, the outcome; for a call, the number, brief and opening.
- `list_assignment_actions` lists every call with its input, the resolved
  target and proposed values, and `held: true` on those that would have acted.

A test assignment ends `done`, or `stopped` with the failure code. Its rows are
kept and read like any other's. Its link opens the assignment on the agent
page, labelled as a test. It is left out of assignment lists and counts, Home,
record pages, conversations and contacts, the peers in another run's context,
member and peer messages, address routing, record keys, the agent's cap on
live assignments, the send gap, unknown results, and a trigger's memory of what
it already started.

## 6. What a person can read

Filtering, counting and paging happen in Postgres.

### 6.1 Where things stand

- **Agent summary**: live assignments split into work and routines, questions
  for the caller, unknown results, failing assignments, blocked triggers and
  the state of a pending check. Detail adds `url`. Agent and assignment
  actions reflect both state and caller permissions. A viewer can read but
  gets no controls to act.
- **Assignment summary**: `kind` (work or routine, from its first start, so a
  routine that gets a reply stays a routine), version number, the last ending
  and what it waits for, the next wake, the live call, and separate flags for
  an open question, an unknown result and a current failure. Runs carry their
  version number and routine.
- **Assignment detail**: adds `url`, recent member messages, closed questions
  with their answers, and the actions this caller may take on each question and
  unknown result. Give the operation, target and allowed outcomes in
  structured fields instead of the current JSON excerpt in `agents/service.ts`.
- **Assignment lists** take `kind=work|routine`, `state=live|ended` and
  `attention=mine|unknown|failed`.
- **Versions**, newest first: number, name, description, when and by whom,
  active, pending and check state. One version's read gains the descriptions of
  custom tools. The manifest has only names for routines
  (`packages/shared/src/agent-code.ts`).

### 6.2 Conversations

One paged list per agent, filtered by assignment or channel: one item per
assignment and mail thread, WhatsApp chat or call, newest first. An item has
the channel, who it is with, a short excerpt, the time, the delivery or call
state, the assignment and the record. Reading one item pages through its
messages or turns.

The existing contact read (`reads/automation-contacts.ts`) is not enough:

- **Email** is grouped by mailbox and thread, as in `agents/context.ts`. A send
  shows before the mailbox imports it, and once after.
- **WhatsApp** reads the number's messages, not the timeline event, which comes
  ten quiet minutes later. Incoming ones belong to the assignment they were
  delivered to and outgoing ones to the assignment that sent them, since one
  chat can pass between owners.
- **Calls** use `agents/call-view.ts`, with the full turns of the finished call.
  The event that reaches the run may be cut short.

Where a timeline event exists, the screen links to it, and playback of a
recording is the event page's own. Messages no agent received stay on the
timeline.

## 7. Screens

Simple and plain ([FRONTEND](../../FRONTEND.md),
[web localization](web-localization.md)): titles once, one-line empty states,
short errors, help behind info buttons, no sparkles. Standard shows no IDs,
codes or tool names. [Agent view](agent-view.md) adds what it adds elsewhere:
IDs, tools, code and results. Everything works right to left.

### 7.1 Navigation

The session says `agentsAvailable`, apart from `jobsAvailable` and the
Assistant's `agentAvailable`. With it, **Agents** (`/agents`) takes the place
of Automations in both sidebars and command search, and the list has one link
to **Automations** beside its title. Automations keeps its routes, and its
general "New" entry opens a new agent. Without the flag nothing changes.

### 7.2 The list, `/agents`

One row per agent that is not archived: name, one line of description, state
(Draft, On, Paused), how many assignments are working, how many need someone,
and a note when something is blocked or failing. **New agent** opens a chat in
the Assistant, as other "New" buttons do. Without the Assistant it says to ask
your own agent. Empty: "No agents yet".

### 7.3 The agent page, `/agents/:id`

One page. The tab, the filters and the open assignment are in the address, so
links, refresh and Back work.

**Header**: name and state; **Turn on**, **Pause** or **Resume**; **Change with
chat**, the side panel Automations uses (`routes/agent/edit-chat.tsx`), with a
new chat that is told which agent (`POST /v1/agent/agent-chats/:id`, for the
web app only, as the one of Automations is); a menu with **Archive**. A line says why it
is paused or blocked. A box, **Give it a task**, messages the agent.

**Assignments**: those that need someone first, then working, then ended behind
a switch; routines apart. A row has the record or the goal, the last line, what
is next and the state. An open assignment shows:

1. what it needs, only when it does: a question's options or text box for its
   recipient, and "Waiting for <name>" for others; an unknown send, call or write with
   **Done** and **Not done** on the uncertain step. **Drop** is
   for an unsent action or stalled function where offered. It does not
   undo completed steps;
2. **Send a message** and **Stop**, while it is live;
3. its conversations;
4. what happened: runs, what members told it and what they answered;
5. its saved conversation summary and its notes, each closed until opened.

**Conversations**: the list of §6.2. A row opens the thread, chat or call and
links to its assignment. There is no composer to the customer.

**Setup**: what the definition says, with no generated text. Since 2027-01-02
it shows one section at a time, the description is under the agent's name, and
a map above the assignments sums up how it works (FRONTEND.md 5.17).

- the description;
- **Starts when**: each trigger as a sentence, filters worded as the Jobs
  screens word them (`routes/jobs/plain.ts`);
- **Reaches people by**: the mailbox and numbers;
- **Can**: tools by label and custom tools by description;
- the stop rule and the limits;
- **Instructions**, closed until opened;
- a version being checked, or failed, apart from the one that runs;
- **Earlier versions**: date, who, **Restore**.

Reuse the layout, segments, conversation rows, transcript and question controls
of `routes/{automations,voice-agents,jobs}/`. The Jobs review flow, the voice
editor and the old setup are not carried over.

### 7.4 Home and record pages

- **Home**: open agent questions for the member (the read of §6, not the Review
  read, which stays with Jobs) join "Questions from
  automations", with its badge, the agent's name and a link to the assignment,
  also when Jobs is off. Use the assignment answer operation for these
  questions and refresh the count and list together. There is no undo
  for an answer.
- Unknown results stay on the agent page. The agent can settle them too.
- **Record page**: an **Agents** section lists the assignments `about` the
  record, live ones first. Hidden when there are none.

## 8. The Assistant and the guide

A member's chat in the web app or `agent chat` gets every agent tool and the
`agents` guide, under the same trust as its other writes. WhatsApp, task,
assignment and customer sessions do not. Chats started before keep their tools.
The chat's instructions and starters say that new work that runs by itself is
an agent, including schedules and calls. The tools that change existing
automations stay. Keep the link in `trust_required` through
`mcp/agent-tools.ts`, which currently drops the details of this error.

The guide gains:

- how to test: once per trigger or routine, then read the proposals and the
  ending; a runnable example with its cost, a held call beside a refused one,
  and what a test does not show;
- "There is no dry run" goes, and so does the email-only introduction;
- a description is required: when it starts, for whom, what it sends or
  changes, when it stops and whom it asks;
- poll the version that was saved, and count a sweep's matches before turning
  it on;
- the copy of §4.2, and giving the person the `url`;
- the exact install name `resend-inbox` (#566 item 4).

The default instructions also say to answer everything new in one message
(#566 item 7).

## 9. Operations

Each in REST, SDK, MCP and CLI, with the CLI route on the allowlist:

| REST under `/v1`                          | MCP                        | SDK                  | CLI                        |
| ----------------------------------------- | -------------------------- | -------------------- | -------------------------- |
| `POST /agents/:id/test`                   | `test_agent`               | `testAgent`          | `agent test <agent>`       |
| `GET /agents/:id/versions`                | `list_agent_versions`      | `agentVersions`      | `agent versions <agent>`   |
| `GET /agents/:id/conversations`           | `list_agent_conversations` | `agentConversations` | `agent conversations <agent>` |
| `GET /agents/:id/conversations/:key`      | `get_agent_conversation`   | `agentConversation`  | `agent conversation <agent> <key>` |
| `GET /assignments?agent=&about=&attention=` | `list_assignments`       | `assignments`        | `assignments [agent]`      |

`GET /assignments` replaces today's `GET /agents/:id/assignments`, and takes
`kind` and `state` too. Starting one stays on the agent's route.
`list_assignments` needs `agent`, `about` or `attention=mine`, and several
narrow each other. Nothing falls back to everything. Names come beside IDs.

## 10. Data model

Two migrations. `0341`: a `test` mark on `jobs` that also keeps how the test
ended, and a `held` mark on `job_actions`. `0342`: the function that says which
workspaces have work due, so a test runs also while its agent is paused.

## 11. Running it

One pull request, so no link or guide text ships before its screen.
`RETAINER_AGENTS` is on in production, so it goes live at the next deploy. No
new function, queue, environment variable or permission was needed: on hosted a
test is picked up at once and a slow sandbox step finishes
([the hosted check](#the-hosted-check)), so the private repo needs nothing.

Follow-ups: #566 items 1 (done in step 3), 4, 5, 7 and 8 are covered. Items 2,
3 and 6 and #568 change neither building nor screens. #504's schema checks
stay on the issue; the screens show the blocked and paused reasons there are.
Reports stay out until someone asks: a scout sends an email or adds a task.

## 12. Tests

Real Postgres, one database per file, a real sandbox, a scripted model, fake
mailbox and providers. No test sends real email.

| Exercise | Prove |
| -------- | ----- |
| A test that writes, remembers, emails, sends WhatsApp and a template, books with an extension tool, messages a peer and starts an assignment, from the model, a function and a routine | No business write, outbound delivery, question, owner or child assignment. Each proposed effect is listed as held, including nested steps |
| A normal assignment to the same person right after, using the same key | One delivery. No gap, owner, unknown hold or send count left by the test |
| Each sample kind, two triggers on one channel, a sweep, a routine that waits | The selected event and context, one run, nothing scheduled. A non-match creates no assignment |
| Each refusal, `ask`, `wait`, `finish`, `phone_call` | Refused as live, or the test ends with what it would do |
| A draft, a paused agent, a lost worker, concurrent requests with the same key | One test, one attempt. Success and failure both leave an existing failure streak unchanged |
| A pending or failed v2 over v1, then a v1 test queued before v2 passes | Testing v2 before it passes never runs v1. The queued test and its retry still name v1 |
| Exclusions | A finished test changes no count, list, peer context, sweep reentry or capacity |
| Untrusted and trusted, Editor and Viewer, a save racing a turn-on | Without trust only one's own drafts are prepared, and the link works |
| Different members on the active and checking versions of a draft | The checking version's member cannot test the other member's active version without trust |
| An email before import and after, two owners of one chat, a long call | Once each, to the right assignment, in full |
| Home | A question shows to its recipient with Jobs off, and leaves when answered elsewhere |
| REST, MCP, SDK, CLI, the Assistant, the flag off | The same results and errors. Guide examples run. No agent tools in WhatsApp chats |
| Browser, narrow and wide, English and Hebrew | Turn on, answer, settle, message, stop, restore, open from a record. No IDs in Standard |

## 13. Done means

- The tests of §12 pass, with lint, typecheck, build, `pnpm test`,
  `pnpm test:web`, the Docker and Jobs Compose suites, and the i18n checks.
- An outside agent, given a plain request and only MCP or only the CLI, builds
  the coordinator of [the design §12](agents-rebuild.md#12-the-clinics-agent-mapped)
  on a test workspace, with a routine, a checked send tool and a trigger. It
  tests with nothing sent, fixes a refusal, turns it on, and later changes it
  through a copy.
- The Assistant builds a small one, and an untrusted connection hands its draft
  to a person who turns it on from the link.
- On hosted: one test with a real model on made-up data, and its page read by
  the member. The pull request says what ran and what did not.

The design's acceptance, the clinic's agent with its evals and continuity
cases, is step 5.

### Agents built from outside

Run on 2026-12-31 with `test/db/agents-builder-live.test.ts`: Claude Sonnet 5.6
as the outside agent, with Retainer's MCP tools and requests in plain words.
The workers, the sandbox and the agents' model were real. The mailbox was a
fake that only records, so no email was sent.

- **The coordinator.** Built in 16 turns: a send tool that looks the patient up
  and refuses, a confirmation routine, and triggers on the stage and the visit
  time. It tested the first message, the confirmation and a patient who must
  not be contacted, with nothing sent, told its person what each would have done
  and what it had not tested, and turned the agent on.
- **A change.** It made a copy, tested it, saved the same definition to the live
  agent and archived the copy.
- **A refusal.** Given a colleague's draft whose code read the address from a
  field no person has, it found that in the test, fixed the line, tested again
  and turned it on.
- **An untrusted connection.** It built and tested a draft, and gave its person
  the link. The person turned it on.

What the runs changed:

- The test of a routine that sent something said it waited for "undefined". It
  now says it waits for a reply, with what the routine returned.
- The guide did not say that `sendGapHours` lets the first run of work a person
  started send freely, so a test of it looked wrong. It does now.

### The hosted check

Run on 2026-12-31 on a demo workspace with made-up people, with real models.
None of the agents had a channel, so nothing could reach anyone.

- **The Assistant built one** from one message: an agent that reads a person and
  creates a task about them. It saved it as a draft.
- **Its test** was picked up within a second and finished in 8 seconds for $0.02.
  The task was held, and the person's record was unchanged.
- **Slow code.** A tool that computed for 27 seconds finished and its write was
  held. One that computed for 4.5 minutes also finished, in the same run.
- **The pages** of both tests, and Setup, read right for the member, in Hebrew.

It found two faults, fixed in #573. An agent without `get_context` was not told
which record its work is about. A linked record showed by its ID on the
assignment's page. With the fix deployed, the same start knew the person and the
page named them.

### What did not run

- An outside agent building with only the CLI. The one above used only MCP.
- A test, or any run, with real email. Holding an email was tried on a fake
  mailbox.
- A hosted test of an agent with a WhatsApp number or a phone. Those holds are
  covered by the tests of §12.

## 14. Left to the implementer

Column and index names, internal boundaries, the made-up IDs, the words the
model is told about a test, trigger sentences, row layout and polling.

Ask before changing anything in §2, §4.1 or §5.3.

## 15. Choices, and what was rejected

| Chosen | Rejected, and why |
| ------ | ----------------- |
| A test assignment on the existing tables | Separate test storage sharing the model loop: saved answers, step replay, pending, spend, limits and refusals would all be written again, and the test would prove other code |
| Held calls succeed and the run goes on | Stopping at the first effect, as a Jobs preview does: it shows one step |
| Real data, unchanged, on later reads | A copy of the workspace with held writes: much machinery, and still not the real server |
| Test a saved version; change a live agent through a draft copy | Testing an unsaved definition, or saving from a link: a second check path and an approval |
| Setup from the definition and description | A generated or second summary: it can disagree with the instructions |
| Instructions on Setup, closed | Leaving them out: a person could not tell how the agent behaves, or ask for a precise change |
| New `/agents` screens reusing components | Adding agents to the Automations page, which step 5 deletes |
| One run | A test that waits for more pretend messages: a simulator nobody asked for |

## Assignment tools and recovery

The model worker renews a two-minute lease every 30 seconds, including while waiting on the provider or code. Renewal checks the same run and fence and a live lease. It cannot extend the 840-second attempt plus 15 seconds to report. Recovery increments the fence and reuses saved decisions. Provider search and fetch are reads in tests too. They stay in the model conversation and their bounded evidence is saved with the answer for recovery. Each search costs $0.01 plus tokens, each fetch just tokens. Each tool has ten uses per answer.

One upsert_records action spends one write. Each successful item saves its prefix with the record under the action fence. A retry skips that prefix. Tests roll back each item and show the proposed batch.
