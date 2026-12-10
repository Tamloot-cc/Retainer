# Jobs: spec

Status: **proposed** 2026-12-08, **built in part** by 2026-12-09. The engine,
the agent call, the REST and SDK surface, the web screens, the CLI and MCP
controls, Calendar and extension tools, and drafting in chat have merged
(#346 to #353, §16). Legacy routines still run standing work (§16). This
spec stays design-level. It fixes the parts and how work moves between them.
The columns, routes and sandbox SDK are in
[jobs-contract.md](jobs-contract.md). The lifecycle is model-checked in
[`docs/tla/jobs`](../tla/jobs/README.md). Authoring across Chat, MCP and CLI
is proposed in [jobs-authoring.md](jobs-authoring.md), and the legacy cutover
is in [jobs-legacy-cutover.md](jobs-legacy-cutover.md).

Revised the same day after a critical review of the first draft. It found
five gaps. Their fixes are in §4.1 (a one-off job), §5 (three routing rules
in place of one key), §6 (`finish` and a late reply) and §10 (action
outcomes, the pinned version, and access checked at each run).

Revised again after the product owner's answers: a plan is always code, and
the code calls the agent (§9.1). The first drafts had two kinds of plan,
code or an agent, which was not what the owner meant.

On 2026-12-09 the owner accepted the proposed answers to eight open
questions. They are listed in §2 and written into their sections.

Revised a third time on 2026-12-09 to match the code on `main`. Where the
build departs from the design, the section says so, and §17 lists every
difference and what is not built yet. The code is in
`packages/server/src/job-runtime` (engine, delivery, authority, actions),
`packages/server/src/jobs` (service, sources, brokers, agent bridge),
`packages/runner/src/job*.ts` (sandbox), `packages/shared/src/job*.ts` and
`packages/web/src/routes/jobs`.

It comes from the design discussion on
[#342](https://github.com/Tamloot-cc/Retainer/issues/342). A visual version is
at <https://claude.ai/artifact/H76iXaqXYUCDb2BFvP6Myj>, tracked in
`artifacts/jobs/retainer-jobs.html`.

It replaces these as one feature, step by step:

- [routines.md](routines.md): a routine becomes a plan with a trigger.
- [routine-enrollments.md](routine-enrollments.md): an enrollment becomes a
  job.
- [agent.md](agent.md) §9: an agent task becomes the agent call that a
  plan's code makes. The chat stays as it is.
- The agent-first routines proposal in #342.

[customer-agents.md](customer-agents.md) is not changed by this version (§15).

Existing routine and enrollment records stay available. Jobs are introduced
alongside them, with legacy execution retained for standing and in-progress
work during the [cutover](jobs-legacy-cutover.md).

What does not change: Retainer's core calls no model, every write carries an
actor taken from the credential, code runs in the closed sandbox, and the
agent runs in the agent runtime.

## 1. The idea on one page

A person describes a goal in plain words. Retainer builds a **plan** from it.
Each piece of work under that plan is a **job**. A job lives for minutes or
months, and it works in short **runs**. A **trigger** is a standing rule that
starts jobs or wakes them.

```mermaid
flowchart LR
  P["Person"] -->|"describes a goal"| B["Builder agent"]
  B -->|"proposes"| PL["Plan"]
  T["Trigger"] -->|"delivery"| J["Job"]
  S["A person presses Start"] -->|"delivery"| J
  PL -->|"each job is one use of the plan"| J
  J -->|"starts"| R["Run: the plan's code"]
  R -->|"wait, ask or finish"| J
```

- **The person** writes the goal and approves the plan.
- **The builder** turns the goal into a plan. The plan's process is always
  code. The code may be fixed steps only, an agent call between fixed steps,
  or nothing but an agent call (§9.1).
- **Retainer** stores plans, routes deliveries, starts runs, checks every
  call a run makes and enforces the limits. All of that is fixed logic.
- **A run** does the work. It starts fresh each time, reads the job's notes
  and the live data, acts, and says what comes next.

A long job is many short runs. Nothing stays running between them.

## 2. Decided and proposed

Decided with the product owner on 2026-12-08:

- **One feature.** Routines, enrollments and agent tasks become one way to
  hand work to Retainer.
- **The input is a goal in free text.** Retainer builds the process from it,
  as code.
- **Four parts:** plan, trigger, job and run.
- **The job holds the state, and each run starts fresh.** No run is replayed
  or resumed from where an earlier one stopped (§13).
- **Our own engine on Postgres.** Nothing off the shelf (§11).
- **A plan is always code, and the code calls the agent.** The code may be
  fixed steps only, an agent call between fixed steps, or nothing but an
  agent call. The agent is a call, not a second kind of plan (§9.1).
- **Authority belongs to the job.** A job acts for the workspace or for a
  member (§10).
- **A run can schedule the job's next look itself** (§7).
- **A member's one-off job may send without an admin's approval** (§4.1).
- **A merged record keeps its job, and a deleted record stops it** (§8).
- **Built beside routines.** Keep legacy execution until its remaining work
  settles and its callers have verified replacements (§16).
- **Deferred:** customer agents, and privacy and hidden instructions. They
  must not shape this version.

Decided on 2026-12-09:

- **The run waits while the agent works,** for up to the run window: about
  ten minutes was the aim, and the limit built is 120 seconds by default and
  600 at most. No run is parked and replayed (§9.1).
- **A shared plan names a member.** A job that a trigger started asks that
  member its questions and sends from that member's account (§10).
- **A person can tell a live job something new.** It is a delivery (§5.2).
- **A new thread about a record wakes every job that listens to it.** Each
  run judges whether the message is its business (§5.2).
- **The last run at a time limit may send,** inside the send limits (§8).
- **After a merge, one record keeps one live job per plan.** The job that
  came with the merged-away record stops (§8).
- **Every run starts in the sandbox,** also when the code is nothing but an
  agent call (§9).
- **A chat is not a job.** The chat is where plans are built and jobs are
  started, on the same agent engine.

Proposed in the design and built, with the differences in §17: the two ways
to delegate (§4.1), the routing rules (§5), the inbox rules (§6), the timer
rules (§7), the states (§8), the three endings and the "nothing changed"
mark (§9), the action log and the pinned plan version (§10) and the tables
(§11). The delivery order (§16) turned out differently.

## 3. Vocabulary

| Term         | Meaning                                                                            |
| ------------ | ---------------------------------------------------------------------------------- |
| Plan         | What the builder made from a goal: code, permissions, limits, ending               |
| Trigger      | A standing rule on a plan. It starts jobs or wakes them                            |
| Job          | One piece of work under a plan. It holds everything that lasts                     |
| Run          | One visit to a job. It handles the deliveries waiting and keeps nothing            |
| Delivery     | One thing arriving for a job: a start, reply, event, timer, answer, note or expiry |
| Delivery ID  | What makes a delivery the same one if it arrives twice. Each is accepted once      |
| Inbox        | The deliveries waiting on a job                                                    |
| Timer        | The job's next look: a time and a reason, set by a run                             |
| Notes        | What a run saves for the next one                                                  |
| Log          | One line per run: what woke it, what it did, how it ended                          |
| Action log   | Each send or booking a run tried, written before it happens, with how it ended     |
| Ending       | How a run ends: `wait`, `ask` or `finish`                                          |
| Focus record | The record a job is about, if it has one                                           |
| Authority    | Who the job acts for, and what it may use                                          |

## 4. The four parts

| Part    | Holds                                                           | Lives                     |
| ------- | --------------------------------------------------------------- | ------------------------- |
| Plan    | Name, goal, code, permissions, limits, ending                   | Until archived. Versioned |
| Trigger | When, filter, starts or wakes, one job per                      | Until switched off        |
| Job     | Plan version, focus record, notes, log, inbox, timer, authority | Minutes to months         |
| Run     | What woke it, its token, its trace                              | Seconds to minutes        |

- **A plan can have no trigger.** An admin approves "consultation follow-up"
  once, and members start it for one person at a time.
- **A plan can have several triggers.** One starts jobs and another wakes
  them (§5). A trigger is one of three kinds: a record change (a record is
  created or updated, optionally when a field enters a value), a new event of
  a type, or a schedule (a five-field cron in the workspace time zone).
  Changing a trigger replaces it.
- **A shared plan has versions.** A new version is checked in the sandbox,
  then an admin approves it. Approval pins the exact code, tools and
  permissions the admin saw, and the named member consents separately when
  the plan acts on their account (§10). A tool is pinned by name, extension
  and effect, not by release: jobs use the release the workspace has
  installed now, so an extension upgrade reaches approved jobs without new
  approval. The admin who upgrades owns that change (decided 2026-12-10).
- **An admin can pause a shared plan.** Its jobs stop claiming runs, and
  starts that were captured stay held. Resume continues them, or the admin
  discards what was held. An admin can also run a schedule once now.
- **A version can add a button to a record type.** A member starts the job
  from a record, or from up to 50 records in one confirmed batch.
- **The run holds nothing that lasts.** If it did, nothing would carry from
  a job's first email to the reply.

### 4.1 Two ways to delegate

"Follow up with Dana" and "follow up with every new lead" are different
commitments. The first authorizes work for Dana. The second authorizes
Retainer to start work for people nobody has seen yet.

| The person's action | What it creates                                      | Who approves                      | Whose authority         |
| ------------------- | ---------------------------------------------------- | --------------------------------- | ----------------------- |
| Start this job      | One job with a plan of its own, not listed for reuse | The person, on a card in the chat | That member's           |
| Save it for reuse   | A shared plan that members can start                 | An admin                          | What the admin approved |
| Add a trigger       | The shared plan starts jobs by itself                | An admin                          | What the admin approved |

- **A one-off job still has a plan.** The builder makes it the same way. It
  belongs to that job only. The Start card binds the approving credential,
  immutable plan version, focus, sending account and limits to one durable
  request. Retrying that card returns the original result even after the job
  ends. Separately approved private plans have distinct identities.
- **Saving is not built.** A one-off cannot yet be promoted to a shared plan.
  A shared plan is proposed in the chat as its own draft and approved by an
  admin.
- **The goal says what counts as finished.** For "book and confirm", booking
  is progress and confirmation ends the job. The builder writes that ending
  into the plan, and the person sees it before starting.
- **Each version has a name and a description.** The builder writes both. The
  name is a short title of at most 60 characters, such as "Pre-treatment
  reminders". The description says in a sentence or two what the job does,
  for whom, and when it stops. Lists, pages, Review and the chat card show the
  name as the title with the description under it. The goal stays on the
  card, the plan page and the job page as the instructions. Versions saved
  before names existed took theirs from the goal, cut to 60 characters.
- **The card says plainly what the job may do.** An Access list shows each
  permission, such as "Read Patients", and the mailbox a send goes from. The
  chat card reads the trigger and limits in words: "Sun–Thu at 09:00", "Up to
  300 emails, 40 runs, 120 days".

### 4.2 Two examples, end to end

|                            | Email me each time a task moves to Done                                                                | Follow up with Dana until she confirms                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| What the person authorizes | A shared plan with a trigger: summarize and email me, for every task from now on. An admin approves it | One job for Dana, with my access and my mailbox, up to 30 emails and 60 days     |
| What makes a distinct job  | Each move to Done. A task reopened and done again gets a second job                                    | Dana. A second Start for Dana is refused and shows the first job                 |
| What wakes it              | Nothing. It is done in one run                                                                         | A reply in the thread it wrote, its own timer, my answer to its question         |
| What counts as finished    | The summary was sent                                                                                   | Dana confirmed she will attend. A decline also finishes it, with another outcome |
| Runs                       | One                                                                                                    | Many                                                                             |
| The code is                | Fixed steps, with one model call for the summary                                                       | Nothing but an agent call                                                        |

The same shape covers other requests:

| The person says                        | Started by      | One job per  | Runs          | The code is   |
| -------------------------------------- | --------------- | ------------ | ------------- | ------------- |
| Email me a summary when a task is Done | Record change   | Move to Done | 1             | Fixed steps   |
| Follow up with Dana until she books    | A person        | Dana         | Many          | An agent call |
| Follow up with every new lead          | Record created  | Lead         | Many          | An agent call |
| Send me the pipeline every Monday      | Schedule        | Monday       | 1             | Fixed steps   |
| Answer customers on WhatsApp           | Inbound message | Conversation | 1 per message | Later         |
| Answer the phone                       | Inbound call    | Call         | 1, live       | Later         |

## 5. Deliveries and routing

There are five kinds of delivery from the design, and the engine adds three
more for a person's note, an authorized resend and the time limit:

| Kind   | Comes from                                                                         | Goes to                    |
| ------ | ---------------------------------------------------------------------------------- | -------------------------- |
| Start  | A person pressing Start, or a trigger that starts jobs                             | A new job                  |
| Reply  | Someone answering a message a job sent                                             | That job                   |
| Event  | A trigger that wakes jobs, when something new is logged about a job's focus record | Each live job that listens |
| Timer  | The job's own timer coming due (§7)                                                | The job                    |
| Answer | A person answering the job's question                                              | The job                    |
| Note   | A person telling a live job something new (§5.2)                                   | The job                    |
| Resend | An authorized replacement of a send whose outcome is Unknown (§10)                 | The job                    |
| Expiry | The job reaching its time limit, once, to start its last run (§8)                  | The job                    |

Routing answers three questions, in order. The first draft answered all
three with one key, and three cases broke it (§12).

```mermaid
flowchart TD
  E["Something happens"] --> Q1{"1. Has this exact one arrived before?"}
  Q1 -->|"yes"| X1["Dropped"]
  Q1 -->|"no"| Q2{"2. Does it belong to a live job?"}
  Q2 -->|"yes"| I["Joins that job's inbox"]
  Q2 -->|"no"| Q3{"3. Does a trigger that starts jobs match?"}
  Q3 -->|"yes"| N["Starts a new job"]
  Q3 -->|"no"| X2["Nothing"]
```

### 5.1 Has this one arrived before?

Every delivery has an ID from its source: the change's ID, the provider's
message ID, the schedule's tick, or the Start request's key. Retainer
namespaces IDs by workspace, plan and source (including the account or schedule).
It commits the receipt, job creation or selection, and all recipient inbox rows
in one transaction. Concurrent starts enforce uniqueness in Postgres for record-mode
jobs only. Occurrence-mode jobs can overlap on a record. Retainer accepts each
qualified ID once for a plan. A second arrival changes nothing, whether
or not the job it started is still live.

For a transition trigger such as “moves to Done”, capture each qualifying
transition in the record write transaction using its previous and resulting
values. Persist its occurrence ID and the matching approved plan version
there. Dispatch may drain those occurrences later. Two transitions that
happen before dispatch must produce two jobs even if the record has since
changed again. The routines matcher coalesces by record and cannot supply
this guarantee.

### 5.2 Does it belong to a live job?

- **A reply goes to the job that wrote.** The action log records the thread
  each job wrote in. A message in that thread reaches that job and no other.
  Scope thread ownership to the workspace, provider and connected account.
  A second live job must start a separate thread if the first owns the thread.
  A reply in a thread owned by an ended job stays on the timeline without being
  reassigned by record matching. It does not matter who replied. When a parent answers about their child's
  appointment, the child is the focus record and the parent is the sender,
  and the job still gets the reply.
- **An event goes to the jobs that listen.** A trigger that wakes jobs names
  a kind of event, such as a new conversation about the focus record. Every
  live job of that plan on that record gets it. With no live job it is
  ignored. Such a trigger never starts a job. If it could, every email from
  anyone would start a follow-up.
- **A new thread wakes every job that listens.** If two plans follow Dana
  and she starts a new thread, both jobs wake. Each run judges whether the
  message is its business, and marks "nothing changed" if not (§9).
  Accepted for the first version.
- **A person can tell a live job something new,** such as "also mention the
  discount". It is a delivery from a person, like an answer with no
  question, and the job gets a run.
- **A job's own change does not come back to it.** An email it sent that the
  mailbox sync imports later can wake it once. The run finds nothing new
  and says so (§9).

### 5.3 Does it start a job?

A trigger that starts jobs says what makes a distinct job:

| One job per | Meaning                                                                                           | Example                                  |
| ----------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Occurrence  | Every accepted delivery starts its own job                                                        | Each move of a task to Done. Each Monday |
| Record      | At most one live job for a plan and a record. A later delivery for that record joins the live job | A lead's follow-up                       |

- **A person's Start is refused when the record has a live job** of that
  plan, with `409 job_already_live`. The person is shown that job and who
  started it. Joining silently would put their request under another
  member's mailbox. A trigger that starts record-mode jobs joins the live job
  instead, under that job's own authority.
- **A schedule does not catch up.** If the worker was down over two Mondays,
  one job starts, for the latest. A schedule also fires a little late, by a
  fixed offset of up to a minute that comes from the trigger and the tick, so
  that every workspace's 09:00 does not land in the same second.

| What happens                                | Its ID          | Result                                |
| ------------------------------------------- | --------------- | ------------------------------------- |
| A task moves to Done                        | The change      | A new job, every time                 |
| The same change is delivered again          | The same change | Dropped                               |
| A lead is created                           | The change      | A new job for that lead               |
| Monday 09:00                                | That Monday     | A new job                             |
| A person presses Start for Dana             | The request     | A new job, or refused if Dana has one |
| Dana replies in the job's thread            | The message     | That job's inbox                      |
| A new email about Dana, outside that thread | The message     | Each live job on Dana that listens    |

## 6. The inbox

Different jobs run side by side, up to four live runs at once in a
workspace. One job never has two runs at once.

1. **Every delivery is written to the job's inbox,** in the transaction that
   caused it. Nothing goes straight to the run queue, so a delivery cannot be
   lost with a run.
2. **One unfinished run per job.** A run claims everything waiting in the
   inbox and handles it in one visit. What arrives during the run waits for
   the next one.
3. **One commit at the end.** The ending, the notes, the log line and the
   timer are saved together, or not at all.
4. **`finish` needs a clear inbox.** If a delivery arrived after the run
   claimed the inbox, the run's notes, log line and actions are saved, but
   the job does not end. It gets one more run, which sees the new delivery
   and can finish again.

Delivery admission, claim, Stop, expiry and settlement serialize on the job.
Claim a stable batch and lease it to one attempt. On lease loss fence that
attempt, keep its batch identity for recovery, and leave newer deliveries
waiting. Only the current attempt can settle or admit a new effect. Mark
claimed rows handled in the settlement transaction. Stop fences immediately.
On the final allowed run the limit wins over rule 4. Retain late inbox rows
as unprocessed history and end as Expired if work remains.

The cases behind the rules:

- **A reply during a run.** The run ends with "wait until Friday", but the
  inbox is not empty when it settles. The next run starts at once.
- **A run that fails.** Nothing it meant to save is saved. Sends it already
  made stay in the action log, so the next attempt sees them. A failed
  attempt, a lost lease or an invalid report is tried again on the same
  batch, up to three attempts. If all three fail, the run counts as one
  failed run, its deliveries go back to the inbox, and the job waits five
  minutes. A second failed run in a row makes the job Stuck (§8).
- **A reply while a run finishes.** The run reads "confirmed" and decides to
  finish. Before it commits, Dana writes "actually, I need to reschedule".
  Rule 4 gives the job another run. Without it the job would be Done with an
  unread reply. A person's Stop still ends the job at once.
- **An ended job** drops its timer and takes no new deliveries. A message
  that arrives later is still an event on the record's timeline. It wakes
  nothing.

Enrollments worked this way, and their states were checked with TLA+
(`docs/tla/routines`). Jobs have their own model in
[`docs/tla/jobs`](../tla/jobs/README.md). TLC explored 2,720,979 states
with no violation, and ten mutations of the guards each produced the
expected counterexample. One thing changes from enrollments: a run sees
every delivery, where an enrollment merged them into one wake-up.

## 7. The timer: a job schedules its own next look

A run that ends with `wait` or `ask` may give a time and a reason. That is
the job's timer. When it comes due it becomes a delivery, and the job gets a
run.

The case to cover: a prospect replies "I'm travelling, write to me after the
15th". The agent reads the reply and decides when to write back.

| Step | What happens                                                                            |
| ---- | --------------------------------------------------------------------------------------- |
| 1    | Dana's reply wakes the job. The run reads it                                            |
| 2    | The run ends: `wait` until the 16th at 09:00, reason "Dana is away; send the two times" |
| 3    | The job is Waiting. Nothing runs                                                        |
| 4    | On the 16th the timer becomes a delivery. A new run starts                              |
| 5    | That run reads the notes, the reason and Dana's timeline, and sends the email           |

The rules:

- **The run picks the time.** No plan writes a cadence. Each run gets the
  current time and the workspace's time zone, so it can choose a sensible
  hour. It may give a delay ("in 3 days") or a time ("the 16th at 09:00").
- **A look, not an action.** The timer does not send anything. The next run
  decides again from what it finds. If Dana booked by phone on the 14th, the
  run on the 16th sees that and finishes.
- **The reason travels with the timer.** The next run gets the timer's time
  and reason whatever woke it.
- **A delivery wakes the job sooner.** The timer is the latest the job
  looks, never the earliest. So a run that expects a reply sets a long
  fallback and does not check back every hour. Retainer's fixed
  instructions to every agent call say so.
- **A timer still ahead survives an early wake.** If Dana's own assistant
  writes on the 10th, a run handles that. If it ends with `wait` and no
  time, the timer for the 16th stays. A run replaces the timer by giving a
  new time.
- **One timer per job.** A job that means to email on the 16th and call on
  the 20th sets the 16th. The run on the 16th sets the 20th. Later steps
  live in the notes.
- **Bounds.** A time must be at least a minute ahead and no later than the
  job's time limit. A time outside them is refused while the run is still
  working, so it can choose again: an earlier time, a question to a person,
  or `finish` with an outcome that says when to pick it up. The sandbox
  helper `retainer.validateEnding` checks a time in the run and returns a
  proof that settlement accepts. The last run cannot set a timer.
- **`wait` with no time and no timer** waits for a delivery only. The job's
  time limit ends it if nothing arrives.
- **`ask` with no time and no timer** gets a five-minute timer with the
  reason "check for an answer", so an unanswered question is looked at again.
- **Precision.** The executor turns due timers into deliveries each time it
  looks for work, and the design asks for a pass about once a minute, so a
  timer fires within about a minute. A paused plan holds its due timers
  until it resumes.
- **An ending cancels it.** Done, Stopped and Expired all drop the timer.

Not every run picks a next look. Picking one takes no model call of its own:

| The plan's code                              | Its next look                                                 | Model call for it        |
| -------------------------------------------- | ------------------------------------------------------------- | ------------------------ |
| Done in one run                              | None. It ends with `finish`                                   | None                     |
| Fixed steps that continue                    | The code computes a time, such as three days from now         | None                     |
| Fixed steps that want judgment on the timing | One step asks a model for a typed answer: a time and a reason | One, written in the code |
| A call to the agent                          | Part of the agent's answer, which the code returns            | None extra               |

When the code calls the agent, the turn that read the prospect's reply is
the same turn that says when to look again. Its answer has a fixed shape:
the ending, the time, the reason, the notes and a line for the log.

Not covered, on purpose:

- **Several timers at once.** The notes hold what comes after the next look.
- **A repeating timer.** Work that repeats on the calendar is a schedule
  trigger, which starts a fresh job each time.

## 8. A job's states

```mermaid
stateDiagram-v2
  [*] --> Running: start
  Running --> Waiting: wait
  Waiting --> Running: delivery or timer
  Running --> NeedsYou: ask
  NeedsYou --> Running: answer or timer
  Running --> Stuck: 2 failed runs
  Stuck --> Running: a person retries
  Running --> Done: finish
  Waiting --> Stopped: a person stops it
  Waiting --> Expired: a limit is reached
```

Stopped and Expired can follow any live state. The diagram draws them from
Waiting only.

| State     | Live | Means                                                                                 |
| --------- | ---- | ------------------------------------------------------------------------------------- |
| Running   | Yes  | A run is working                                                                      |
| Waiting   | Yes  | Sleeping until a delivery or its timer                                                |
| Needs you | Yes  | A question is open in the Review inbox                                                |
| Stuck     | Yes  | Two runs in a row failed, or its access is gone. It stops waking until a person looks |
| Done      | No   | A run finished it, with an outcome                                                    |
| Stopped   | No   | A person stopped it, or its focus record was deleted, or an admin discarded it        |
| Expired   | No   | It reached its limit of days or runs                                                  |

- **Done is the plan's own ending.** "Booked and confirmed" and "she
  declined" are both Done, with different outcomes.
- **Stopped and Expired come from outside the run.** Either one fences a run
  that is still working.
- **Needs you also has a timer.** If nobody answers, the job looks again and
  can ask again or carry on. The question goes to one member: the person who
  started the job, or the member a shared plan names (§10). New work can wake
  a job that is waiting for an answer.
- **A failed run is retried before the job is Stuck.** After the first
  failed run the job waits five minutes and tries again. The second failed
  run in a row makes it Stuck, closes its question and suspends its timer.
  A person's retry clears the count but not the runs or sends already spent.
- **The last run is inside the limits.** The final run a job is allowed is
  told it is the last, with the reason: the time limit or the run limit. A
  job that reaches its time limit with a run left gets that run at once. The
  run can tell the person, record an outcome or hand the work over. It may
  send, and its sends still count against the send limits. It cannot set a
  timer or open a question. If it ends with `finish` the job is Done. With
  any other ending the job is Expired. A Stuck job, or a job with no run
  left, expires at the time limit with no last run.
- **Stuck also covers lost access.** If the member a job acts for has left,
  or the connected account is gone, the job cannot run and waits for a
  person (§10). In its last run the same loss expires the job instead.
- **A merged record keeps its job.** The job follows the record that
  survives the merge and carries on. In one case it cannot: if that record
  already has a live record-mode job of the same plan and the incoming job
  is record-mode, the job that came with the merged-away record stops and
  says why. Jobs that overlap by occurrence move independently.
- **A deleted record stops its job.** The job ends as Stopped, with the
  reason.

## 9. A run

Every run executes the plan's code in the sandbox, in a fresh process each
attempt. That includes a plan whose code is nothing but an agent call, so
there is one path. A shortcut that skips the sandbox's start-up for such
plans can come later. The contract:

| It gets, from the job                          | It does, with its token | It gives back            |
| ---------------------------------------------- | ----------------------- | ------------------------ |
| The goal and the input                         | Reads live data         | New notes                |
| The focus record                               | Writes records          | One log line             |
| The notes and the log                          | Calls tools             | One ending               |
| The deliveries it claimed                      |                         | Whether anything changed |
| The timer and its reason                       |                         |                          |
| What the job already tried, and how each ended |                         |                          |
| The time and the time zone                     |                         |                          |

A run ends in exactly one of three ways:

| Ending   | What happens                                                   |
| -------- | -------------------------------------------------------------- |
| `wait`   | The job sleeps until a delivery or its timer (§7)              |
| `ask`    | A question shows in the Review inbox. The answer is a delivery |
| `finish` | The job ends as Done, with an outcome                          |

- **A run that gives no valid ending** is a fault. A missing or invalid
  report fails the attempt, which is retried up to three times. If all fail,
  the run counts as a failed run and the job waits five minutes. Two failed
  runs in a row make the job Stuck (§6, §8).
- **The ending is hard to forget.** Code must return one from `main`, and
  the type check at build time refuses code that does not. When the code
  calls the agent, the agent's answer has a fixed shape that includes the
  ending, and the code can return it as it is.
- **A run says whether anything changed.** A run woken by its own email
  syncing back finds nothing new and says so. The run's `changed` flag is
  stored and returned with each run. Folding such runs into a streak in the
  job's log is not built, and Retainer takes no action on a streak. It is
  there so a person can see a job that wakes too often.
- **The builder writes the code,** and the person never does. The review
  shows the instructions the code gives the agent, the tools and the limits.

### 9.1 The plan's code

A plan's process is one TypeScript module. It takes one of three shapes:

| Shape                             | Example                                                                             | Model use                                 |
| --------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------- |
| Fixed steps only                  | When a deal is won, create the onboarding tasks                                     | None                                      |
| An agent call between fixed steps | Skip leads that already booked, let the agent write to the rest, then set the stage | The agent, for the judgment in the middle |
| Nothing but an agent call         | Follow up with Dana until she confirms                                              | The agent, for everything                 |

Fixed steps may also ask a model for one typed answer, such as a summary,
without the agent.

```ts
// Fixed steps, with one typed model call and one send
export async function main({ retainer, deliveries }: JobContext): Promise<JobReport> {
  for (const delivery of deliveries) {
    const summary = await retainer.model(
      { scope: 'batch', step: 'summarize', item: delivery.id },
      { instructions: 'Summarize the task', output: SUMMARY },
    );
    if (summary.status !== 'done') throw Error('summary unavailable');
    const sent = await retainer.tools.call(
      { scope: 'job', step: 'send', item: delivery.id },
      'gmail_send_email',
      { body: summary.result.text },
    );
    if (sent.status !== 'done') throw Error('send not confirmed');
  }
  return { ending: { kind: 'finish', outcome: 'summary sent' }, notes: {}, log: 'Sent', changed: true };
}

// Nothing but an agent call
export async function main({ retainer }: JobContext): Promise<JobReport> {
  const turn = await retainer.agent(
    { scope: 'batch', step: 'followUp', item: 'primary' },
    { instructions: GOAL },
  );
  if (turn.status !== 'done') throw Error('agent unavailable');
  return turn.result;
}
```

An agent call between fixed steps is the same module with code before and
after the call. Each effect names an intent (§10). The types come from the
workspace's schema and the tools the version allows, and the plan is
compiled against them when it is checked. The full contract is in
[jobs-contract.md](jobs-contract.md) §6.

- **The agent call is one call.** The agent gets what the run got, works
  with the tools the plan allows, and may send and book itself, but only
  through the intent slots the plan declared. Its answer is typed: the
  ending, the time and reason for the next look, the notes, and an optional
  output the code asked for. The plan can pass only selected inputs instead
  of the whole run context.
- **The agent decides, or the code does.** Code can return the agent's
  ending as it is, or check it and change it first.
- **The run waits while the agent works.** The call returns when the
  agent's turn ends, so the code reads top to bottom, with no parking and
  no replay. How long it may last is a limit on the plan version: 120
  seconds by default and 600 at most, where a routine run had 300. The
  earlier design parked the run and replayed it from the top, which is where
  `diverged` runs came from.
- **If the worker dies while the run waits,** reuse a completed answer for the same
  batch, call key and input. If there is no durable answer, fence the old
  turn and start fresh with the batch's action outcomes (§10).
- **Why always code.** There is one kind of plan, one contract, and one
  place to add a fixed step later. A plan that starts as nothing but an
  agent call can gain a guard without changing kind.

## 10. Authority

This section is brief on purpose. Its privacy side is deferred (§15).

- **Authority is on the job, set at its start.** It says who the job acts
  for, which tools and accounts it may use, and its limits. It is a ceiling:
  nothing later raises it. Only an authenticated, authorized person may
  start, steer, answer, retry or stop a job. Bind an answer to its open
  question and designated member. Inbound mail is a reply delivery and
  cannot exercise any of these controls.
- **Two sources.** A member: a one-off job does what that member could do in
  a chat, unattended, sends included (§4.1). An admin's approval of a shared
  plan: the job does what was approved, for anyone.
- **A shared plan names a member.** A job that a person starts asks that
  person its questions and sends from their account. A job that a trigger
  starts has no such person, so the plan names one member for both. That
  member agrees when the admin approves the plan.
- **Checked again at each run.** The grant alone is not enough. Before a run
  starts, Retainer checks that the member the job acts for still has that
  access and that the account it uses is still connected. If not, the job
  becomes Stuck and says why. An upgraded extension is not a loss of access.
- **A job is pinned to the plan version it started on.** A new version
  applies to jobs that start after its approval. Approval binds the exact
  code, tool identities and permissions shown on the card. An edit requires
  fresh approval before activation. Moving live jobs to it is a separate
  step by the person who approves the version, who is shown how many are
  live. Migration takes effect between runs, keeps spent budgets and the
  original job authority ceiling, and requires the acting member's renewed
  consent for changed uses of their account. So a change from "one reminder
  after a week" to "a reminder every morning" never reaches Dana's follow-up
  unnoticed. That separate step is not built: no route moves a live job to a
  new version yet, so a live job always finishes on its own version.
- **The run's token carries the authority,** and the API checks every call
  against the current lease, live grants and account binding. Nested agent
  tools and sandbox calls use the same gate. A revoked grant bars new effects
  immediately. Already admitted external calls can still settle their log rows.
- **Limits are ceilings:** runs, days and sends, set on the plan version and
  copied onto the job at its start. The run is free inside them. A version
  also sets how long one run may last (§9.1).

The action log:

- **Each action is logged before it happens,** and counted against its limit
  in the same transaction.
- **Its outcome is recorded after.** A row that says only "about to send"
  cannot tell a send that happened from one that did not.

| Outcome | Means                                                                 |
| ------- | --------------------------------------------------------------------- |
| Pending | Logged. The provider has not answered yet                             |
| Done    | The provider accepted it                                              |
| Failed  | The provider refused it, or it was never handed over                  |
| Unknown | The worker died around the hand-over. It may or may not have happened |

Every write, tool call, model call and agent call is one kind of action in
this ledger. Reads are not logged.

- **Unknown is shown, not hidden.** The next run is told which actions are
  unknown. Block automatic redispatch of an ambiguous intent until provider evidence
  resolves it or a person explicitly authorizes another attempt.
- **A retried run repeats nothing.** Persist a logical intent key before dispatch, unique within the job.
  Scope step keys to the stable batch and logical item, so two loop iterations
  or later reminders can send independently. Bind the key to the operation,
  account and payload. Reject mismatched reuse. Code and nested agent tools
  share this ledger. Recovery returns the recorded outcome without charging
  again. An abandoned Pending dispatch becomes Unknown unless the provider
  can reconcile it or guarantees idempotency for the same key.

## 11. Storage and the engine

The design named six stores. The build has thirteen tables, because Postgres
can enforce an identity only when it has its own relation. The columns are in
[jobs-contract.md](jobs-contract.md) §1.

| Table                     | Holds                                                                     |
| ------------------------- | ------------------------------------------------------------------------- |
| `job_plans`               | Plans: kind (shared or one-off), status, and the active version           |
| `job_plan_versions`       | Each version: name, goal, code, permissions, limits, validation, approval |
| `job_triggers`            | When, filter, starts or wakes, one job per, and the plan                  |
| `job_trigger_occurrences` | A qualifying record change, captured in the write that made it            |
| `job_delivery_receipts`   | Each delivery ID accepted once, and what became of it                     |
| `jobs`                    | Plan version, focus record, state, notes, timer and its reason, authority |
| `job_inbox`               | Deliveries, waiting and handled, one row per job                          |
| `job_runs`                | Each run: its batch, lease, fence, ending and log line                    |
| `job_actions`             | The action log: each action, its outcome and its provider identity        |
| `job_threads`             | Which job owns each mail thread it wrote in                               |
| `job_questions`           | The open question a job has asked a member                                |
| `job_previews`            | Sandbox dry runs of a version, private to who asked                       |
| `job_bulk_reviews`        | A staged Start for up to 50 records, confirmed in the browser             |

No new service is added. The queue is Postgres itself, as it is today
(`ARCHITECTURE.md`).

Why not an engine off the shelf:

1. **Job state must commit with what it guards.** A send's limit count and
   its log row commit together, and so do a run's ending and its timer. An
   outside engine keeps job state in its own store, so each of these becomes
   a handshake between two systems.
2. **Most engines sell replay,** which this design does not use. What is
   left is a queue, timers and one run at a time per job.
3. **Retainer deploys two ways,** Docker Compose and Lambda. Most engines
   need an always-on server or long-lived workers in both.
4. **The hard parts are Retainer's own:** triggers from the change feed,
   authority on every call, and limits.

## 12. Stress tests

Each scenario was walked through the design. A scenario that bends ends as a
rule or as an open question in §14. The build keeps the verdicts. Several of the
races run against real Postgres in `packages/server/test/db/jobs.test.ts`
and `packages/server/test/api/job-runtime.test.ts`.

| Scenario                                                       | Verdict | Where it lands                                                          |
| -------------------------------------------------------------- | ------- | ----------------------------------------------------------------------- |
| A prospect says "write to me after the 15th"                   | Holds   | The run sets the timer and its reason (§7)                              |
| Something else wakes the job before that timer                 | Holds   | The timer survives an early wake (§7)                                   |
| A prospect says "try me in March" on a job with a 60-day limit | Holds   | The time is refused, and the run asks or finishes (§7)                  |
| The Monday job is still live the next Monday                   | Holds   | One job per occurrence, so a new job starts (§5.3)                      |
| A job is done in one run, or its plan calls no model           | Holds   | `finish`, or a time the code computes (§7)                              |
| A job is woken by its own email syncing back                   | Holds   | The run is marked as nothing changed (§9)                               |
| A job reaches its limit in the middle of a conversation        | Holds   | Its last run wraps up (§8)                                              |
| The worker was down over two schedule ticks                    | Holds   | One job, for the latest tick (§5.3)                                     |
| Start for 400 leads at once                                    | Holds   | 400 jobs, four runs at a time. A bulk Start takes up to 50 records      |
| A job's write starts another plan's job, which writes back     | Holds   | The cause chain travels with each delivery, with an eight-hop limit     |
| The same change is delivered twice                             | Holds   | Each ID is accepted once (§5.1). Found in review                        |
| A task is reopened and done again while its first summary runs | Holds   | Each move is its own job (§5.3). Found in review                        |
| Two teammates press Start for Dana from different mailboxes    | Holds   | The second is refused and shown the first job (§5.3). Found in review   |
| A parent replies about their child's appointment               | Holds   | A reply goes to the job that wrote (§5.2). Found in review              |
| Dana has jobs under two plans, and she replies to one          | Holds   | Only the job that wrote in that thread wakes (§5.2)                     |
| Dana writes again while a run is finishing                     | Holds   | `finish` needs a clear inbox (§6). Found in review                      |
| A worker dies just before or just after a send                 | Holds   | The outcome is Unknown, and the next run is told (§10). Found in review |
| A plan gets a new version while 40 jobs are live               | Holds   | Live jobs stay on their version (§10). Found in review                  |
| The member a job acts for leaves the workspace                 | Holds   | The job becomes Stuck (§10)                                             |
| Dana starts a new thread while two plans follow her            | Bends   | Both jobs wake. Accepted for the first version (§5.2)                   |
| Code needs an agent halfway through a run                      | Holds   | The code calls the agent, and the run waits (§9.1)                      |
| The focus record is merged or deleted while its job is live    | Holds   | The job follows a merge and stops on a delete (§8)                      |

The first draft used one key for three decisions: whether a delivery was
already handled, whether two requests share a job, and which job owns a
reply. The review's first four cases above each need a different answer, so
§5 now has a rule for each.

## 13. Prior art

Three known patterns, one for each layer:

| Layer           | Pattern                                                              | Seen in                          |
| --------------- | -------------------------------------------------------------------- | -------------------------------- |
| Structure       | A definition and its instances. A key finds a live one or starts one | BPMN engines, Temporal           |
| Job behavior    | An object with state, an inbox and an alarm. One message at a time   | Actors: Durable Objects, Orleans |
| What a run does | Look at the current state and decide again. Never resume a script    | Kubernetes controllers           |

Engines keep a long job alive in one of two ways:

- **Replay:** one long function that sleeps and waits, replayed from its
  history. It needs deterministic code. Today's parked runs and `diverged`
  endings come from it.
- **A fresh start:** each run reads the notes and the live data and decides
  again. It is simpler, and it works for an agent, which cannot be replayed.
  This design takes it.

Engines looked at and not chosen: Temporal, Inngest, Trigger.dev, DBOS,
Restate, Cloudflare Durable Objects and Camunda. Restate is the closest fit.
These product facts are from memory and were not checked again for this
spec. Reason 1 in §11 applies to all of them.

Taken from Claude Code's self-paced loop
(<https://code.claude.com/docs/en/scheduled-tasks>, read on 2026-12-08, with
the description of its `ScheduleWakeup` tool):

- **Each iteration picks its next wake-up and gives a reason** (§7).
- **A long fallback instead of polling,** when something else will wake the
  work (§7).
- **A mark for an iteration that found nothing,** folded in the view and
  counted as a streak (§9).
- **One last run before expiry.** A recurring loop fires a final time and
  then deletes itself (§8).
- **No catch-up for missed fires, and a small random delay** on recurring
  tasks (§5).

Done differently from the loop, on purpose:

- The loop ends quietly when an iteration schedules nothing. Here that is a
  fault, since a client's follow-up would die with nobody told (§9).
- A loop's wake-up lives in a session and can be lost in a crash. A job's
  timer is a row in Postgres.
- The loop allows one minute to one hour. A job's timer runs up to the job's
  time limit.

Taken from Retainer's own specs:

- **Routines:** a free-text builder with an honest report and a dry run, the
  closed sandbox, the cause chain.
- **Enrollments:** the wake-up kept on the work and never in the run queue,
  one run at a time, limits as ceilings, a missing ending as a fault, the
  timer as a fallback.
- **The workspace agent:** one turn in the agent runtime, authority from the
  caller.
- **#342:** the action log written before each send, with its outcome.
- **Customer agents:** the API compiling what a runtime needs into one
  answer, and a token bound to one piece of work.

## 14. Open questions

1. **A better name for "plan".** It can be confused with the plan an agent
   keeps while it works. The code, API and screens all say plan.
2. **Is the run window enough for an agent's turn?** The window is now a
   limit on each plan version: 120 seconds by default and 600 at most. No
   measurement of real agent turns is recorded yet. Raise the ceiling, or
   move long turns off the run, only on evidence.

The other questions were answered on 2026-12-09 (§2).

## 15. Later

- **Customer agents,** by text and by voice. A conversation fits as a job
  and a message as a delivery. Its authority differs, since nobody trusted
  stands behind a customer's message.
- **Privacy and hidden instructions.**
- **Authoring from MCP and the CLI,** and a review that every surface
  shares. The chat builds drafts, shows their validation before Start and
  links to the browser review. [jobs-authoring.md](jobs-authoring.md)
  proposes the rest, including editing a shared plan from any surface.
- **Moving live jobs to a new plan version** (§10).
- **Saving a one-off as a shared plan** (§4.1).
- **A webhook or an API call as a trigger.** Today an extension turns a
  webhook into a record, and a trigger can match that record.
- **Child jobs and fan-out,** such as "enrich these 400 companies". A bulk
  Start of up to 50 records is the only fan-out today.

## 16. Delivery

Jobs are built beside routines. Preserve legacy history and receipts, let
admitted work settle, and keep extension-owned agent tasks available. Move
new manual starts only for workspaces with verified replacements. Standing
legacy work follows the [cutover checks](jobs-legacy-cutover.md).

The design proposed three PRs. The work landed as eight, all on 2026-12-09.
The first merge held the contents of both proposed PRs 1 and 2, including the
agent call and the Start card:

| PR   | What merged                                                                         |
| ---- | ----------------------------------------------------------------------------------- |
| #346 | The engine, the agent call and the Start card, with the contract and the TLA+ model |
| #347 | The Jobs runtime separated from legacy routines                                     |
| #348 | Plan controls and approved Start in REST and the SDK: pause, Run now, held starts   |
| #349 | The Jobs screens and Review: plan controls, previews, record buttons, bulk Start    |
| #350 | Scoped controls through the CLI and MCP                                             |
| #351 | Approved Calendar and installed extension tools                                     |
| #352 | New manual routine starts moved to Jobs, one workspace at a time                    |
| #353 | Validation shown before Start in chat                                               |

The hosted readiness check also verifies the pinned Jobs runner
(`4ea218e9`). The two example scenarios are covered in pieces by integration
tests against real Postgres: two Done transitions captured before dispatch
each get a job (`job-ingress.test.ts`), a checked plan settles a typed model
answer through the lease and the ledger, a Gmail send claims its thread and
survives Stop, and a scoped agent visit reuses its durable answer
(`job-runtime.test.ts`). No single test runs "a task moves to Done" through
to the sent email, so that "done when" check is not recorded as met.

The legacy runner is still deployed. It runs standing schedules and record
triggers, admitted runs and enrollments, and their answers. New manual
starts switch to Jobs per workspace through
`RETAINER_ROUTINE_MANUAL_CUTOVER_WORKSPACES`. Standing work moves only after
the readiness check in the cutover document passes.

Reused as they are, from below the routine layer: the sandbox and runner
package, extension tools, the agent runtime's turn and the type check.
Record-change triggers did not reuse the routine matcher or the change feed's
coalescing. The change collector now captures each qualifying transition in
the record's own write (§5.1).

Done before the first PR: the next level of this spec
([jobs-contract.md](jobs-contract.md): columns, routes and the SDK) and a
TLA+ model of the job's states and inbox ([`docs/tla/jobs`](../tla/jobs/README.md)).

## 17. Where the code differs from the first design

| Area             | Designed                                 | Built                                                                         |
| ---------------- | ---------------------------------------- | ----------------------------------------------------------------------------- |
| Deliveries       | Five kinds                               | Eight: add a note, an authorized resend and expiry (§5)                       |
| Plan state       | Active or archived                       | Also paused. A paused plan claims no runs and holds starts and timers (§4)    |
| Failed run       | A fault, then Stuck after two            | Three attempts per run, a five-minute wait, then Stuck after two runs (§6)    |
| Ask with no time | A fallback timer                         | Five minutes, "check for an answer" (§7)                                      |
| Run length       | About ten minutes                        | A version limit: 120 seconds by default, 600 at most (§9.1)                   |
| Concurrency      | Needs a workspace cap                    | Four live runs per workspace (§6)                                             |
| Schedule jitter  | A random delay                           | A fixed offset of up to a minute from the trigger and tick (§5.3)             |
| Tables           | Six                                      | Thirteen (§11)                                                                |
| Record button    | Not in the design                        | A version can add a button on a record type that starts the job (§4)          |
| Bulk Start       | Not in the design                        | Up to 50 records, confirmed once in the browser                               |
| Dry run          | Part of the build flow                   | A sandbox preview of a version on a sample, private to the member             |
| Streak display   | The log folds runs that changed nothing  | `changed` is stored per run. No folding yet (§9)                              |
| Tools            | Calendar and Gmail named in the examples | Gmail send, Calendar and installed extension tools, each pinned to an account |
| Plan name        | The goal was the plan's only text        | Each version also has a name (at most 60 characters) and a description (§4.1) |

Not built: moving live jobs to a new version, saving a one-off as a shared
plan, authoring from MCP and the CLI (one-off drafts need the web chat),
webhook triggers, child jobs, customer agents and the streak display. The
legacy routine runner is also still running (§16).
