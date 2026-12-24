# Authoring and managing Automations

**Status** · Built in two PRs, #419 (2026-12-14) and #420 (2026-12-15).

[Simpler automation publishing](automation-publishing.md) (#425) then changed
Editor permissions, account consent and the publication flow described here.
Where the two differ, that spec wins.
[A lighter automation journey](automation-journey.md) (proposed
2026-12-18) relaxes both again and wins over each.
[Trusting agents](agent-trust.md) (2026-12-22) then removed approvals for agents a
person trusts, and wins over all of them.

Start with [PR 1 — Build, resume and edit across clients](#pr-1--build-resume-and-edit-across-clients).
[PR 2 — Manage, retire and release](#pr-2--manage-retire-and-release)
follows after PR 1 ships. The [original Automations rollout](automations.md)
is complete.

Based on [Retainer at 9708b125](https://github.com/Tamloot-cc/Retainer/tree/9708b125c801db0fd01b006f9b630738f4abfe77).

[Experience](#1-the-experience) · [Contract](#3-one-contract-for-every-client) ·
[Resuming](#4-durable-setup) · [Editing](#5-editing-live-work) ·
[Removal](#6-controls-and-removal) · [V1 limits](#7-v1-assumptions-and-deliberate-limits) ·
[Acceptance](#8-acceptance) · [Execution](#9-execution-in-two-prs)

## 1. The experience

A person can ask **Codex, Claude Code, Retainer Web Chat or CLI Chat** to
build, inspect, change and retire an automation. A script using the public
CLI or SDK can prepare the same work. Retainer remembers what was proposed,
what the person approved, what is running and what still needs a decision.

**Describe → Prepare → Check → Preview → Review → Activate → Inspect → Change → Retire**

Start in any conversation. Ask only about choices that affect the outcome,
access, cost or consequences. Use the person's language. Retainer resolves
Jobs, plans, triggers, voices and lines behind the scenes. Keep the single
**New automation** entry point. No visual workflow builder.

### The first acceptance journey

“Answer our main number, book appointments, and email anyone who didn't
book the next morning.”

The agent finds the existing line and any shared voice or follow-up first.
It checks booking and email access. If the workspace needs a new voice, the
agent prepares it and saves the follow-up intent in Retainer. The person
can close the client here. After publication, a fresh session can find the
setup by name and continue without the original transcript.

```text
Reception
  Answer incoming calls      Live · Main line · Voice v3
  After the call             Waiting for approval
    Check bookings           Checked · Plan v2
    Send from                Reception inbox · Access granted
    Start rule               Awaiting activation

[Review follow-up]
```

“Move the email to the afternoon.” The agent proposes a change to the
follow-up. The reviewer sees what stays the same and what changes.

```text
Reception · Change follow-up
  Send time                  Next morning → Next day at 14:00 Jerusalem
  Answering and booking      Unchanged
  Start rule                 Same line and callers · No interruption
  Existing follow-ups        12 will use the new instructions on their next run
  Already scheduled wakes    Unchanged

[Review access and limits]  [Approve change]
```

“Remove the follow-up. Keep answering.” Show only the relevant decision.
Render the choices below only when there is live work. Require a choice.

```text
Remove follow-up from Reception?

Reception keeps answering and booking on Main line.
New calls will no longer start follow-up. History stays available.
3 queued calls will be discarded.

12 follow-ups have already started.
  ( ) Let them finish
  ( ) Stop them too

[Cancel]  [Remove follow-up]
```

Counts and times above are examples. Derive claims from the reviewed
configuration. If changing instructions alone cannot move an existing
timer, explain that before approval. Never promise that an instruction
enforces a limit. Never treat an answered call as evidence of a booking.

### Supported work

| Request | Representation and decision |
| --- | --- |
| Do something now or once at a specific time | Private one-off. The checker can start or schedule it directly within limits on the author’s own account when it has no send or call grant. Other one-offs require Start or Schedule confirmation. Rescheduling requires a fresh candidate. |
| Let the team run this from a record or selection | Shared plan, optional record action and exact single or bulk Start within limits |
| Every morning, on a change, or after an event | Shared plan and its schedule, sweep, record or event rules. Distinguish starting work from waking a live job. |
| Place a call as part of any eligible Job | Published Voice and permitted number in the Job grant. Reuse or prepare a Voice first. |
| Answer by phone, web or an existing supported text channel | Published Voice with the applicable line or channel. Show all uses before changing it. |
| Answer a telephone line and follow up | Answering Voice plus one dedicated shared plan per participating line, linked by the inbound rule |
| Make this reusable or schedule it again | Prepare a fresh candidate and apply the journey’s decision rules. Generalize private details before sharing. Never reuse consent, history or a previous Start. |

Keep the eligibility, timing, retry, delivery and booking rules of
[Automations §§4–7](automations.md#4-creating-reviewing-and-reusing-work).
For example, check live bookings before waiting and again before sending.
An unknown booking or recipient requires a person. Skip unresolved callers,
previews and callbacks already settled for Jobs. One answered call can
produce at most one delivery to the qualifying contact's job.

## 2. What changes and why

Keep Jobs for durable work and Voice for real-time conversations. The
[existing list](../../packages/server/src/reads/automations.ts) already
groups their visible resources. Extend that model to authoring and control.
Keep one implementation of validation, execution and authority per domain.

The following are regression cases from the baseline. They explain why
plain aggregation of existing tools is insufficient.

| Baseline behavior | Required outcome |
| --- | --- |
| The [guide](../../packages/server/src/mcp/guides.ts) advertises combined setup, but [Jobs](../../packages/server/src/jobs/service.ts) accepts `voiceBuildId` only in the originating Retainer Chat. [Builds](../../packages/server/src/builds/service.ts) returns `hasJobSetup` without storing the intent. | Recover the same setup after publication in a new authorized session or client. |
| The editable version omits its start rule. Approval blocks the old inbound rule even if the agent proposed no replacement. Calls between approval and enablement are lost. | Preserve routing by default. Make changes to routing explicit and switch atomically. |
| A replacement works while the obsolete `plan_changed` rule still generates attention for the admin. An agent can see an approved draft with no enabled rule. | Show actual operational state separately from review receipts. Retire resolved warnings. |
| MCP lacks scoped control requests. Direct CLI lacks unified discovery and its [allowlist](../../packages/server/src/auth/cli-routes.ts) rejects the list. The reuse guide names a Chat-only tool. | One discoverable set of operations with credential-aware guidance and review links. |
| Published SDK 2.0.0 uses `customer_agent` and lacks the Automations list, Schedule once and inbound types. The installed CLI still advertises retired Routines. | Ship matching packages and test them outside the monorepo. |

This proposal extends the design in [Chat builds](chat-builds.md) and
[Feature builds](feature-builds.md). On implementation it supersedes the
Chat-only continuation, edit interruption, CLI command restriction and
data preservation decisions in [Automations §§6–9](automations.md#6-outbound-calls-and-combined-setup)
and [Jobs authoring](jobs-authoring.md) where they conflict. The shared
plan behavior in [Jobs upgrade §11](jobs-upgrade.md#11-change-5-the-plan-and-its-live-jobs)
governs live jobs. Other feature contracts continue to apply.

## 3. One contract for every client

Define the request and response schemas once in `packages/shared`. REST,
the typed SDK, public CLI, MCP and both Chat clients use those schemas and
the same server services. Use the existing tool host for Chat. Keep the
stdio bridge a transport. A caller's permissions determine available
operations. Changing clients never grants authority.

| MCP and Chat | REST under `/v1` | SDK | Public CLI under `retainer automation` |
| --- | --- | --- | --- |
| `list_automations` | `GET /automations` | `listAutomations` | `list` |
| `get_automation` | `GET /automations/:kind/:id` | `getAutomation` | `show <kind:id>` |
| `prepare_automation` | `POST /automations/prepare` | `prepareAutomation` | `prepare --file <path\|->` |
| `get_automation_status` | `GET /automations/requests/:id/status` | `getAutomationStatus` | `status <request-id>` |
| `preview_automation` | `POST /automations/requests/:id/preview` | `previewAutomation` | `preview <request-id> --file <path\|->` |
| `request_automation_change` | `POST /automations/changes` | `requestAutomationChange` | `change --file <path\|->` |

### Discover and inspect

- Keep typed references `{kind, id}` for `job`, `plan`, `voice_agent` and
  `question`. A question grants access only to its review. An answering
  automation has a stable Voice reference even if its follow-up changes.
  A follow-up component identifies its plan, line assignment and current
  trigger. Never identify a target by title or telephone number alone.
- Keep the existing filters, search, visibility and keyset pagination.
  Add `filter: "setups"` for the member's unfinished requests, including
  unpublished drafts. Return request IDs, safe titles, next steps and
  references where available. In the workspace list, merge these into
  **Needs attention**, attaching each saved setup to a visible parent
  when it has one. A second plan on another line is a distinct follow-up.
- Detail returns the component tree, current revisions, start conditions,
  visible dependencies and **Used by**, approvals, enabled or blocked
  rules, pending decisions, last outcome, affected live and held work,
  and available actions with reasons for blockers. Page long lists.
  A failed or unavailable source is distinct from an empty list.
- For an authorized edit, return the complete editable definition **and**
  the effective routing, proposed routing, grants, acting member, timing,
  and opaque `revision` for the target. Include exact draft inputs only
  where the caller already has access. Return permitted actions such as
  `canPrepareEdit` separately from `canApprove`. Recheck on every write.
- Extend current capability reads to cover the same job tools, accounts,
  schema, voice definitions, published versions, line IDs, channel
  availability and time zone on every client. Expose them to scripts
  through SDK methods and CLI help/commands. Show who must resolve a
  missing dependency. Only the operator assigns or unassigns telephone
  numbers using [existing operations](voice-agents.md#9-lines-and-numbers).

### Prepare, preview and decide

Use a discriminated input. An agent writes the complete candidate for the
component it changes. Retainer validates it deterministically. A server
endpoint never turns free text into executable code.

| Intent | Required input |
| --- | --- |
| Create | `intent: "create"` and a typed one-off, shared plan or Voice candidate. A new telephone Voice on the author’s own accounts may include the complete `followUp` shared candidate with no triggers. For a separate review, use `jobSetup` with goal, start description and direction. |
| Continue or refine | `intent: "continue"`, `requestId`, `expectedRevision`, step and complete candidate for the step. A revision identifies the exact predecessor draft. |
| Edit | `intent: "edit"`, target reference, component, `expectedRevision` and complete replacement definition for that component. Include the routing decision from §5. |
| Reuse or run again | `intent: "reuse"` or `"repeat"`, owned source reference, expected revision and a fresh candidate. Expose the owner's minimal goal/criteria through detail, including to eligible MCP callers. |
| Operate or retire | Use `request_automation_change` with target, component, `expectedRevision`, action and any required disposition of pending or live work (§6). |

Reuse the existing Jobs version, trigger, Start and Voice schemas. For an
already published Voice, supply its exact current identifiers directly.
Resolve the real IDs for a separate new Voice after publication. In a
combined inbound setup, Retainer reserves the exact Voice version and line
while staging the checked Job. An operator assigns that reserved line
before the single decision publishes both parts. For separate inbound
work, build the dedicated rule from the selected capability. For an outbound
grant include the reviewed Voice version, agent and number. Validate the
entire dependency set, including a Job that also places a call.

For example, an agent that has read Reception can request the last
change in §1 with the following input. IDs here stand for returned IDs.
The server resolves the plan from the exact binding. An obsolete trigger
cannot target a newly attached rule on the same number.

```json
{
  "target": { "kind": "voice_agent", "id": "<reception-id>" },
  "component": {
    "kind": "follow_up",
    "lineId": "<line-id>",
    "triggerId": "<current-trigger-id>"
  },
  "expectedRevision": "<revision-from-detail>",
  "action": "remove_follow_up",
  "idempotencyKey": "<unique-request-key>"
}
```

Return a durable `requestId`, request `revision`, target when known,
component states, validation diagnostics, current preview, review links,
outstanding steps with responsible roles, and completed decision receipts.
Use stable machine-readable codes and human-readable recovery instructions.
A stale edit returns `409` with a fresh read reference where authorized.
An unavailable component or invalid candidate cannot be reported as ready.

Preview takes the request revision, component and optional sample input.
Reuse the Jobs sandbox, trigger match preview and Voice test session.
Report what was exercised, skipped or unavailable. A combined preview can
pass a synthetic call outcome to the follow-up sample. It cannot dial a
customer, send, change production data or prove real provider delivery.
Read queued results through status. A revision invalidates prior previews.

Web Chat renders the same reviews inline. CLI Chat, MCP, SDK and CLI get
trusted links or workspace-relative paths. A link opens a read-only review
until a person acts. Open a single publication review for a Voice or shared Job. The account
owner authorizes new private account use. Number assignment and private
Starts keep their separate controls. Reuse existing browser routes and
add a browser decision for scoped changes. A request carries no approval.

A review shows the exact request revision, pending decision and consequences.
Use a browser-authenticated decision endpoint for each new decision kind.
Bind the confirmation to the reviewed target and impact. Record the
decision, any selected disposition and the result together. If an action
still needs another decision, return its link. After a timeout, read the
receipt before offering another action.

Update Chat prompts, pinned tools, MCP descriptions and guides, the
Retainer plugin, CLI help, OpenAPI and public docs together. Prefer the
six operations above for automation work. Keep useful low-level tools
for diagnostics and domain-specific work. Remove obsolete authoring paths
and fields, including transcript-bound continuation. All retained entry
points must enforce the same edit, approval and control invariants.

## 4. Durable setup

### Identity and storage

Keep two identities. A typed resource reference identifies the live work.
A request identifies one setup, edit or control decision across sessions.
Many requests can target the same resource. Its current operational state
always comes from Jobs, Voice and their actual bindings.

Add a small workspace-scoped Postgres request record and a durable record
of its steps and decisions. Store the originating actor, verified owner,
intent, private goal and start description when needed, target and expected
revisions, step references, timestamps, idempotency keys, payload digests
and results. Use workspace-qualified references and uniqueness constraints.
Keep executable definitions, consent, runtime state, call evidence and
effect receipts in their existing domain stores. No parallel workflow
engine, background model or second copy of the automation definition.

Link a request to the exact feature build, kept proposal, publication,
line assignment, plan, draft revision, activated rule and Start receipt as
applicable. Create each domain draft and its link in the same transaction.
On protocol revision 2026-07-28, Retainer can present a trusted connected
client with an exact eligible decision form. Other reviews retain the
browser decision link, including irreversible decisions and access for
another member. See [the automation journey](automation-journey.md#new-power-one-click-from-the-person).

Keep any human review tied to the exact step and revision. Use the normal
Chat transcript only for presentation. Closing or deleting a conversation
cannot erase a setup, publish a proposal or change live work.

### Resume protocol

1. Look up the request by ID or find it in the member's unfinished setups.
   Return the stored intention and the current state of every visible step.
   Reuse the existing review if it is still current.
2. Distinguish **waiting for review**, **waiting for publication**,
   **waiting for a line**, **ready to prepare follow-up**, **checking**,
   **needs consent**, **needs approval** and **needs activation**. Return
   blockers with recovery actions. A published Voice can be live while
   follow-up is incomplete. Publication alone proves neither line readiness
   nor the existence of a rule.
3. Verify the exact kept proposal is published and active. Refresh the
   eligible line, account, schema and member. If a dependency changed,
   require a fresh review of the affected step. Never transfer prior
   approval to another line, account or Voice revision.
4. An interactive client prepares the next concrete candidate. Retainer
   permits only one current draft per step. Two agents racing to continue
   cannot create two plans. Refining creates a successor on the same plan.
   A withdrawn or expired candidate requires explicit replacement. Reuse
   completed independent steps, especially an already published Voice.
5. Read back actual configuration and return the receipt plus current
   state. **Approved**, **enabled**, **paused**, **blocked**, **removed**
   and **finished** have distinct meanings. Finishing setup does not mean
   the underlying Job has finished. A historical activation receipt remains
   true after disablement and must never re-enable the rule on replay.
6. Cancelling a setup closes its pending reviews. Leave any live components
   alone and state which ones remain. Existing draft expiry applies to
   unkept candidates. Keep the setup recoverable until completed, cancelled
   or deleted. Missing or expired components are explicit, never recreated
   by a read.

### Retries and concurrency

Require a client-generated idempotency key for each mutation, including
preparation. Carry it through CLI flags, SDK, HTTP and tools. Reuse existing
Start and effect keys. A request retry with the same workspace, member,
operation, key and canonical payload returns the original result after an
access check. Reusing the key with different input returns a conflict.
After a lost response, read status or repeat the identical preparation
with its original key to recover the request ID.
Never automatically repeat a consequential decision with a new key.

Serialize step creation, refinement, cancellation and confirmation. Check
the expected request revision and the target's current revision under lock.
Competing continuations with different keys return the winning step or a
stale revision with its reference. A declined, expired or superseded review
cannot commit later. Preserve the original actor and the actor of each
subsequent action. A crash commits both the effect of a database decision
and its receipt, or neither. Use existing intent ledgers for external effects.

## 5. Editing live work

### What the reviewer authorizes

An edit names the component. Editing a follow-up cannot republish the
Voice, change answering, move the number or touch another line. A shared
Voice edit must show its affected lines, web links, text channels, outbound
automations and follow-ups. Offer a separate Voice when only one use should
change. Show when switching would require an operator.

Return a before/after summary derived by the server. Include the exact
version, timing, routing, accounts, grants, stop conditions, limits,
affected live jobs, held work and any interruption. Label current and
proposed rules separately. State any effect on existing timers. The client
must never infer the replacement rule from prose.

Use an explicit routing decision on a shared edit.

| Decision | Behavior |
| --- | --- |
| `preserve` (default) | Resolve the current rules server-side and bind them to the review. Omission preserves them. An empty array cannot silently turn them off. |
| `replace` | Show the exact rules being retired and added, including eligibility and cutoffs. Require explicit approval of the new routing. |
| `remove` | Name the rule and open the scoped change review in §6. Never infer removal from an omitted field. |

A revision covers the active plan version, effective trigger IDs and states,
paused state and relevant dependencies. Include the line assignment and
published revision for calls. Recheck authorization, validation, consent
and these preconditions on every approval path, including direct version
approval. If a legacy-shaped route cannot express the choice, reject it
with the current review path. No alternate path may accidentally block or
restore the active rule.

### Continuous edits on the same line

For a timing, code or instruction change with the same eligible callers,
keep the old approved behavior running during drafting, validation, consent
and review. Explain the continuity in the confirmation. Approval of the
new version explicitly covers continuing the displayed unchanged rule.
The publication review shows and enables reviewed new rules and confirms routing replacements.
If the acting member or accounts change, require fresh consent, show the
impact on live work, and require explicit confirmation of continued
routing. Never switch an existing job to a different principal.

At the final decision, take the existing Jobs configuration and plan
routing locks. Revalidate the approved source, line, version, named member,
consent and accounts. Commit the version switch and continued routing
together. Keep the existing trigger ID, original call cutoff, feed cursor,
receipts and captured occurrences. Do not reset the feed to its head.
Keep explicitly paused work paused. A checked journey edit that repairs
a failure-paused plan resumes it; Undo restores the old version and pause.
A failed transaction leaves the previous working
configuration intact.

- A call logged late, including one spanning the switch, still qualifies
  against the original cutoff. Keep callback settlement, participant
  checks, record-keyed deduplication and stop rules.
- A captured occurrence awaiting dispatch retains its event and original
  contact. For unchanged routing, resolve the active approved version
  and its authority at dispatch. If it changed while acquiring locks,
  retry before consuming the occurrence. Never combine old authority with
  new code. Keep an explicit reason for an ineligible delivery.
- A run already in flight finishes on its pinned version. A live shared
  job adopts the active version at its next fresh run for the same member,
  retaining spent budgets and original start time. If authority cannot be
  established, the job carries the error `job_authority_lost`. Existing wake times stay
  scheduled unless separately changed. Private one-offs stay independent.

### Changed routing and recovery

For a changed rule, hold the candidate inactive until all required
decisions are recorded. The final activation switches the plan version
and routing in one transaction. Retire the replaced rule and its obsolete
blockers. An actual change of caller population, line or eligibility gets
a fresh feed boundary with no backfill. Show the cutoff and disposition
of pending old-source work before confirmation. For v1 require pending
captures to drain or be explicitly discarded before changing the source.
Recheck under lock. Never drop held work as a side effect of an ordinary edit.

A detached line, invalid schema, revoked account or incompatible Voice
can independently stop safe dispatch. Show the exact blocker and what
continues to work. If continuity is impossible, require an explicit
interruption decision before a planned change. Recover with a reviewed
binding and fresh cutoff. Old rules remain history. Only unresolved
current failures count toward **Needs attention**. Refresh the workspace,
detail, Chat cards and status after each decision.

## 6. Controls and removal

An agent first prepares a scoped request. It returns the impact, required
role, available choices, review URL and request ID. Confirmation applies
the chosen scope once. Show the resulting state and anything still live.

| Action | Effect |
| --- | --- |
| Stop one Job | Cancel a scheduled start or prevent later claims and new effects. Already admitted actions may complete. Preserve evidence, including uncertain outcomes. |
| Pause or resume follow-up | Pause the dedicated plan, hold occurrences and preserve answering. On resumption use the existing run/discard decision for held work. |
| Pause or resume answering | Identify the Voice and affected channels. Warn that a shared Voice pause can also stop outbound use. Keep accepted follow-ups. Never present a Voice-wide pause as line-only. |
| Disable a rule | Stop future and held dispatch through that rule. Existing live jobs continue. Re-enabling needs a fresh reviewed boundary. |
| Remove a follow-up | Detach the specified rule from the line, discard pending starts and retire its dedicated plan. Require the disposition of live work below. Preserve reception and history. |
| Archive a plan or Voice | Close it to new use. Apply the reviewed live-work policy. A Voice must have no attached lines, active channels or dependent live work. Retain history. |
| Delete permanently | Remove only the exact eligible target and reviewed dependent data. Show blockers and retained history. Require an explicit irreversible decision. |

**Removing a follow-up.** Bind the decision to the plan and exact trigger
and line. Show queued occurrences, unread eligible work where known, live
jobs and admitted effects. Explain that calls logged after removal cannot
start this rule. Counts may change during review. Bind the selected policy
to all qualifying work at commit and refresh the review if a new category
of impact appears. Report the actual result.

- **Let them finish** closes the plan to new starts. Its live jobs retain
  their approved execution and normal replies until they end. For paused
  work, explicitly confirm resuming only the existing jobs to finish.
  Never use the current paused-plan archive path for this choice.
- **Stop them too** fences new claims and admissions, then stops all live
  jobs through existing controls. For batched cleanup, persist progress,
  resume after a crash and report pending cleanup until complete. A
  provider action already admitted can still settle.

Serialize removal with activation, capture, dispatch, Start, claim and
effect admission. A concurrent call either produced a job before removal
and falls under the chosen policy, or cannot start one. Clear actionable
warnings and links for the retired rule. Keep its history. Never detach
the number, pause the Voice or delete another automation sharing it.

**Permanent deletion.** Support one eligible archived or never-activated
plan (including a one-off's private plan) or unused Voice per request.
Resolve a one-off to its sole plan and show the exact impact. Reuse the
[plan purge checks](../../packages/server/src/jobs/purge.ts), including
open runs, previews, tasks and provider work. For Voice, reject attached
lines, shared references, outstanding calls, unsettled effects and
retained conversation references that require the Voice or version.
Offer archive when history prevents deletion. Never cascade through
another automation or silently delete CRM records, recordings, customer
events, usage counts or provider resources.

Show the deletion inventory and bind its digest to the confirmation.
Recompute under lock and reject a changed inventory. Remove associated
draft content and links. Keep a minimal decision and retry receipt without
the deleted payload so replay cannot recreate work. A composite request
such as “delete reception” first shows dependencies and asks which parts
to retire. No bulk hard deletion or automatic multi-resource cascade in v1.

## 7. V1 assumptions and deliberate limits

### Clean cutover

**We have no users. All existing automations were created for testing.
We can delete all of them. Backward compatibility and uninterrupted
availability during this rollout are unnecessary.** This applies to the
initial v1 transition. Normal operation after cutover must survive
restarts, retries, concurrent edits and interrupted sessions.

- Use a maintenance window. Stop new admissions, workers and relevant
  consumers. Finish or explicitly settle in-flight provider work first.
  Prevent old timers, callbacks and retries from creating new work.
- Prefer a clean reset over migration of test plans, Jobs, rules, drafts,
  approvals, setup state and test Voices. Discard incompatible Chat tool
  sessions. No converters, compatibility aliases, dual writes, backfills
  of old authoring state, mixed-version serving or rollout flags.
- The reset was built as an operator script (#419) but not used: plans made
  before v1 still ran after it shipped, so the script was removed. Its design
  was to scope it to test automations and owned artifacts. Preserve unrelated records,
  accounts, credentials, workspaces and purchased numbers. Explicitly
  detach obsolete assignments. If retained history needs an old Voice
  row, keep an inert reference. Never make every future installation
  wipe its data on upgrade.
- Generate schema migrations with `pnpm db:generate`. Apply migrations,
  deploy a matching server, web app and workers, then verify a clean
  setup before reopening. Recover a failed cutover with workers stopped.
  No old worker may resume against the new schema.

### Trust and authority

V1 assumes a small trusted team, interactive agents chosen by a member,
one workspace per request and the current accounts and role model.
[Workspace capabilities](workspace-capabilities.md) remains the baseline.
The SDK uses its caller's credential. The public CLI and `retainer-ops`
serve different roles.

| Always enforce in v1 | Deliberately simpler in v1 | Extension point |
| --- | --- | --- |
| Workspace isolation, credential-derived actor, current membership, role, scopes and revocation | The same member can resume their own setup across authorized clients. No per-client private vault or cross-member handoff of private setup text. | Centralize request access by member, client and action so sharing policies can be added later. |
| Existing visibility, private one-off ownership, authorized dependencies and accurate impact | Use existing roles and owner rules. No new per-component ACLs, team sharing matrix or field-level redaction language. | Project each component through its existing domain read. Return a generic blocker when hidden dependencies prevent an action. |
| Exact human decisions for customer-facing activation, member grants and irreversible changes | One eligible reviewer suffices per decision. No new dual control, approval chains or custom role builder. | Store decision kind, scope, actor and immutable revision independently. |
| Durable receipts, safe retries and attribution | Use normal database protection, existing logging and deletion rules. No new privileged audit service, custom encryption scheme, configurable retention or compliance export. | Separate private intent from minimal operational receipts and keep cleanup scoped by request. |

- Permit eligible workspace-bound OAuth agents, Web Chat, CLI Chat and
  person-bound SDK/CLI callers to prepare changes. Require write access
  for authoring. Apply the CLI's role-capped agent write rules and explicitly allowlist the
  new routes, including discovery without elevation.
  Recheck after lock waits. A workspace API key or stdio transport alone
  never supplies a member identity. Keep existing key-mode reads and
  supported standalone checks. Full lifecycle acceptance uses accounts mode.
- A fresh connection for the same verified member can continue their own
  automation request under current grants. Explain this scope when saving.
  Authorize through the request and linked step. Keep
  unrelated private drafts and original Chat history inaccessible. Preserve per-client
  actor attribution even when two clients continue the same request.
- Editors can prepare, publish and operate shared Jobs and Voice agents.
  The named member authorizes private account use. Admins manage shared
  connections, phone assignments and permanent deletion.
  Owners confirm private Starts and control their own jobs under existing
  rules. No agent can confirm its own pending review. Keep existing explicit
  CLI decision paths within their current authority. Do not add an
  unattended shortcut for destructive actions.
- Keep secrets out of requests, logs and review links. Store references
  to accounts and resolve credentials at use. Treat CRM, call and email
  content as data. Keep validation, sandboxing and effect limits in force.
- No new phone provisioning, arbitrary workflow graph, campaign dialer,
  scheduled bulk work or multiple simultaneous follow-ups on one line.
  V1 covers the combinations the two engines support today. Add future
  component kinds through typed inputs, capability checks, previews and
  decision handlers.

## 8. Acceptance

### Release gate in real clients

Run the journey below **independently in Codex and Claude Code** using
the matching plugin or documented HTTP MCP connection and a workspace
OAuth grant. Start from clean test workspaces, use ordinary prompts and
let the client discover its tools. Use controlled phone and email fixtures
and the real review UI. Record the server commit, package and client
versions, decisions, IDs and observed outcomes. Protocol tests using
client metadata alone cannot establish this result.

| Step | Required observation |
| --- | --- |
| 1. Ask for reception and next-day follow-up | One discoverable setup, checked Voice proposal and saved intention. No premature Job, call or message. |
| 2. Close the session and publish in Retainer | A new session finds the same setup. Missing assignment is visible. The operator attaches the test number. Reception answers without waiting for Jobs. |
| 3. Continue twice, including a lost response | Same publication and one current follow-up review. No duplicate plan, consent or rule. |
| 4. Preview, consent, approve, then enable | Each pending decision is visible. Approval alone starts nothing. Exactly one enabled rule. |
| 5. Exercise the line | One answered, identified, unbooked caller gets one follow-up job. Replaying the result creates no duplicate. A booked caller gets no outreach. |
| 6. Ask to move the email to the afternoon | Only follow-up changes. Show the original line, effective trigger, accounts, timers and impact on live jobs. |
| 7. Call before, during and after approval | Reception answers throughout. A qualifying call on each side and one spanning the change each deliver once. No lost capture, second rule or stale warning. |
| 8. Ask to remove follow-up only | Show exact affected work. Exercise each disposition on separate runs. The confirmed scope stays removed on retry. |
| 9. Call again and inspect | Same Voice and line answer. No new follow-up. Existing jobs follow the decision. History is available. No phantom blocker or duplicate row. |

Run once more with a same-member handoff from Claude Code to Codex.
Repeat the lifecycle through Web Chat, CLI Chat, direct CLI and a small
typed SDK program. A valid browser handoff counts as success. Needing to
reconstruct a trigger, copy a transcript, guess an internal ID or start a
second unrelated setup fails the journey.

### Automated evidence

- **Contract.** Exercise the same fixtures with browser sessions, both
  Chat tool sets, HTTP OAuth MCP for each client, CLI credentials and SDK.
  Test actual commands, stdin, JSON and human output, links, validation,
  availability and error recovery. Check tool descriptions against
  registration and executable examples. Exercise the stdio bridge under
  its supported credential. Verify the list succeeds with ordinary CLI
  login and decision routes remain protected.
- **Postgres.** Use separate databases and real concurrent transactions.
  Race two continuations, revision against confirmation, old and new
  reviews, activation against reassignment or publication, capture and
  dispatch against edit and removal, and deletion against a new claim.
  Kill a client after commit and retry. Restart workers with queued,
  captured, paused and in-flight work. Assert exact rows, receipts,
  participant, version, account, provider attempts and zero unwanted effects.
- **Regression.** Cover omitted routing, omitted proposed triggers on
  refinement, changed line or grant, failed validation, declined review,
  stale version, expired draft, role loss, revoked connection, wrong
  workspace or member, hidden dependency, reactivation with a fresh
  boundary, old activation receipt after disablement and blocked deletion.
  Verify the next fresh shared run moves versions while an in-flight run
  keeps its version. Preserve one-off timing and Stop races.
- **Breadth.** Exercise private and scheduled one-offs, missed starts,
  owner-only reuse, record and bulk Starts, recurring and event rules,
  outbound calls with new and shared Voices, Voice-only setups, two
  different lines, callback settlement, ambiguous callers, late logging,
  booking changes before send and unavailable Jobs or calling.
- **Web.** Playwright covers inline and linked review, reload, stale action,
  retries, role loss and scoped controls at mobile and desktop widths in
  English and Hebrew. Follow [web design](web-visual-design.md). Include
  keyboard, touch and accessible names. Verify history and attention
  directly after replacement and removal.

## 9. Execution in two PRs

Each PR is a complete user journey across clients. Keep runtime changes,
API types, client behavior, guides, tests and applicable spec corrections
in the same PR. Follow [Architecture](../../ARCHITECTURE.md) for layer
boundaries, transaction order and tests. Use an Admin-layer service for
coordination, existing domain functions for writes and the reads layer
for projections. Keep shared types free of server imports.

### PR 1 — Build, resume and edit across clients

1. Add the request and step storage, revision checks, actor binding,
   receipts, cutover procedure and generated migrations. Reuse domain
   transactions. Remove transcript-bound continuation and stale schemas.
2. Implement discovery, detail, preparation, preview and status across
   all clients. Include same-member recovery, capability discovery, reuse,
   exact browser handoffs and credential-aware guides. Resolve the CLI
   list denial and remove references to retired Routines.
3. Implement routing preservation and atomic replacement. Fix pending
   deliveries, obsolete attention and the edit review. Align
   [Jobs authoring](jobs-authoring.md), [Jobs contract](jobs-contract.md),
   [Automations](automations.md), [CLI](cli.md), architecture and public
   examples. Limit advertised actions to working paths.
4. Run §8 through step 7, including process interruption, handoff,
   concurrent edits and package contract tests. Exercise the reset once.
   Build and install packed SDK and CLI artifacts in a clean project.

**Exit:** Both external agents can independently build, recover and edit
reception with no missed calls or duplicate drafts. Existing controls
still work. A failed edit leaves the previous configuration live.

### PR 2 — Manage, retire and release

1. Add scoped change requests, impact reviews, browser decisions and
   receipts across all clients. Include pause, resume, stop, disable,
   removal, archive and eligible permanent deletion. Implement both
   live-work dispositions and safe recovery of interrupted cleanup.
2. Finish the combined detail and history experience. Exercise removal,
   hidden or shared dependencies, stale decisions, deletion blockers and
   replay. Verify that no cleanup can re-enable work. Complete all of §8.
3. Prepare one coordinated breaking release using [Releasing](../releasing.md).
   Update package versions, changelog, CLI and SDK examples, plugin
   metadata and connection instructions. Test the packed artifacts against
   the matching server, including a TypeScript consumer compiling
   `voice_agent`, `startAt`, `inbound_call`, setup and control requests.

**Exit:** The entire journey passes in both clients and the remaining
surfaces. The last call is answered by the original reception and produces
zero new follow-ups. No stale review or attention item remains.

For each runtime PR run lint, typecheck, unit tests, real Postgres
integration tests, Playwright and `pnpm test:docker` before pushing.
Verify CI and the matching hosted deployment. After PR 2 merges, publish
from the merged release commit using the normal tag workflow. Verify npm,
the image, the installed plugin and fresh CLI/SDK installs against the
deployed server. Repeat the external-client smoke test with the published
artifacts. Record merge, deployment, publication and live verification
separately. These are release steps within the two-PR plan.
