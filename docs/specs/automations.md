# Automations

**Status** · Built: workspace and reuse (#415), Schedule once (#417), combined call
setup and inbound follow-up (#418), and the list redesign (#426). The original proposal was based on Retainer
[`637d7e8d`](https://github.com/Tamloot-cc/Retainer/tree/637d7e8de9b1056fa2c5afa869a3ea42e597f34f).
That rollout preserved existing jobs, plans and published voices.

[Authoring and managing Automations](automation-authoring.md) defines
the v1 cutover that followed, including permission to discard test automations,
cross-client continuation, continuous edits and scoped removal. Its
[two-PR plan](automation-authoring.md#9-execution-in-two-prs) follows the
three completed PRs recorded here.

[Workspace](#3-the-workspace) · [Authoring](#4-creating-reviewing-and-reusing-work) ·
[Scheduling](#5-once-at-a-particular-time) · [Outbound calls](#6-outbound-calls-and-combined-setup) ·
[Inbound follow-up](#7-incoming-calls-with-follow-up) · [Interfaces](#8-read-model-and-interfaces) ·
[Delivery](#9-delivery) · [Acceptance](#10-acceptance-and-verification)

## 1. The decision

In **Automations** choose **New automation** and describe the work.
Retainer proposes how to run it and asks only about consequential choices.

| What I ask for | What I see | What Retainer keeps |
| --- | --- | --- |
| “Call Dana tomorrow at ten to book a consultation.” | Call Dana · Tomorrow at 10:00 | A private plan, one scheduled job, a reference to a published voice |
| “Let the team do that from any contact.” | Book a consultation · From a contact | A new shared plan with a record action |
| “Do that for every new lead.” | New lead follow-up · When a lead is created | A shared plan, a trigger, a job per lead |
| “Answer our main number and book appointments.” | Reception · Incoming calls | A published voice definition and its line |
| “If they leave without booking, follow up tomorrow.” | Reception · Incoming calls and follow-up | The same definition, with a linked shared plan for the follow-up |

Authorizing work for Dana never authorizes it for future customers.
Jobs owns durable work and the voice service owns live conversations.
Use their existing entities, permissions and scheduler.

“Voice agent” stops being something people see or manage. An automation
can answer a line. One that places calls has a **Voice**: its greeting,
instructions, number and what it may do during a call. `voice_agent`
remains the internal entity behind both.

Replace old clients, request formats and Chat sessions without compatibility paths.
Only answered telephone calls with one identified contact qualify for the
new inbound rule. Other channels and general event rules stay unchanged.
No campaign dialer, enforced calling hours, new provider or visual builder.

## 2. Research and constraints

- [Jobs reads](../../packages/server/src/reads/jobs.ts) authorize plans and
  jobs separately. Group and paginate visible work on the server.
- [Start](../../packages/server/src/jobs/service.ts) already supports both
  kinds of plan. Each one-off can have only one job for its lifetime.
  [Inbox delivery](../../packages/server/src/job-runtime/delivery.ts) can
  make a job ready at once, so scheduling needs a first-claim check.
- [Call settlement](../../packages/server/src/job-runtime/calls.ts) takes
  precedence over the [feed](../../packages/server/src/jobs/sources.ts).
  [Generic routing](../../packages/server/src/job-runtime/events.ts) can
  wake jobs for several linked records. Inbound follow-up must select the
  [logged participant](../../packages/server/src/memory/customer-event.ts) first.

## 3. The workspace

Replace the two sidebar links with **Automations** at `/automations`.
Delete the Jobs and Voice agents list pages, with no redirects. Automations
open the existing detail pages, with “voice agent” wording removed and
breadcrumbs that lead back to Automations. The public call link keeps
working. Back restores the originating filter.

```text
Automations                                      + New automation

All    Needs attention    Active    Completed          Search

New lead follow-up                              2 need attention
When a lead is created · 24 active

Call Dana                                             Scheduled
Once · Mon 14 Dec, 10:00 · Jerusalem

Reception                                                Active
Incoming calls · Main line · Follow up next day

Book a consultation                                      Ready
From a contact

Confirm David's appointment                                Done
Once · Confirmed yesterday
```

Rows open the work directly. Show the start or wait condition in workspace
time, adding the original zone if different. Only show supported results.
An answered call alone never means “Confirmed”.

### What gets a row

- **Once** opens the job. Never show its private plan as another row.
  A one-off prepared through the automation journey starts after validation
  if its grant has no sends, calls or workspace extension accounts. A
  pending Start review stays in Chat until accepted.
- **Reusable** opens the existing plan with its start methods, activity and
  settings. Its jobs sit under it, so a 5,000-person campaign is one row.
  Show the record and next action for work needing attention.
- **Incoming calls** opens the automation that answers, with its lines,
  web link, text channels, conversations and linked follow-up (§7).
- **An agent with its own plan** is one row and one page
  ([Agents](automation-agents.md) §9). The plan has no row: its jobs are the
  agent's assignments, on the agent's page.
- **Voice** is a setting inside each automation that places calls, not a
  row. Several automations can share one, so its settings show **Used by**
  with only the automations the viewer may see. Always list answering
  voices, even when shared with outbound jobs. List other voices
  separately only when unused by visible automations.
- A visible live job whose parent is hidden or archived gets its own row.
  Never expose a hidden parent through a link.
- Shared drafts and kept voice proposals follow existing visibility and
  show **Draft** or **Awaiting publication** when no version is active.

### One automation, one page

A voice agent and the plan that belongs to it are one automation, at
`/automations/:id`. Either ID opens it. So does a plan without an agent.
Voice is a channel, beside email and WhatsApp, with more to set up.

- **Patients** (named after the object it follows) opens first: how it
  starts, how it reaches people and how it ends, then everyone it is following
  with where each stands, the last contact and the next step.
- **Conversations** lists emails, WhatsApp and calls together, newest first,
  including people who got in touch first. An automation that follows nobody
  opens here.
- **Setup** has its goal and instructions, starts and endings, what it may
  do, limits, one section per channel, and one history of changes.

The page never says plan, job, voice agent or assignment.

There is one **Pause**, which stops every channel and all its work, and one
**Resume**, which also resumes a plan that failures paused. When five failures
pause the plan of an automation that also answers people, only its work stops:
people who call or write are still answered. The page says so, and the overview
has `stillAnswers`. To stop only one
channel, turn it off in Setup. An off channel sends and answers nothing:
a send there is refused with `channel_off`, which the running code or agent
sees, so it can use another channel. Email that arrives is still read. An
Editor turns channels on and off directly, with Undo. Messages a provider
already accepted still arrive.

`GET /v1/automations/:id` returns the whole automation and
`GET /v1/automations/:id/conversations` its conversations, paged by time with
counts for every channel. MCP has the first as `overview` in `get_automation`
and the second as `list_automation_conversations`. The CLI has
`automation conversations`. An email shows only to those who may see the job
that sent it.

### Filters and attention

- **Active** opens by default. It includes usable published plans, even
  manual record actions with no jobs, scheduled one-offs and live lines.
  Show running and waiting jobs separately from a plan's enabled state.
- **Completed** shows individual jobs (Done, Stopped or Expired), latest
  end first. A finished job never marks its standing plan Done.
- **Needs attention** groups saved setups, assigned questions, jobs with an error,
  decisions on external actions, blocked triggers, failure pauses, missed
  starts and reviews by visible parent. Count visible rows across the
  queue before search. A usable automation with a pending review appears
  in both Active and Needs attention.
  Question assignment alone grants only the question. Link it to Review.
  Keep separate decisions reachable on one row, including a Voice proposal
  and an account access request for its linked follow-up. The request owner
  can dismiss a stale or blocked change review from its detail.
- Use **Other states** to find paused, archived and off automations. An
  archived one-off has an archived entry and keeps its job in Completed.
- Show creation dates from the underlying automation or job. Last run is
  the last recorded run claim from visible Jobs history. Last conversation
  is the most recent inbound customer conversation start, excluding previews.
  Omit the date when there is no visible history.

Buttons name their scope: **Stop this job**, **Pause follow-up** for a plan
that is separate from the agent answering a line. An agent and its own plan
have one Pause. Say when pausing also stops outbound calls that use the same
voice, and what happens to pending and in-flight work.

### Mobile, accessibility and failure

Follow [web design](web-visual-design.md): stacked rows at 320 and 390 CSS
pixels, keyboard and touch access, RTL with direction isolation for
numbers and mixed-language names, in Hebrew and English.

If Jobs, calling or Chat is unavailable, keep what still works and say
what is missing. Never replace a failed read with an empty state. Clear
cached content when the viewer loses access or the identity changes.

## 4. Creating, reviewing and reusing work

### One start in Chat

**New automation** opens `/chat?new=automation` for members who can make
changes when Chat is available. Suggest only available work, such as
“Follow up with someone” or “Answer our phone”. Keep the selected record
when starting from a record action. This replaces the separate job and
voice agent chat starts.

1. Check capabilities and resolve targets, accounts and time zone. Prefer
   existing approvals. Never silently edit a shared voice. Clarify only
   material choices. “Until Dana answers” is one request. “Every Monday”
   needs continuing authorization.
2. Validate the exact candidate. Dry runs and voice previews neither dial
   customers nor write bookings. Each tests only its own part.
3. Summarize the goal, targets, timing, channels, acting member, accounts,
   permissions, limits, stop conditions and missing dependencies above the
   review controls. Expand for code and versions. On reload or an uncertain
   response, read the saved review and receipt before offering another
   action. Never automatically retry a consequential write.

```text
Call Dana
Mon 14 Dec 2026, 10:00 Jerusalem · Start before 11:00

Ask Dana whether she'd like a consultation. If she agrees, book it
during the call. Stop after one attempt.

Calls Dana using Clinic outreach from Main line.
May read Dana's contact and appointment history.
Clinic outreach can book on the reception calendar.
No answer or unclear booking → ask me.

[Review access and limits]                 [Schedule call]
```

Show a claim like “one attempt” only if the reviewed limits support it.
Distinguish what Retainer enforces from instructions given to an agent.
Show the actual grant: a focus record does not restrict the plan's reads
to that record.

### Decisions and authority

| Decision | Person and effect |
| --- | --- |
| Start or schedule once | The checker starts an eligible owned journey request within its limits. A one-off with sends, calls or workspace extension accounts requires the owner’s signed Start confirmation. |
| Save for the team | An eligible author prepares a shared candidate. A new record-only plan or no-new-power edit applies after validation. New power requires a decision. Show how many live jobs would adopt an edit. |
| Act on a member's behalf | The named trigger member consents to first or wider use of their accounts. Later edits within their approved scope reuse consent. |
| Enable a start rule | An admin enables the specific reviewed trigger. Approval alone starts nothing on a new plan. |
| Publish or change a voice | Keep the proposal, then the existing admin decision. Before it, show the affected lines and the visible automations that use it, since later calls use the new version. Assigning a line remains a distinct decision. |
| Start an approved record action | Current member checks and the exact single or bulk review. |

Keep each operation's credential and access checks. Derive the Actor from
the credential. Preparing both parts grants no additional approval rights.

### Make reusable

Owners who can read a started or finished one-off and propose shared work
can open a private chat from its job ID. Ask what varies. Suggest a manual
record action unless asked for a rule. Show the owner “Call the selected
contact” in place of “Call Dana tomorrow”, removing personal details even
from the title and goal.

Only after the owner accepts the generalized text, use `prepare_job` with
`kind: shared` and no edit target. Generate fresh code and permissions.
Copy no inputs, history, account bindings, consent or execution state.
Ordinary shared approval applies. Saving leaves the private job unchanged
and cannot repeat the call. “Again for Dana” needs a fresh one-off candidate,
with Start review when it can call or send.

## 5. Once, at a particular time

### Contract

Default to **Now** or schedule as far ahead as needed. The one-off exists
immediately. Only the first run is gated, and no reply, note or timer can
start it early. Later runs use normal inbox and timer rules.
Carry optional `startAt` through authoring, prepared Start, review and
confirmation, e.g. `{"at":"2026-12-14T10:00:00+02:00","timeZone":"Asia/Jerusalem"}`.

- Default to the workspace zone. Clarify ambiguous dates, zones and
  repeated hours. Reject nonexistent times or offsets inconsistent with
  the IANA zone. For a repeated hour, the explicit offset selects its
  occurrence. Keep the reviewed instant and zone across settings changes.
- Require future timing at preparation and at Start, after both receipt
  replay checks. Reject scheduling on shared plans.
- Show the first-lease window `[at, at + 60 minutes)` and exact closing
  time. Explain that the dial or send may happen later. Downtime and
  capacity limits never extend the window.
- **Cancel scheduled job** uses Stop. **Schedule again** requires a new
  review after cancellation or a missed start. Never retime or catch up automatically.

### Storage and processing

Store the instant and zone together as `start_at` and `start_zone` on
one-off drafts and jobs, null for immediate starts. Keep `started_at` as
request time. Calculate a scheduled job's `expires_at` from `start_at`
plus `maxDays × 24h`. The window is always 60 minutes and is derived,
never stored. Waiting costs no run, send or execution day.

1. Match `startAt` against the draft in `requireDraftStart`. Include it in
   the Start request hash and signed review, outside executable input.
2. Atomically create one waiting job, Start inbox entry and receipt, as
   Start does today. Until the first claim, show **Scheduled** before the
   window and **Queued** within it. Show missed starts at the
   deadline even if expiry processing lags.
3. Leave inbox scheduling unchanged. For scheduled jobs with
   `runs_started = 0`, filter `claim` candidates to the window and gate
   `retainer_jobs_due` at its opening. In `claimOne` under the job lock,
   sample the database clock **after** validation at first lease insertion.
   Require that instant inside the window and use it for `claimed_at` and lease timing.
4. At or after the deadline, `tick` closes a live zero-run job, one with an
   error included, as `expired` with reason `missed_start` and **Needs
   attention**. No final run or effect. After a first lease use fenced
   recovery, never another Start. The owner clears the attention item with
   an idempotent acknowledgment stored as `missed_start_acknowledged_at`.
   The owner can acknowledge even if the sweep has not yet processed the
   job. The same transaction closes it and records the acknowledgment.
   Needs attention shows the item to the owner while they can acknowledge
   it. Completed keeps the missed start visible to authorized readers.
5. Stop is unchanged. It prevents later claims and admissions. Already
   admitted actions may still complete and keep their evidence or Unknown
   outcome.

## 6. Outbound calls and combined setup

Reuse `retainer.calls.place`, intent slots and [outbound admission](../../packages/server/src/voice-agents/outbound.ts).
The job chooses the person, timing, purpose, send budget, published voice
with outbound greeting and permitted number. Another automation may answer
that number. Admission pins the voice's then-active version. Its reads and
booking actions remain separately authorized.

Provider acceptance means placed. Only the result establishes an answer.
An uncertain dial waits for evidence or explicit approval to retry. Check
live bookings before follow-up (§7). If a fallback channel lacks a granted
send tool, ask for an available alternative.

### When the voice still needs to be built

For a new phone agent and after-call work on the publisher's own accounts,
use a Voice create with the full `followUp` shared Job candidate. Retainer
stages both, reserves the published Voice version and line, and checks the
Job. An operator assigns the reserved number before the one decision
publishes the Voice and enables the dedicated rule together. The staged
Voice cannot answer before publication. The publisher may refine the Job
in the same request.

For outbound calling or a setup requiring a separate account owner's
consent, the independent review flow stays available:

1. **Voice draft.** Use `prepare_automation` with the full Voice definition
   and the Job goal, start description and direction in `jobSetup`. The
   request is private to the workspace member and persists across clients.
2. **Published.** Review the Voice. An editor or admin publishes it, then
   an operator attaches the line when needed. Look up the same request,
   refresh capabilities, and continue its Job step using its current revision.
3. **Job ready.** Review and Start once, or collect consent, approve the
   shared plan and enable its rule.

See [automation authoring](automation-authoring.md) for inputs, the edit and
approval rules, and client support.


## 7. Incoming calls with follow-up

### Product behavior

“Answer our main number. If the caller didn't book, check tomorrow and
offer a time by email.” The line answers immediately, even when all job
workers are busy, and booking happens during the conversation. After an
eligible call the plan checks booking records. If booked, it finishes. If
clearly unbooked, it waits until tomorrow, rechecks the record, stop
conditions and contact method, then acts within its grant. If the evidence
is incomplete or a booking is uncertain, it asks a person. A call summary
alone cannot establish that a booking failed, so without a reliable
booking read the builder proposes manual review or asks for access.

Show **After the call** with the accessible plan's status, instructions,
line, acting account, last outcome and link. Nest enabled follow-ups and
their attention under the answering row only when both are visible.
Otherwise list visible plans separately.

### Trigger and eligibility

Use `mode: start`, `keyMode: record` and a source with `kind: inbound_call`,
`agentId`, `voiceVersionId`, `lineId`, the event type's `objectTypeId` and the contact type's
`focus.objectTypeId`.

Bind one line assignment to one dedicated shared plan, with no other
enabled trigger or record button. Enforce both directions under the
configuration lock and partial uniqueness. Reassignment never transfers
approval. Offer to edit a conflict. Warn admins about overlapping event
rules in other plans and leave them intact.

Show “After an answered call on Main line, for one identified contact”.
Under lock verify publication, line, event and contact types, approved
plan version and member consent. Initialize the plan cursor and trigger
`after_position` at the feed head, as `record_event` triggers do. The
trigger's `created_at` is its call cutoff. Set it with `clock_timestamp()`
at insertion, not the transaction start default. Re-enabling creates a fresh
trigger without backfill.

### Routing contract

Keep call completion's transaction and lock order, and never run plan code
from a telephony callback. Use the existing change feed and occurrence
dispatcher, with `inbound_call` as its own discriminator and branch so
generic event matching never treats it as an ordinary event.

1. **Settle the originating job first.** Outbound results and callbacks
   delivered to an existing job keep `settled_for_jobs` and bypass all
   event starts and wakes, even when a different agent answers the
   callback. Never match an ended job by number alone.
2. **Pick the exact conversation.** Consume only an event logged after
   activation, joined by event ID to a conversation in the same workspace
   (previews are never logged). Require the configured agent and line, a
   line with a phone number, inbound voice, the `answered` outcome, the
   matching event type and no settlement for Jobs. The conversation must
   have `created_at` later than the trigger cutoff, since
   [recording processing](../../packages/server/src/recordings/customer-call.ts)
   can log an event long after hang-up. Missing evidence fails closed.
3. **Pick the person.** At logging, save the resolved customer participant
   link ID on the conversation. Require that same sole customer link on
   the live event, resolving through merges to one live public contact of
   the bound type. Ignore `about` links. Skip missing or ambiguous matches.
4. **Capture once.** Under the plan routing lock, commit the feed receipt
   keyed by workspace, plan, source and position, at most one occurrence
   and cursor advancement together. Never wake other linked records or set
   the global settled bit for this rule.
5. **Dispatch once.** Reuse the record-keyed occurrence path. Recheck that
   the captured trigger is enabled, the line remains attached, the event
   still qualifies and its original participant resolves to the captured
   focus after merges. Record why stale captures were skipped. Start one
   job, or append one delivery with the event ID to the live job for that
   plan and contact. A second call can update the same live job but can
   never duplicate the first event. Existing
   caps, stop rules, authority and consent apply, and event content is
   read only through the job's current permissions.

- **Pause follow-up** pauses jobs and holds occurrences. Discard stops
  held jobs and drops pending occurrences and unread feed entries through
  the current head. Calls logged later still qualify.
- **Disable** prevents dispatch of held and future work. Live jobs continue.
  **Pause** on the automation stops everything it does; turning off its phone
  channel stops new calls but leaves accepted follow-ups intact.
- A detached line, invalid schema, changed plan approval or incompatible publication blocks starts
  with a visible reason. Require review and a fresh boundary to re-enable.
- An expired feed cursor uses the existing recovery and never replays past calls.

Skipped inbound candidates carry an `ignored_reason` on their receipt. Plan admins can see the latest skip reason. The answering page shows the last visible finished job outcome separately from call outcomes.

## 8. Read model and interfaces

### One list with server-side pagination

Add `GET /v1/automations` and SDK `listAutomations`, with `filter` (all,
attention, active, completed), optional `q`, `limit` and an opaque
`cursor`. The workspace uses `view` for Active, Needs attention, Completed,
Paused, Archived and Off. Existing `filter` callers keep their current
behavior. Search is a bounded, case-insensitive literal match over visible
titles, descriptions, permitted record labels and the member's own saved
setup titles in the workspace views. It never covers code,
transcripts, phone numbers or private inputs.

- Each item has a typed reference (`job`, `plan`, `voice_agent` or an
  actionable `question`), name, start summary, state, visible attention
  reasons and counts. Counts arrive with the page, never one request per
  row. The client renders the labels.
- Apply the existing reads' workspace, role, principal and draft checks
  **before** grouping, counting, searching or ordering. Only a Jobs admin
  or owner gets totals. Others see visible exceptions without totals.
  Exclude hidden parents, private previews and any identifier a deep link
  would not authorize. Nobody can infer another person's private job from
  counts or search order.
- Read one snapshot, union the permitted candidates, then group, filter,
  sort and page by keyset over the full sort tuple. Default order is
  attention, activity, then last visible change. Completed orders by end
  time. Break ties by kind and ID.
- List disabled sources in `unavailable` and return the other rows.
  If the database read fails, fail the request and offer retry.

### Authoring surfaces

[Automation authoring](automation-authoring.md#3-one-contract-for-every-client)
defines the shared discovery, detail, preparation, preview and status
contract for Chat, MCP, REST, SDK and the public CLI. Web Chat renders inline
reviews. All clients receive browser links for the remaining decisions.


## 9. Delivery

The original three PRs shipped in this order. The rollout decisions below
apply to that delivery. For new work, follow the [v1 implementation plan](automation-authoring.md#9-execution-in-two-prs)
and its [cutover rules](automation-authoring.md#7-v1-assumptions-and-deliberate-limits).

| PR | Scope | Exit check |
| --- | --- | --- |
| 1. Workspace and reuse | The list, filters and navigation, the single chat start, Voice as a setting, **Make reusable**, and the list API, SDK and MCP reads. Delete the old list pages. No worker changes. | Each role sees and can do exactly what it could before. Reuse neither exposes nor repeats the original. |
| 2. Schedule once | Timing from review to first claim, missed starts, cancellation and expiry. | No early run on any path, and no run after a missed start. |
| 3. Calls and follow-up | Set up a voice and its job in one conversation, then the follow-up rule after incoming calls. | Partial setup resumes without duplicate proposals or calls. One delivery per eligible call across callbacks and replay. |

- **No compatibility code.** Delete replaced paths in the same PR. No feature
  flags or mixed versions.
- **Keep the data.** Hosted workspaces hold real records and a live phone
  line. Keep existing records, jobs, plans, consent, history and lines.
- **Use the standard migration deploy** for PRs 2 and 3. It stops the
  workers before migrating. Fix problems forward. Never return to workers
  without the first-claim check while scheduled jobs are pending.

Log missed starts and routing skips by reason, without customer content
or identifiers.

## 10. Acceptance and verification

### User journeys

| Given | When | Required result |
| --- | --- | --- |
| An editor, a published voice and Dana | “Call Dana tomorrow at ten” | One review with date, zone, latest start, voice, number and limits. One scheduled row. No call before ten. A reload opens the same work. |
| A finished one-off | The owner chooses Make reusable | The owner sees a generalized draft first. After approval a teammate can start it on another contact. Dana's job and history stay unchanged. |
| A shared manual plan with no triggers | A member starts it once | It stays reusable. No trigger or private copy is created. |
| A recurring rule and 5,000 historical jobs | Two visible jobs have an error | One parent row highlights the exceptions, direct links work, Completed pages through permitted history, and query count stays bounded. |
| A receptionist with no Jobs capability | A call arrives | The call and existing conversation history work. No follow-up capability is advertised. |
| A new receptionist and follow-up requested together | Publication succeeds and plan review fails | The screen says what is live. The author can continue from the saved proposal without publishing again. No follow-up runs. |
| A caller books on the phone | The result is dispatched twice | The existing appointment is respected. No second booking or redundant outreach. |
| A caller has no unique participant | The event mentions multiple contacts and appointments | No automatic outreach. Only authorized viewers see the skipped reason. |
| A customer calls back after a job dialed | A different automation answers on that number | Existing callback routing wins. No second follow-up from that event. |
| A paused follow-up and a live line | Another eligible person calls | Reception still answers. Held follow-up is visible and subject to the existing resume/discard decision. |

### Engineering evidence

- Test DST gaps and folds, signed timing, list filters and redaction.
  Check visibility, search and counts per credential against real Postgres.
- Race confirmations, inbox delivery, Stop and first claim across both
  window bounds, including validation crossing the deadline. Assert one
  job, no early run or run after a missed start and no duplicate intent.
  Check both bounds and expiry in the [Jobs model](../tla/jobs/README.md).
- Race enablement with line changes and other enables, and disable with
  dispatch. Replay events and test two
  calls per contact, excluded channels, previews and replaced or unresolved participants.
  Verify recipients, deliveries and provider attempts, including zero.
- Exercise the journeys in Playwright at 320, 390 and desktop widths in
  both directions, including read failure and role loss. Use provider
  fixtures and run `pnpm test:docker` before pushing runtime changes.

## 11. Scope limits

Strict send deadlines, multiple follow-ups per line and scheduled bulk
work are outside v1. Never turn “the next time this happens” into a
recurring rule or timed start.

The [Jobs contract](jobs-contract.md), [Jobs upgrade](jobs-upgrade.md),
[authoring](jobs-authoring.md), [feature builds](feature-builds.md),
[voice agents](voice-agents.md) and [outbound calls](voice-agents-outbound.md)
remain the detailed contracts outside these amendments. Update them, the
agent guides and Architecture as each PR lands.
