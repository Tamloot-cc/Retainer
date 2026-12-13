# Automations

**Status** · Proposed, 13 December 2026. Based on Retainer
[`637d7e8d`](https://github.com/Tamloot-cc/Retainer/tree/637d7e8de9b1056fa2c5afa869a3ea42e597f34f).
The behavior described from §3 onward is the proposed contract. None of it
requires converting existing jobs or republishing a voice agent.

[Workspace](#3-the-workspace) · [Authoring](#4-creating-reviewing-and-reusing-work) ·
[Scheduling](#5-once-at-a-particular-time) · [Outbound calls](#6-outbound-calls-and-combined-setup) ·
[Inbound follow-up](#7-incoming-calls-with-follow-up) · [Interfaces](#8-read-model-and-interfaces) ·
[Delivery](#9-delivery-and-rollback) · [Acceptance](#10-acceptance-and-verification)

## 1. The decision

Give people **Automations** in the workspace and **New automation** in
that page. A person describes work. Retainer figures out whether to do it
once, save it for reuse, answer a line, or combine those capabilities.
Only ask about choices that change what will happen.

| What I ask for | What I see | What Retainer keeps |
| --- | --- | --- |
| “Call Dana tomorrow at ten to book a consultation.” | Call Dana · Tomorrow at 10:00 | A private plan, one scheduled job, a reference to an approved caller |
| “Let the team do that from any contact.” | Book a consultation · From a contact | A new shared plan with a record action |
| “Do that for every new lead.” | New lead follow-up · When a lead is created | A shared plan, a trigger, a job per lead |
| “Answer our main number and book appointments.” | Reception · Incoming calls | A published voice agent and its line |
| “If they leave without booking, follow up tomorrow.” | Reception · Incoming calls and follow-up | The same agent, with a linked shared plan for the follow-up |

Three questions govern the design.

1. **What did I delegate?** One request, a reusable instruction, or ongoing responsibility for a line.
2. **What needs me?** A decision, missing access, a failed attempt, or a paused automation.
3. **What happened to Dana?** A history of the work and its result, including the call.

A user never has to choose an engine or draw a workflow. Preserve the
difference between authorizing work for Dana and authorizing it for future
customers. Keep live conversations in the voice service. Keep durable work
in Jobs. Use the existing entities as the source of truth. There is no new
universal automation table, scheduler, permission system or interpreter.

### Scope

Ship the unified workspace, start once at a specified time, **Make reusable**,
and authoring for calls and subsequent work. Preserve all current entry
points and data. The narrow new inbound rule covers answered telephone
calls with a known contact. Existing text, web, preview, missed-call and
general event behavior continues. This proposal adds no campaign dialer,
provider, enforced calling hours, visual builder or universal activity feed.

## 2. Research and constraints

### What the product does today

| Evidence on main | Consequence |
| --- | --- |
| [Jobs list](../../packages/web/src/routes/jobs/list.tsx) reads shared plans, live jobs with hidden parents and one-offs separately. Each shared row requests counts and stuck jobs. [Jobs reads](../../packages/server/src/reads/jobs.ts) apply different visibility rules to definitions and work. | A flat client merge breaks pagination and can lose a person's work. A shared name grants no access to another member's jobs. |
| [Job drafts and Start](../../packages/server/src/jobs/service.ts) already prepare both kinds. [Database constraints](../../packages/server/src/db/schema.ts) enforce one job per one-off plan for its lifetime. [The engine](../../packages/server/src/job-runtime/engine.ts) moves shared jobs to newly approved versions between runs. | One-off work already has a plan. Frequency, reusability and authorization are different decisions. A manual shared plan can have zero triggers. |
| [Inbox delivery](../../packages/server/src/job-runtime/delivery.ts) can advance the next run immediately. A [timer](jobs.md#7-the-timer-a-job-schedules-its-own-next-look) is a deadline to look again. | A timer alone cannot promise “no earlier than ten.” A cron rule would also introduce repeat and disable races. |
| [Outbound admission](../../packages/server/src/voice-agents/outbound.ts) uses the agent's active version and the approved number. [Call settlement](../../packages/server/src/job-runtime/calls.ts) routes results and callbacks. [Integration cases](../../packages/server/test/api/job-calls.test.ts) include an uncertain dial, concurrent callbacks and Stop. | Reuse this implementation. A call can finish while its job sleeps. An independent inbound call needs no job at all. |
| [Event logging](../../packages/server/src/memory/customer-event.ts) distinguishes participants from records touched during a call. [Feed processing](../../packages/server/src/jobs/sources.ts) skips settled calls. [Generic event routing](../../packages/server/src/job-runtime/events.ts) may wake multiple jobs before checking start triggers. | An event type alone cannot identify the answering agent or the person to follow up with. Select the participant before any wake or start. |
| [Chat tools](../../packages/server/src/agent-sessions/tools.ts), [feature builds](../../packages/server/src/builds/service.ts), [voice proposals](../../packages/server/src/voice-agents/service.ts) and [Jobs authoring](jobs-authoring.md) have separate review and credential rules. [The CLI](../../packages/cli/src/index.ts) has additional elevated controls. | One conversation can prepare both parts. A kept voice proposal still needs publication. Never infer approval from the other part. |

Where design documents and code differ, use the linked implementation as
the baseline. In particular, [outbound calls](voice-agents-outbound.md) and
cross-surface Jobs drafting postdate the outstanding-work list in
[Jobs §17](jobs.md#17-where-the-code-differs-from-the-first-design).
The two runtimes, lock order and server layers are described in
[Architecture](../../ARCHITECTURE.md). This is source and documentation
research. It establishes neither deployment status nor user preferences
measured in production.

### What other products teach us

| Primary source | Evidence and design choice |
| --- | --- |
| [HubSpot workflow enrollment](https://knowledge.hubspot.com/workflows/manually-enroll-objects-into-workflows) | A workflow can accept a person manually or through criteria. Put the start method in the description. Keep approval for future people explicit. |
| [Airtable automation history](https://support.airtable.com/articles/3669392397-Getting-started-with-Airtable-automations) and [n8n executions](https://docs.n8n.io/workflows/executions/all-executions/) | Airtable distinguishes run and revision history. n8n lets people find executions across workflows by status. Keep activity inside the automation and surface exceptions across the workspace. |
| [EventBridge schedule types](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html) and [Temporal missed schedules](https://docs.temporal.io/references/service-metrics#schedule_missed_catchup_window) | One-time scheduling has a date and zone. Recovery after an outage needs a policy of its own. Resolve the instant at review and show how late work may start. |
| [ElevenLabs post-call events](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks) | The speaking agent and an individual conversation have separate identities. A finished conversation and a failed connection convey different evidence. Route follow-up from the recorded outcome. |

These are design precedents. Retainer needs no new external service.
The proposed labels and late-start window should be tested during rollout.

## 3. The workspace

Replace the two sidebar links with **Automations** at `/automations`
inside the current workspace. Keep search aliases for Jobs, Plans and Voice
agents. Keep direct detail URLs and the public call URL intact.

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

Use the existing list, status and breadcrumb components. A row opens the
work directly. A secondary line says when it starts or what it is waiting
for. Show the next meaningful date in workspace time. Include the original
zone if different. Display a result only when the stored outcome supports
it. Never infer “Confirmed” from an answered call.

### What gets a row

- **Once** opens the job, with instructions, record, next step, decision,
  activity and result. Never show its private plan as another row. Pending
  one-off reviews stay in Chat and their review link until accepted.
- **Reusable** opens the existing plan with its instructions, start methods,
  activity and settings. Show the matching record and next action for work
  needing attention. Expand or open to see all permitted jobs. A 5,000-person
  campaign occupies one row. Keep the existing manual, record and bulk
  starts, trigger preview, sweeps, held work, version review and limits.
- **Incoming calls** opens the agent with its greeting, lines, test controls,
  publication history, conversations and any linked follow-up (§7). Preserve
  web links and text channels. Label an outbound-only agent **Available for
  calls**. Publishing alone makes no claim that a number answers.
- A reusable caller may serve many automations. Keep it discoverable once
  in the list. Link to it from callers and show **Used by** with visible
  dependencies only. Never copy its definition into each job.
- If a visible live job's parent is hidden, give it an individual row.
  If its parent is archived and still has visible live work, keep that work
  reachable in All and Active. Show **Archived · work continues** when
  the parent is visible. Never expose a hidden parent through a link.
- Shared drafts and kept voice proposals follow existing visibility.
  Show **Draft** or **Awaiting publication** when there is no active version.
  A pending edit leaves the live status visible. Unkept builds and private
  reviews retain their original access and lifetime.

### Filters and attention

**All** includes accessible definitions and individual work as above.
**Active** includes scheduled, running, waiting and actionable work, plus
enabled standing automations and live lines. A manual-only definition at
rest is **Ready** in All. **Completed** shows terminal individual work,
including accessible shared executions, most recent end first. Show Done,
Stopped or Expired and the outcome. A standing plan never becomes Done
because one job finished. Keep conversation history under its agent.

**Needs attention** includes a question assigned to me, a visible stuck job,
an unresolved external action needing my decision, a blocked trigger, a
failure pause, a missed start, or a review I can act on. Group by visible
parent, with direct links to the relevant item. Preserve the separate Review
inbox. Being someone's question recipient grants access to the question
under its existing rules, never to the whole job. If only the question is
visible, link directly to Review with its allowed fields. Intentional pause
alone is neutral. Order attention first in All, then ongoing work, then idle
and historical items. A paused parent can still have in-flight work.

Use visible buttons with explicit scope, such as **Stop this job**, **Pause
follow-up** and **Pause voice agent**. Explain when pausing an agent
also prevents outbound calls. Show affected
lines, active work and other uses the viewer may see. Explain what happens
to pending and in-flight work. Never offer one ambiguous Pause or Retry for
a combined automation. Keep distinct confirmations for retrying an
uncertain effect, stopping all work and discarding held starts.

### Mobile, accessibility and failure

At 320 and 390 CSS pixels stack title, status and description. Keep the
primary action and filters reachable by touch. Use full action names,
keyboard focus, tooltips for icons, direction isolation for numbers and
mixed-language names, and logical CSS for RTL. Keep the URL's filter and
the list's scroll position on Back. Test Hebrew and English. Follow
[web design](web-visual-design.md).

If Jobs is disabled, retain voice management. If calling is unavailable,
retain Jobs and any permitted voice history, and say what is unavailable.
If Chat is unavailable, keep inspection and authorized controls usable.
Distinguish no work, no matches, missing permissions, partial results,
loading, stale data and failure. Never replace a failed read with an empty
state. Retain successful sections, allow retry of failed reads, and clear
sensitive cached content on definitive access loss or identity change.

## 4. Creating, reviewing and reusing work

### One start in Chat

**New automation** opens `/chat?new=automation`. Suggested prompts include
“Follow up with someone”, “When a lead arrives…” and “Answer our phone”.
The existing job and voice chat starts keep their hints. A record action
still supplies its record. The user can correct the agent in plain language.

1. Read available capabilities and the relevant guides. Resolve records,
   connected accounts, published callers, numbers, schema and time zone.
   Prefer a suitable approved automation or caller already in the workspace.
   Never silently edit an agent that other work depends on.
2. Establish the goal, who is affected, when to act, when to stop, whose
   account to use and what the automation may do. Ask only for material
   ambiguities. “Follow up until Dana answers” is one request even if it
   takes several attempts. “Every Monday” needs continuing authorization.
3. Show one plain-language summary above the existing review controls. Use
   the name as title and keep the complete goal as instructions. Include
   concrete targets, time, channels, acting member, accounts, permissions,
   effective limits, stop conditions and any unresolved dependency. Keep
   exact code, versions and technical diagnostics available on expansion.
4. Validate the precise candidate. A dry run states where simulation stops.
   A voice preview exercises a simulated conversation. Neither test dials a
   customer, writes a booking or proves the other part works.
5. Follow the saved review across reloads. A link or card opening is a read.
   Show pending, invalid, superseded, expired, approved and live states
   accurately. After an ambiguous response, refresh the receipt before
   offering another action. Never automatically retry a consequential write.

Example review for a one-time request, using a proposed one-hour start window.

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

Only show a claim like “one attempt” if the reviewed limits and plan
support it. Distinguish restrictions enforced by Retainer from instructions
given to an agent. A focus record alone does not restrict all plan reads
to that record. Show the actual grant, including broader object access.

### Decisions and authority

| Decision | Person and effect |
| --- | --- |
| Start or schedule once | The owning editor/admin confirms exact input, focus, version, timing and accounts through the signed Start flow. One durable request. |
| Save for the team | An eligible author prepares a shared candidate. An admin approves a version. Show how many live jobs would adopt an edit on their next run. |
| Act on a member's behalf | The named member consents to the version and its accounts. Keep the existing consent requirements and revocation checks. |
| Enable a start rule | An admin enables the specific reviewed trigger after prerequisites. Show a sample and scope where supported. Approval alone starts nothing on a new plan. Existing enabled triggers on an edited plan remain visible. |
| Publish or change a voice agent | Keep the proposal, then require the existing admin decision. Disclose affected lines, outbound use, actions, recording settings and account consent. Assigning a line remains a distinct decision. |
| Start an approved record action | Keep current member checks and the exact single or bulk review. Do not make every record start a new definition. |

Keep existing access for each operation. Agents can prepare and explain.
The combined review adds no permission to decide. Preserve the CLI's
existing authorized controls, including elevated exact-version approval.
One-off Start continues to require the owner's browser session. Derive the
Actor from the credential. Recheck membership, scopes, account generations,
consent, revision and live availability inside the relevant operation.
The most permissive part of a combined request never authorizes the rest.

### Make reusable

Offer this on an owned, started one-off, including a finished one, while
the member can read it and propose shared work. Open a new conversation
with the source job ID and version. Read only the authorized instructions,
criteria and capability names. Start with a new, blank shared draft. Ask
what varies and suggest a manual record action unless the request names
a recurring rule.

For “Call Dana tomorrow” suggest “Call the selected contact”. Replace the
fixed target with a focus, remove the date and personal context, and show
what the team will see. Do not clone code, inputs, transcripts, notes,
receipts, account bindings, grants, consent, timers or prior actions. The
source may contain personal data even in its title or goal. Present the
generalized text to the owner privately **before** creating a shared
candidate. A newly generated plan must resolve fresh permissions, validate
and go through ordinary shared approval. Never carry over another person's
consent. Cancel leaves the original intact. Saving cannot repeat the call.

Use existing `prepare_job` with `kind: shared`, no edit target and the
normal draft idempotency key. A retry reopens the same proposal. The
original runs and history remain private under their existing rules.
“Do this again for Dana” creates a fresh one-off review instead.

## 5. Once, at a particular time

### Contract

“Now” remains the default. “Once at…” adds a constraint on the first
execution of a one-off. The job exists as soon as its owner schedules it.
A subsequent reply, note or timer can never cause an early call. Later
visits use the normal inbox and timer. Recurring schedules, sweeps and
reusable manual starts retain their current meanings.

Add an optional `startAt` to the one-off authoring input, prepared Start,
Start confirmation and review response. Example for Jerusalem in winter.

```json
{
  "startAt": {
    "at": "2026-12-14T10:00:00+02:00",
    "timeZone": "Asia/Jerusalem"
  }
}
```

- Resolve natural language in the workspace zone unless the person specifies
  one. Ask when the date or zone is ambiguous. Require an ISO instant
  with explicit offset and a valid IANA zone. Verify the wall time and
  offset agree. Reject nonexistent local times. For a repeated hour ask
  which occurrence, then show its offset. Retain the reviewed instant and
  zone across workspace changes. Render the actual date on review.
- Require a future instant both on preparation and on new confirmation.
  Return a stale-time conflict if it passed. Check for a prior receipt
  **first** on replay under the original identity, even after the deadline.
  Changing time requires a new review. Omission means Now only on an
  unscheduled draft. Reject omitted or changed schedule data on confirmation
  of a scheduled draft, including from old clients. Require an explicit
  schedule acknowledgment in the signed confirmation, distinct from
  blindly echoing the server's prepared input.
- In v1 the proposed window for the first lease is
  `[at, at + 60 minutes)`. Show the exact closing time. This protects
  against an unexpected overnight start after downtime. It is a start
  window, with no guarantee of an exact dial time. Ordinary run limits,
  retry rules and the plan's instructions govern subsequent effects. If a
  strict send deadline is essential, explain this limitation before review.
- The owner can **Cancel scheduled job** with the existing Stop path. Offer
  **Schedule again** as a fresh review after cancellation or a missed start.
  No in-place retiming or automatic catch-up. A stopped request cannot
  authorize a second job even with a new delivery key.

### Storage and processing

Persist the normalized instant and zone on `job_drafts`, then on `jobs`
with a fixed `start_before` calculated at approval. Add nullable, paired,
one-off-only fields. Preserve the original request timestamp in
`started_at`. Use the first run's claim for “Began work”. Set
`expires_at = scheduled instant + maxDays × 24h`. Waiting before the
requested time consumes no run, send or execution day. Existing rows with
null fields keep their behavior.

1. Extend prepare hashing, draft reconstruction, revision comparisons,
   Start proof, request hash and receipt replay with the same canonical
   timing data. Preserve old hashes when absent. The server derives the
   window and signs it in the review. No schedule fields in executable
   user input. Keep the unique one-off index and current routing locks.
2. In the Start transaction create one job in `waiting`, one Start inbox
   entry and its receipt. Clamp `next_run_at` to the approved instant. Set urgent priority no earlier than that instant.
   Derive **Scheduled** while live, before the instant, with zero runs.
   At the instant show **Queued** until the first claim. No new job state.
3. Clamp every ready-time write before the first run, including
   `appendJobInbox`, retries and administrative paths. Preserve pending
   notes. Apply the lower bound in candidate selection **and** after the
   job row lock in `claimOne`, using database time. Never claim a run
   merely to wait. Keep due-work discovery indexed, without busy polling.
4. At claim recheck authority and normal stop rules. A missed window with
   zero runs becomes terminal `expired` with reason `missed_start` and
   **Needs attention**. No final run or side effect. Also handle this in
   expiry processing before normal final-run logic, including stuck jobs
   and a workspace down past `expires_at`. Include the deadline in
   discovery and sweep selection even when no job is claimable. Once a
   lease was issued, reuse normal fenced recovery, never another Start.
   Closing a missed job removes it from due work. Let its owner dismiss
   the attention item or open a fresh review. Persist an optional
   `missed_start_acknowledged_at` on that job through an owner-only,
   idempotent acknowledgment. Preserve the Expired result in history.
5. Serialize cancellation with claim and effect admission. If Stop wins,
   no claim. If claim wins, show current progress and normal Stop behavior.
   A submitted external action may already have happened. Keep any evidence
   or Unknown outcome and never promise cancellation of a delivered effect.
   Apply existing focus merge, deletion, opt-out and loss-of-access rules.

A one-time request can also mean “the next time this happens”. That needs
a consumed event subscription with different authorization and expiry.
Do not translate it into a recurring rule or claim this time-based feature
supports it.

## 6. Outbound calls and combined setup

A call is already a job action. Reuse `retainer.calls.place`, job intent
slots and the existing delivery. The plan names a published agent with an
outbound greeting and a permitted workspace number. That number may be
answered by another agent. The job controls the person, timing, purpose,
send budget and subsequent work. The voice agent controls how to talk,
its scoped reads, booking and other real-time actions. The two grants do
not combine. The conversation pins the version active at admission.

```text
Job requests call → conversation and intent commit → provider accepts
Job waits            voice agent speaks and can book during the call
Job wakes once    ← outcome, summary and event reference when available
```

Provider acceptance means placed. Only the result establishes whether a
person answered. An uncertain dial waits for evidence or explicit approval
of another attempt. Keep current voicemail, capacity, cooldown, callback,
hang-up and failure handling. A booked appointment must never be booked
again by the follow-up. Check live records before the next action. If a
requested fallback such as WhatsApp lacks a granted send tool, disclose
the gap and ask for a supported alternative.

### When the caller or receptionist still needs to be built

Prepare both parts in the same conversation. Avoid authorizing a job
against an invented agent ID. Use a staged review with the following
states visible to the requesting member.

| State | Available action |
| --- | --- |
| Voice draft and proposed work | Test the voice draft, review the proposed job instructions and refine either part |
| Proposal kept | Open the specific voice proposal for admin publication |
| Published | Resolve the real agent, number or line, then prepare the exact job and validate it |
| Job ready | Review and Start once, or approve the reusable plan, obtain consent and enable the rule |
| Partially active | Show exactly which line or job works and the missing step. Resume there |
| Ready | Show the active components, links and evidence of their last use |

For a new caller, include the intended job's **goal and start description**
in the originating private conversation or the caller's local drafting
context. Prepare the voice definition with `prepare_build`. Do not put
private job inputs into a workspace voice proposal. Until publication show
“Follow-up proposed · waiting for a published agent”. The job text is a
proposal, with no executable job draft yet. For a ready caller skip directly
to `prepare_job`. This keeps one creation experience without a second
copy of executable code or a cross-service transaction.

A reload renders setup from the saved Chat turn and its build reference.
Setup progress belongs to the originating session. Revising a pending
voice build follows its series and invalidates the pending dependency
reference. After the job exists use its exact draft ID for further edits.

**Continue setup** resumes the originating chat when authorized. Use the
exact build ID, check the kept receipt, resolve its saved agent and proposal
revision, then verify that proposal's published version is still current.
Refresh capabilities and ask the agent to prepare the dependent job in a
new interactive turn. MCP and direct CLI callers retain their own context
and use the same references. If context is gone, start from the published
agent and request missing instructions. Never imply that an unsaved goal
is recoverable. Never run a background model on publication.

If a different proposal won, the line changed, the trigger target moved
or an account became unavailable, show what changed and require a refreshed
review. Recheck the reviewed dependency at initial activation. Preserve the
existing policy for subsequent outbound calls, which use the active agent
version. Surface downstream effects before republishing. A failed second
step leaves the first intact. A new line may already answer while follow-up
is pending. Existing agents continue serving other work. Never roll back a
publication, detach a line or enable a trigger on the user's behalf.

## 7. Incoming calls with follow-up

### Product behavior

“Answer our main number. If the caller didn't book, check tomorrow and
offer a time by email.” The line answers immediately, even when all job
workers are busy. Booking happens during the conversation. After an eligible
call, the plan checks booking records. If already booked, finish. If clearly
unbooked, wait until tomorrow, recheck the current record, stop conditions
and contact method, then act within the approved grant. If the evidence is
incomplete or a booking action is uncertain, ask a person. A summary alone
cannot establish that a booking failed. If no reliable booking read is
available, the builder must propose manual review or ask for access.

Show **After the call** on the agent detail with the linked plan's status,
instructions, applicable line, owner of the acting account, last outcome
and link to accessible work. The plan retains its own controls and URL.
After enabling, nest this dedicated plan under the visible agent in All
and Active. Propagate visible attention to the parent. Before enabling,
after disabling or when the parent is inaccessible, show the accessible
plan separately. Do not fold ordinary plans that merely use a caller.

### Trigger and eligibility

Add one typed trigger source. The following uses symbolic IDs for clarity.

```json
{
  "mode": "start",
  "keyMode": "record",
  "source": {
    "kind": "inbound_call",
    "agentId": "<voice agent UUID>",
    "lineId": "<phone line UUID>",
    "objectTypeId": "<voice event type UUID>",
    "focus": { "objectTypeId": "<workspace contact type UUID>" }
  }
}
```

Use actual workspace IDs from capabilities. A line ID is a particular
assignment. Reassigning the number cannot transfer approval. In v1, allow
one enabled follow-up per line, on a dedicated shared plan with no other
enabled triggers or record button. A plan can have only one such enabled
line. Block conflicting changes from either direction, including later plan
edits. Enforce under the configuration lock and with partial uniqueness on
enabled bindings. Do not silently replace an existing follow-up. Show
current use and offer to edit it. General event rules in **other** plans
remain independent. Warn an authorized admin about overlapping broad event
rules on the same event type before enabling. Never silently disable them.

Validate the active published agent and telephone assignment, event object,
workspace contact binding, schema, plan accepting empty input, approved
version and named member's consent. Check the line's assignment again
under lock at enablement. Show “After an answered call on Main line, for
one identified contact”. Preview with a synthetic eligible example and
explicit excluded cases. A count of matching contacts today cannot predict
calls tomorrow. Activation records the current feed position. No backfill.

### Routing contract

Keep call completion's transaction and lock order. Do not run plan code
from a telephony callback. Use the existing change feed and occurrence
dispatcher with a separate predicate for `inbound_call`.

1. **Settle the originating job first.** Outbound results and inbound
   callbacks delivered to an existing job retain `settled_for_jobs`.
   They bypass all event starts and wakes. A callback to a live job can
   reach it even when a different agent answers. An unclaimed inbound
   call follows the rules below. Never match an ended job by number alone.
2. **Pick the exact conversation.** Consume only a newly logged event
   after activation, from the same workspace, joined by event ID to the
   non-preview conversation. Require the configured agent and line, a
   telephone assignment, inbound voice, `answered` outcome, matching
   event type, and no previous settlement for Jobs. Reject text, browser
   and test calls, missed, abandoned or failed calls, outbound calls and
   unrelated events. No start while logging failed. A log retry can qualify
   once only if the call itself began after activation. Check the stored
   conversation start against the trigger's creation time as well as the
   feed position. Missing evidence fails closed. [Recording processing](../../packages/server/src/recordings/customer-call.ts)
   can log the event later than hang-up. Test both that path and direct
   logging. Do not add a second producer at hang-up.
3. **Pick the person before routing.** Require exactly one resolved customer
   participant of the bound contact type on the event at logging. Use the
   participant chosen by the voice logger, including a newly created
   contact, and verify it against the original event change and conversation
   scope. Save the logger's resolved inbound contact ID, or null, on the
   conversation with the event in the same transaction. Use a tenant-qualified
   reference and clear it on erasure. A null snapshot stays ineligible even
   if someone later links the event. Exclude `about` links, appointments
   and every other record the agent touched. Follow authorized merges to one live public survivor.
   Never re-match by phone or infer identity from a transcript. Missing,
   changed, ambiguous, deleted or private participants produce no outreach.
   Show the reason on the conversation to authorized viewers.
4. **Capture once.** Under the existing plan routing lock, check the
   configuration and cause/depth limits. Reuse the feed receipt keyed by
   workspace, plan, source and event position. Atomically capture at most
   one occurrence for the selected focus, trigger, approved version and
   event. Advance the cursor in the same transaction. Do not call the
   generic multi-recipient wake path for this trigger. Do not set the
   global settled bit for a follow-up, which would alter other plans.
5. **Dispatch once.** Reuse the record-keyed occurrence path and lock
   order. Recheck that the same trigger is enabled, its line still belongs
   to that agent and the event and participant remain valid. Ignore a
   stale capture with a recorded reason. Start one job or append one
   delivery containing the event ID to the existing live job for that
   plan and contact. Apply the existing cap, stop rules, authority,
   consent, version movement and execution checks. Treat both the original
   and subsequent deliveries as `start` entries carrying `triggerId`,
   `focusRecordId` and `eventId`, as in today's record-keyed dispatcher.
   A second distinct call can update the same live job. It cannot duplicate
   the original event.
   Read event content only through current job permissions.

A paused follow-up holds occurrences under current resume/discard rules.
Disabling prevents any further dispatch from its captures, including held
work. Existing live jobs continue unless stopped. Pausing the voice agent
prevents new calls under current rules. It does not cancel already accepted
follow-up work. A detached line, schema change or incompatible publication
blocks new starts and surfaces a reason. A compatible publication keeps the
link. Re-enabling after a binding change requires review and a fresh feed
boundary. On cursor expiry surface the existing recovery decision. Never
silently replay historical calls.

For diagnostics, add a nullable decision code to the delivery receipt.
Keep its existing result job reference. Link an inbound occurrence to its
feed receipt and use the dispatch receipt for the resulting job. Decision
codes include `participant_unresolved`, `line_changed` and `stop_matched`.
Keep the phone outcome, routing decision and eventual job outcome separate.

## 8. Read model and interfaces

### One list with server-side pagination

Add an authenticated workspace `GET /v1/automations` and SDK
`listAutomations`. Use the established workspace selection, read scope,
page limits and error envelope. Query fields are `filter` (all, attention,
active, completed), optional `q`, `channel=voice`, `limit` and opaque `cursor`.
The voice filter selects agent rows, including outbound-only agents.
Use a bounded, case-insensitive literal search over visible titles, permitted
record labels and descriptions. Escape wildcard characters. Exclude code,
transcripts, phone numbers and private inputs from search.

Illustrative response for a confirmed one-time job.

```json
{
  "items": [
    {
      "ref": { "kind": "job", "id": "<job UUID>" },
      "name": "Call Dana",
      "when": { "kind": "once", "at": "2026-12-14T08:00:00Z", "timeZone": "Asia/Jerusalem" },
      "state": "scheduled",
      "attention": [],
      "startBefore": "2026-12-14T09:00:00Z"
    }
  ],
  "nextCursor": null,
  "unavailable": []
}
```

- Return a discriminated reference (`job`, `plan`, `voice_agent` or
  directly actionable `question`), title, optional description, structured
  start summary, state, visible attention reasons and authorized links.
  Render localized labels in the client. Missing counts mean unavailable.
  For multiple triggers show the first and “+ N more” with full detail on
  open. Return authorized counts in batches. No per-row network requests.
- Apply the existing reads' workspace, role, principal, draft and statistics
  predicates **before** projecting, grouping, counting, searching or
  ordering. Use the Jobs admin/owner check for full statistics. Otherwise
  show only visible individual exceptions without global totals. Exclude
  inaccessible parents, private previews, deleted event content and any
  identifiers a deep link would not authorize. A voice reviewer cannot
  infer another person's private job from usage counts or search order.
- Use bounded queries in one consistent read snapshot. Union permitted
  candidates, group, filter and sort, then fetch one extra row. Default
  order uses attention bucket, activity bucket, descending last visible
  change, kind and ID. Completed uses end time, kind and ID. Use keyset
  pagination with the full sort tuple and bind the cursor to the workspace,
  viewer, normalized query, filter and available sources. Reject a mismatch.
  Refresh from page one on changes. Deduplicate by typed reference across
  pages. As with other live lists, changes can reorder rows between requests.
- Handle optional engine unavailability explicitly. If a source fails
  independently, roll back its read to a savepoint, keep permitted results
  from the other source, mark `unavailable`, and disable joins to the
  missing source. Fall back to independent rows for visible work. Retry
  from the first page on recovery. On overall authorization failure return
  no data. On overall database failure show the retry state. Never present
  partial totals as complete or a partial page as the empty workspace.
- Keep the existing resource detail reads and writes. Backwards-compatible
  list aliases open Automations, with the old voice listing reachable by
  an optional voice filter. Preserve `/jobs/:jobId`, `/jobs/plans/:planId`,
  draft and version query links, review links, chat references, record
  actions and `/voice-agents/:id`. Resolve specific routes before list
  redirects. Back links return to the originating filter.

### Authoring surfaces

| Surface | Contract |
| --- | --- |
| Web and CLI Chat | Pin eligible Jobs and build tools for new sessions. Add the shared automation guide and examples. Web renders cards, CLI Chat supplies review URLs. Older sessions keep pinned tools and can open a new conversation if needed. |
| MCP | Add read-only `list_automations` for callers permitted to read the relevant sources. Retain `get_job_capabilities`, `prepare_job`, `get_job_draft_status`, preview tools, `get_voice_agent_capabilities`, `check_voice_agent`, `get_voice_agent`, `prepare_build` and `get_build_status`. Maintain OAuth app and member ownership checks. |
| CLI | Add `retainer automations` with list filters and JSON output. Use existing `job-plan prepare`, `job-plan draft-status`, `build prepare` and `build status`. Preserve exact-version and elevated operations, web handoffs and existing exit behavior. |
| REST and SDK | Extend strict shared draft, review, start and source types, validators and capability responses together. Expose eligible agent, active version, phone line, event and contact IDs, without leaking unrelated numbers. Support idempotent retry of preparation. Keep existing Jobs, build and voice resources stable. |

Expose explicit capabilities for scheduled starts, inbound follow-up and
the unified list. Teach the guide to check availability on each workspace.
Add the reviewed voice version to new dependent reviews and verify it
under the existing activation locks. For voice builds expose the kept
proposal's publication state and version to the authorized preparer on
status refresh. A deleted or inaccessible target yields no dependency
details. No general-purpose new mutation tool. No access expansion for
staff, link holders, API keys, agents, app installations or job runs.

Map invalid input to existing validation errors with field paths. Stale
schedule, changed binding, conflicting line and stale draft are conflicts
with a specific recovery action. Use existing forbidden and hidden-resource
responses. Old callers that omit optional fields retain current behavior.
A client without support for a new draft must request a compatible review
surface. Never strip an unknown restriction and proceed.

### Implementation boundaries

- Put shared wire types in `packages/shared`. Use the existing SDK, CLI,
  MCP registration and Chat guides. Keep MIT packages independent of
  server code. Use the existing [web components](../../packages/web/src/routes/agent/automation.tsx).
- Implement authorized projections in `reads`, mounted through the API
  even when Jobs is disabled. Reuse or extract read predicates at that
  layer. Pass availability in from the interface. The `reads` layer
  cannot import `jobs` or `voice-agents`.
- Keep review and source configuration in `jobs`, readiness and claim
  checks in `job-runtime`, and voice admission in `voice-agents`. Preserve
  conversation-before-job locking and the existing record/plan lock order.
  No synchronous call from the voice stream into a job worker.
- Update trigger validation, draft serialization, database mode checks,
  filters, feed scans, blocked-trigger handling, discovery and UI together.
  Give `inbound_call` its own discriminator so legacy event matching cannot
  treat it as an unrestricted event. Explicitly branch in occurrence
  dispatch. The existing generic filter fallback is insufficient.
- Use tenant keys, RLS, existing purge rules and bounded diagnostics.
  Generate schema migrations with `pnpm db:generate --name <name>`. Never
  edit generated SQL. Follow the repository's migration path for updated
  discovery functions and grants. Verify the actual installed
  `retainer_jobs_due` definition, including detection of missed starts and
  pending inbound feeds. No scan of every workspace on each worker tick.

## 9. Delivery and rollback

Deliver each increment independently. The first gives the main UX benefit
without a data migration. Ship API support before the clients that use it.
Keep capability checks independent so a disabled phone service never
disables scheduling.

| Phase | Ship together | Exit evidence |
| --- | --- | --- |
| 1. Workspace | Read projection, navigation, filters, shared Chat start, old links, CLI and MCP reads | Compare visible IDs and decisions to the old screens under each role. Explain every grouping difference. No writes or worker changes. |
| 2. Reuse | Private generalization, shared review and record actions | An owner turns a completed task into reusable work without exposing the original or running it again. |
| 3. Schedule once | Draft, signed timing, storage, discovery, claims, expiry, cancellation and clients | No early lease across all delivery paths. A missed start never executes. |
| 4. Voice setup | Existing-caller flow, dependent review, publication status, usage links and resume | One request can set up an outbound caller and a job. Partial progress survives reload without a duplicate proposal or call. |
| 5. Inbound follow-up | New source, binding checks, feed, grouping, traces, activation and controls | One eligible conversation reaches one record job. Callback and replay cases pass. |

Keep old IDs, drafts, actor attribution, deep links, recordings, timelines,
approval receipts, consent, version pins, trigger positions and pending
work. No generated historical follow-ups, synthetic job per call, automatic
re-approvals or migration of old one-offs to shared authority.

**Mixed versions.** Deploy nullable storage first. Update API, worker,
discovery SQL and all writers of ready times before advertising the new
capabilities. Drain old workers and outstanding old invocations before the
first restricted write. Test both hosted and Compose paths. An old worker
can advance a start or skip a new routing predicate. A feature flag on the
web alone cannot prevent this. Pin the minimum compatible worker version
in the deployment runbook once the first new row exists.

**Rollback.** Restore previous navigation independently. Disable new
creation first. Keep compatible reads, cancellation, review and workers
for accepted work. If processing is unsafe, hold affected starts and feed
dispatch, expose the pause and retain cursors and receipts. Never run an
old engine against outstanding scheduled work or unprocessed new
occurrences. Resume with compatible code and apply missed-start policy.
No destructive down migration. An already placed call still settles and
the voice service continues to answer unaffected lines.

**Observability.** Record list latency, query count and partial results,
draft and approval funnel by start method, scheduled-to-first-claim delay,
missed starts, blocked dependencies, callback deliveries, follow-up
captures, skips by bounded reason, duplicates suppressed and feed lag.
Use low-cardinality labels. Never send instructions, names, phone numbers,
audio, transcripts or raw identifiers to analytics. Audit actual mutations
with the existing actor and resource references. Keep operator diagnostics
separate from customer-readable history.

**Product validation.** Before removing old navigation for everyone, ask
people to schedule Dana, locate a stuck lead among many, make a task
reusable, and pause tomorrow's follow-ups while keeping the phone live.
Observe whether they can predict who will be contacted and which work
will continue without an explanation of plans. Compare task completion,
time to find exceptions, abandoned reviews and wrong-scope actions with
the current UI. Treat any mistaken activation or disclosure as a blocker.
Validate the proposed one-hour window with real scheduling scenarios.

## 10. Acceptance and verification

### User journeys

| Given | When | Required result |
| --- | --- | --- |
| An editor, an approved caller and Dana | “Call Dana tomorrow at ten” | One review with date, zone, latest start, agent, number and limits. One scheduled row. No call before ten. A reload opens the same work. |
| A finished one-off | The owner chooses Make reusable | The owner sees a generalized draft first. After approval a teammate can start it on another contact. Dana's job and history stay unchanged. |
| A shared manual plan with no triggers | A member starts it once | It stays reusable. No trigger or private copy is created. |
| A recurring rule and 5,000 historical jobs | Two visible jobs get stuck | One parent row highlights the exceptions, direct links work, Completed pages through permitted history, and query count stays bounded. |
| A receptionist with no Jobs capability | A call arrives | The call and existing conversation history work. No follow-up capability is advertised. |
| A new receptionist and follow-up requested together | Publication succeeds and plan review fails | The screen says what is live. The author can continue from the saved proposal without publishing again. No follow-up runs. |
| A caller books on the phone | The result is dispatched twice | The existing appointment is respected. No second booking or redundant outreach. |
| A caller has no unique participant | The event mentions multiple contacts and appointments | No automatic outreach. Only authorized viewers see the skipped reason. |
| A customer calls back after a job dialed | A different agent answers on that number | Existing callback routing wins. No second follow-up from that event. |
| A paused follow-up and a live line | Another eligible person calls | Reception still answers. Held follow-up is visible and subject to the existing resume/discard decision. |

### Engineering evidence per affected phase

- **Unit and contract tests.** Cover classification, filter membership,
  sorting, redaction, offset validation, DST gaps and folds, old request
  hashes, schedule proof tampering, trigger schema, dependency status,
  CLI text/JSON and MCP tool schemas. Pin older Chat sessions in tests.
- **Real Postgres.** Exercise RLS and application visibility as admin,
  editor, viewer, owner, other principal, named member, OAuth app, CLI
  and restricted credential. Test search and counts for leaks, deletion,
  merged/private records, hidden parents, unavailable sources, empty and
  paginated results. Compare query plans on large mixed workspaces. Check
  RLS, indexes, privileges, cleanup and worker discovery after upgrade
  from a populated previous schema.
- **Competing transactions.** Race two confirmations with matching and
  mismatched keys, Start versus revision, note versus scheduled claim,
  cancel versus claim or dial, two workers at the deadline, revoked authority
  versus first action and a crash after commit. Assert one job, no early
  run, no final run for missed starts and no duplicate external intent.
- **Voice and event integration.** Race line reassignment with enablement,
  two enables on one line, publication with approval, feed replay with
  pruning, two calls from one person, job closure with callback, logging
  retry and trigger disable with dispatch. Cover held work, an old event
  logged late, compatible and incompatible edits, uncertain booking, no
  answer, voicemail, Stop, unrelated event types, private previews,
  browser/text calls and a missing participant. Assert receipts, focus,
  number of inbox deliveries and provider attempts, including zero.
- **Lifecycle model.** Extend the existing [Jobs model](../tla/jobs/README.md)
  for first-claim bounds, missed-start expiry and stop races. Check that
  removing the lower bound or allowing a final run after a missed start
  yields counterexamples. Keep the existing lifecycle invariants.
- **Web and accessibility.** Exercise the built app with Playwright and
  Postgres at 320, 390 and desktop widths, both directions, keyboard and
  touch. Include a delayed source, partial failure, lost response, expired
  session, role downgrade, old URL, unavailable runtime and returning
  from review. Verify screenshots and focus after navigation.
- **Release checks.** Run the repository's type, lint, unit, integration,
  web and affected Compose suites. Run `pnpm test:docker` before pushing
  runtime changes. Test provider boundaries with controlled fixtures.
  A separately authorized live smoke check can verify answering, callback
  and one scheduled call to a designated test number. Record fixture,
  staging and live evidence separately.

## 11. Decisions to validate, and what stays out

The proposed defaults are a one-hour first-start window, one dedicated
follow-up per phone line, and private generalization before sharing. The
first two deliberately limit v1. A later need for “must send by”, several
rules on one line, a one-use event subscription or a scheduled bulk start
deserves its own explicit authorization and failure behavior. None should
be inferred from the number of previous executions.

Keep the existing [Jobs contract](jobs-contract.md), [Jobs upgrade](jobs-upgrade.md),
[authoring](jobs-authoring.md), [feature builds](feature-builds.md),
[voice agents](voice-agents.md) and [outbound calls](voice-agents-outbound.md)
as the detailed contracts outside these amendments. Update those documents,
the agent guides and Architecture as each phase lands. A future common
storage model needs evidence that it removes actual duplication without
weakening these guarantees.
