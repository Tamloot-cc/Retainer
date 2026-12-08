# Jobs: spec

Status: **proposed**, 2026-12-08. Nothing here is built. This is a
design-level spec. It fixes the parts and how work moves between them. Table
columns, routes, the SDK and the delivery order are left out until the stress
tests in §12 settle.

It comes from the design discussion on
[#342](https://github.com/Tamloot-cc/Retainer/issues/342). A visual version is
at <https://claude.ai/artifact/H76iXaqXYUCDb2BFvP6Myj>, tracked in
`artifacts/jobs/retainer-jobs.html`.

If accepted, it replaces these as one feature:

- [routines.md](routines.md): a routine becomes a plan with a trigger.
- [routine-enrollments.md](routine-enrollments.md): an enrollment becomes a
  job.
- [agent.md](agent.md) §9: an agent task becomes a run. The chat stays as it
  is.
- The agent-first routines proposal in #342.

[customer-agents.md](customer-agents.md) is not changed by this version (§15).

There are no users, so nothing is migrated and nothing stays compatible. The
existing code is a source of ideas (§13), not a constraint.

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
  J -->|"starts"| R["Run: code or an agent"]
  R -->|"wait, ask or finish"| J
```

- **The person** writes the goal and approves the plan.
- **The builder** turns the goal into a plan and picks how it runs: code when
  the steps are known in advance, an agent when the next step depends on
  what happens.
- **Retainer** stores plans, routes deliveries, starts runs, checks every
  call a run makes and enforces the limits. All of that is fixed logic.
- **A run** does the work. It starts fresh each time, reads the job's notes
  and the live data, acts, and says what comes next.

A long job is many short runs. Nothing stays running between them.

## 2. Decided and proposed

Decided with the product owner on 2026-12-08:

- **One feature.** Routines, enrollments and agent tasks become one way to
  hand work to Retainer.
- **The input is a goal in free text.** Retainer builds the process, which
  may be deterministic code or an agent.
- **Four parts:** plan, trigger, job and run.
- **The job holds the state, and each run starts fresh.** No run is replayed
  or resumed from where an earlier one stopped (§13).
- **Our own engine on Postgres.** Nothing off the shelf (§11).
- **The agent is one way a run executes.** It does not shape the structure.
- **Authority belongs to the job.** A job acts for the workspace or for a
  member (§10).
- **A run can schedule the job's next look itself** (§7).
- **Deferred:** customer agents, and privacy and hidden instructions. They
  must not shape this version.

Proposed here, open to change: the key and the "start or wake only" setting
(§5), the inbox rules (§6), the timer rules (§7), the states and the last
run before expiry (§8), the three endings and the "nothing changed" mark
(§9), and the six tables (§11).

## 3. Vocabulary

| Term         | Meaning                                                                        |
| ------------ | ------------------------------------------------------------------------------ |
| Plan         | What the builder made from a goal: how it runs, permissions, limits, ending    |
| Trigger      | A standing rule that sends deliveries to a plan                                |
| Job          | One piece of work under a plan. It holds everything that lasts                 |
| Run          | One visit to a job. It handles the deliveries waiting and keeps nothing        |
| Delivery     | One thing arriving for a job: its start, a trigger, a timer, a person's answer |
| Key          | What a delivery is about, such as a record. It decides which job gets it       |
| Inbox        | The deliveries waiting on a job                                                |
| Timer        | The job's next look: a time and a reason, set by a run                         |
| Notes        | What a run saves for the next one                                              |
| Log          | One line per run: what woke it, what it did, how it ended                      |
| Action log   | Each send or booking a run made, written before it happens                     |
| Ending       | How a run ends: `wait`, `ask` or `finish`                                      |
| Focus record | The record a job is about, if it has one                                       |
| Authority    | Who the job acts for, and what it may use                                      |

## 4. The four parts

| Part    | Holds                                                   | Lives                     |
| ------- | ------------------------------------------------------- | ------------------------- |
| Plan    | Goal, code or instructions, permissions, limits, ending | Until archived. Versioned |
| Trigger | When, filter, key, start or wake only                   | Until switched off        |
| Job     | Focus record, notes, log, inbox, timer, authority       | Minutes to months         |
| Run     | What woke it, its token, its trace                      | Seconds to minutes        |

- **A plan can have no trigger.** An admin approves "consultation follow-up"
  once, and members start it for one person at a time.
- **A plan can have several triggers.** One starts jobs and another wakes
  them (§5).
- **The run holds nothing that lasts.** If it did, nothing would carry from
  a job's first email to the reply.

The same shape covers different requests:

| The person says                        | Started by      | One job per  | Runs          | Handled by |
| -------------------------------------- | --------------- | ------------ | ------------- | ---------- |
| Email me a summary when a task is Done | Record change   | Task         | 1             | Code       |
| Follow up with Dana until she books    | A person        | Dana         | Many          | Agent      |
| Follow up with every new lead          | Record created  | Lead         | Many          | Agent      |
| Send me the pipeline every Monday      | Schedule        | Week         | 1             | Code       |
| Answer customers on WhatsApp           | Inbound message | Conversation | 1 per message | Later      |
| Answer the phone                       | Inbound call    | Call         | 1, live       | Later      |

## 5. Deliveries and routing

There are four kinds of delivery:

| Kind    | Comes from                            | Addressed by       |
| ------- | ------------------------------------- | ------------------ |
| Start   | A person pressing Start               | The plan and a key |
| Trigger | A trigger that matched                | The plan and a key |
| Timer   | The job's own timer coming due (§7)   | The job            |
| Answer  | A person answering the job's question | The job            |

One rule routes a delivery that carries a plan and a key:

```mermaid
flowchart LR
  D["A delivery: plan and key"] --> Q1{"A live job has this key?"}
  Q1 -->|"yes"| I["Joins that job's inbox"]
  Q1 -->|"no"| Q2{"May this trigger start jobs?"}
  Q2 -->|"yes"| N["Starts a new job"]
  Q2 -->|"no"| X["Ignored"]
```

- **One rule covers starting and waking.** The only setting is what a
  trigger does when no live job has the key: start one, or ignore the
  delivery.
- **Why the setting is needed.** "Follow up with every new lead" has two
  triggers. "Lead created" may start a job. "New email about the person" may
  only wake one. Without the setting, every email from anyone would start a
  follow-up.
- **One live job per plan and key.** Pressing Start for Dana twice gives one
  job.
- **A job's own change does not come back to it.** An email it sent that the
  mailbox sync imports later can wake it once. The run finds nothing new
  and says so (§9).
- **A schedule does not catch up.** If the worker was down over two Mondays,
  one job starts, for the latest. A schedule also fires a little late, by a
  random amount, so that every workspace's 09:00 does not land in the same
  second.

| Source                          | Key            | With no live job |
| ------------------------------- | -------------- | ---------------- |
| A lead is created               | The lead       | Starts one       |
| A new email about a person      | The person     | Ignored          |
| Monday 09:00                    | That Monday    | Starts one       |
| A person presses Start for Dana | Dana           | Starts one       |
| A timer, or a person's answer   | The job itself | Cannot happen    |

## 6. The inbox

Different jobs run side by side. One job never has two runs at once.

1. **Every delivery is written to the job's inbox,** in the transaction that
   caused it. Nothing goes straight to the run queue, so a delivery cannot be
   lost with a run.
2. **One unfinished run per job.** A run claims everything waiting in the
   inbox and handles it in one visit. What arrives during the run waits for
   the next one.
3. **One commit at the end.** The ending, the notes, the log line and the
   timer are saved together, or not at all.

The cases behind the rules:

- **A reply during a run.** The run ends with "wait until Friday", but the
  inbox is not empty when it settles. The next run starts at once.
- **A run that fails.** Its deliveries go back to the inbox, and nothing it
  meant to save is saved. Sends it already made stay in the action log, so
  the next run sees them.
- **An ended job** drops its timer and refuses new deliveries.

Enrollments work this way today, and their states were checked with TLA+
(`docs/tla/`). One thing changes: a run sees every delivery, where an
enrollment merged them into one wake-up.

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
  instructions to every agent run say so.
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
  or `finish` with an outcome that says when to pick it up.
- **`wait` with no time and no timer** waits for a delivery only. The job's
  time limit ends it if nothing arrives.
- **Precision.** A pass every minute turns due timers into deliveries, so a
  timer fires within about a minute.
- **An ending cancels it.** Done, Stopped and Expired all drop the timer.

Not every run picks a next look. Picking one takes no model call of its own,
unless a plan's code asks for one:

| The run                                | Its next look                                                         | Model call for it        |
| -------------------------------------- | --------------------------------------------------------------------- | ------------------------ |
| A job that is done in one run          | None. It ends with `finish`                                           | None                     |
| Code that continues                    | The code computes a time, such as three days from now                 | None                     |
| Code that wants judgment on the timing | One of its steps asks a model for a typed answer: a time and a reason | One, written in the code |
| An agent                               | Part of the turn's final answer, beside the ending                    | None extra               |

For an agent, the turn that read the prospect's reply is the same turn that
says when to look again. Its final answer has a fixed shape: the ending, the
time, the reason, the notes and a line for the log.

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

| State     | Live | Means                                                          |
| --------- | ---- | -------------------------------------------------------------- |
| Running   | Yes  | A run is working                                               |
| Waiting   | Yes  | Sleeping until a delivery or its timer                         |
| Needs you | Yes  | A question is open in the Review inbox                         |
| Stuck     | Yes  | Two runs in a row failed. It stops waking until a person looks |
| Done      | No   | A run finished it, with an outcome                             |
| Stopped   | No   | A person stopped it                                            |
| Expired   | No   | It reached its limit of days or runs                           |

- **Done is the plan's own ending.** "Booked and confirmed" and "she
  declined" are both Done, with different outcomes.
- **Stopped and Expired come from outside the run.** Either one fences a run
  that is still working.
- **Needs you also has a timer.** If nobody answers, the job looks again and
  can ask someone else or carry on.
- **A limit gives one last run.** When a job reaches its limit of days or
  runs, it gets one run that is told it is the last. That run can tell the
  person, record an outcome or hand the work over. If it ends with `finish`
  the job is Done. With any other ending the job is Expired. A Stuck job
  gets no last run.

## 9. A run

The contract is the same for code and for an agent.

| It gets, from the job      | It does, with its token | It gives back            |
| -------------------------- | ----------------------- | ------------------------ |
| The goal and the input     | Reads live data         | New notes                |
| The focus record           | Writes records          | One log line             |
| The notes and the log      | Calls tools             | One ending               |
| The deliveries it claimed  |                         | Whether anything changed |
| The timer and its reason   |                         |                          |
| What the job already sent  |                         |                          |
| The time and the time zone |                         |                          |

A run ends in exactly one of three ways:

| Ending   | What happens                                                   |
| -------- | -------------------------------------------------------------- |
| `wait`   | The job sleeps until a delivery or its timer (§7)              |
| `ask`    | A question shows in the Review inbox. The answer is a delivery |
| `finish` | The job ends as Done, with an outcome                          |

- **A run that gives no ending** is a fault. Retainer sets a fallback timer
  and counts a miss. Two in a row make the job Stuck.
- **The ending is hard to forget.** Code must return one from `main`, and
  the type check at build time refuses code that does not. An agent's final
  answer has a fixed shape that includes it.
- **A run says whether anything changed.** A run woken by its own email
  syncing back finds nothing new and says so. The job's log folds such runs
  together and shows how many came in a row. Retainer takes no action on a
  streak in this version. It is there so a person can see a job that wakes
  too often.
- **A plan that is code** is a TypeScript module that runs in the sandbox.
  It may call a model for one typed answer, such as a summary.
- **A plan that is an agent** is instructions, tools and limits. The agent
  runtime runs one turn, and the turn's final answer is the ending.
- **The builder picks,** and the review shows which. The person never
  chooses.

## 10. Authority

This section is brief on purpose. Its privacy side is deferred (§15).

- **Authority is on the job, fixed at its start.** It says who the job acts
  for, which tools and accounts it may use, and its limits.
- **Two sources.** A member: the job does what that member could do in a
  chat, unattended. An admin's approval of the plan: the job does what was
  approved, for anyone.
- **The run's token carries it,** and the API checks every call.
- **Each send is logged before it happens** and counted against its limit
  in the same transaction. A run that crashes after sending leaves a record
  the next run can read.
- **Limits are ceilings:** runs, days and sends. The run is free inside
  them.

## 11. Storage and the engine

Six tables on Postgres. Their columns come in the next level of this spec.

| Table       | Holds                                                    |
| ----------- | -------------------------------------------------------- |
| `plans`     | Plans and their versions                                 |
| `triggers`  | When, filter, key, start or wake only, and the plan      |
| `jobs`      | Plan, key, state, notes, timer and its reason, authority |
| `job_inbox` | Deliveries waiting on a job                              |
| `runs`      | Each run: what it claimed, its trace, its ending         |
| `actions`   | The action log                                           |

No new service is added. The queue is Postgres itself, as it is today
(`ARCHITECTURE.md`).

Why not an engine off the shelf:

1. **Job state must commit with what it guards.** A send's limit count and
   its log row commit together, and so do a run's ending and its timer. An
   outside engine keeps job state in its own store, so each of these becomes
   a handshake between two systems.
2. **Most engines sell replay,** which this design does not use. What is
   left is a queue, timers and one run at a time per key.
3. **Retainer deploys two ways,** Docker Compose and Lambda. Most engines
   need an always-on server or long-lived workers in both.
4. **The hard parts are Retainer's own:** triggers from the change feed,
   authority on every call, and limits.

## 12. Stress tests

Each scenario is walked through the design. A scenario that bends ends as a
rule or as an open question in §14.

| Scenario                                                       | Verdict | Where it lands                                                |
| -------------------------------------------------------------- | ------- | ------------------------------------------------------------- |
| A prospect says "write to me after the 15th"                   | Holds   | The run sets the timer and its reason (§7)                    |
| Something else wakes the job before that timer                 | Holds   | The timer survives an early wake (§7)                         |
| A prospect says "try me in March" on a job with a 60-day limit | Holds   | The time is refused, and the run asks or finishes (§7)        |
| The Monday job is still live the next Monday                   | Holds   | The key is that Monday, so a new job starts (§5)              |
| A job is done in one run, or its plan calls no model           | Holds   | `finish`, or a time the code computes (§7)                    |
| A job is woken by its own email syncing back                   | Holds   | The run is marked as nothing changed (§9)                     |
| A job reaches its limit in the middle of a conversation        | Holds   | One last run to wrap up (§8)                                  |
| The worker was down over two schedule ticks                    | Holds   | One job, for the latest tick (§5)                             |
| Start for 400 leads at once                                    | Holds   | 400 jobs. Needs a workspace cap on runs at once               |
| A job's write starts another plan's job, which writes back     | Holds   | Borrow the routines' cause chain and its hop limit            |
| Dana has jobs under two plans, and she replies                 | Bends   | Both wake and both may answer. Open question 5                |
| A plan gets a new version while 40 jobs are live               | Bends   | Open question 2                                               |
| Code needs an agent halfway through a run                      | Bends   | A fresh-start run cannot pause in the middle. Open question 3 |
| The focus record is merged or deleted while its job is live    | Bends   | Open question 6                                               |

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
- **#342:** the action log written before each send.
- **Customer agents:** the API compiling what a runtime needs into one
  answer, and a token bound to one piece of work.

## 14. Open questions

1. **A better name for "plan".** It can be confused with the plan an agent
   keeps while it works.
2. **Does a live job follow a new plan version?** Proposed: its code or
   instructions follow the new version from the next run. Its limits and
   authority stay as they were approved at its start.
3. **How does code get an agent's help?** Proposed: as a child job that the
   parent waits on, like waiting for an email. The other option is one long
   run that waits inline.
4. **Is a chat a job?** Proposed: no. The chat is where plans are built and
   jobs are started, on the same agent engine.
5. **What is the key for a reply: the person or the email thread?** With
   the person as the key, two plans that both follow Dana both wake on her
   reply and both may answer.
6. **What happens to a job when its focus record is merged or deleted?**
7. **Should the builder propose plans that mix code and an agent,** or is a
   plan always one of the two?

## 15. Later

- **Customer agents,** by text and by voice. A conversation fits as a job
  and a message as a delivery. Its authority differs, since nobody trusted
  stands behind a customer's message.
- **Privacy and hidden instructions.**
- **The build flow in the chat,** including the honest report and the dry
  run.
- **Screens.**
- **Child jobs and fan-out,** such as "enrich these 400 companies".
