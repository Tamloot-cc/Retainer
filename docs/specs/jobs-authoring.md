# Authoring Jobs in Chat, MCP, and CLI

**Status** — Built, 2026-12-09 (#354).

[Authoring and managing Automations](automation-authoring.md) (#419, #420) defines
a shared lifecycle across clients, including replacement of the Chat-only
continuation in §4 and explicit routing decisions for shared edits.

The [Automations workspace](automations.md) groups reusable plans and shows
one-time jobs directly. In Chat, **New automation** uses the shared authoring
guide. **Make reusable** opens a private conversation for the one-off's owner
and uses ordinary shared-plan review for the new draft.

## 1. Outcome

A workspace member can prepare or revise a one-off Job or a shared Job plan
from Retainer web Chat, a connected MCP agent, or the public `retainer` CLI.
Each surface uses the same Jobs service, version checks, sandbox validation,
and browser review. Chat renders the review inline. MCP and CLI link to the
same review. The person approves a shared version or starts a one-off in
Retainer with their browser credential.

This applies the [workspace capabilities policy](workspace-capabilities.md)
to Jobs authoring. The [Jobs contract](jobs-contract.md) governs execution,
live jobs, existing triggers, and bulk Starts. This proposal replaces the
web-chat-only preparation path for one-offs and adds shared plan preparation
to the CLI. Use Jobs plan versions for storage and the review conventions in
[Building with agents](feature-builds.md) for presentation.

| Step | Web Chat | MCP | CLI |
| --- | --- | --- | --- |
| Find the plan and read the version to edit | Agent tools. **Edit with the agent** opens Chat with the plan and its base version selected | Agent tools | Agent tools or `job-plan show <plan-id> --for-edit [--draft <draft-id>]` |
| Stage a new plan or revision | `prepare_job` | `prepare_job` | `prepare_job` in a new `agent chat`, or `job-plan prepare --file <path\|->` |
| Check validation or request a dry run | Agent tools and the inline card | Agent tools | Agent tools or `job-plan draft-status <draft-id>` and the existing preview commands |
| Review, approve, or start | Inline review card or its browser page | Browser review link | Browser review link |

## 2. Prepare the exact change

Use the existing `JobPlanVersionInput` for the complete candidate. Reuse
the Jobs guide and capability discovery on all three surfaces. A shared
plan edit starts by reading the current active version and its editable
definition. An authoring read takes `planId` and an optional `draftId` for
the exact pending draft. It returns the definition and current active version
ID only after the server verifies the caller may edit the target. General
plan reads use the existing visibility rules. An unresolved edit target
returns an error.

| Intent | Input beyond `kind` and the full `version` | Result |
| --- | --- | --- |
| Prepare a one-off | `input`, optional `focusRecordId`, and optional `startAt: { at, timeZone }` | A private plan with its first candidate, exact starting inputs and timing |
| Prepare a shared plan | Optional proposed `triggers` | A shared plan with its first pending version |
| Edit an existing shared plan | `target: { planId, expectedActiveVersionId }` and optional proposed `triggers` | A pending version on the same plan. The expected active version is `null` when the plan has none |
| Refine a draft before approval or Start | `revisesDraftId` and the complete revised payload, including any shared edit target | A new candidate on the same plan. The previous draft becomes superseded |

For a scheduled one-off, default to the workspace `timeZone` from Jobs
capabilities. Resolve ambiguities with the person, including which
occurrence they mean during a repeated hour. Supply a future ISO timestamp
whose explicit offset matches the zone. Keep timing outside the executable
input. Omit `startAt` for Now. Shared plans use their own start rules.

On a follow-up, check the exact draft's status before preparing a revision.
Carry over the stored `startAt` from status when refining a scheduled draft
unless the person changes the time or chooses Now.
For an already approved shared version, read the current active version and
prepare an edit. For a one-off that already started, a new Start is a separate
request. Approval of a shared edit applies to future Starts. A run in
flight keeps its version. Live shared jobs adopt the active version at
their next fresh run under the [Jobs upgrade rules](jobs-upgrade.md#111-live-jobs-follow-the-active-version).

Check the edit target while staging. At approval, the service compares the
current active version to the candidate's stored base, including an explicit
`null` base. Apply this check through both the draft review and the existing
plan approval route. Return `stale_version` if the base changed and ask the
author to read it again. Versions created by older paths without a stored
base use the existing approval precondition.

Separate pending proposals may coexist. A refinement keeps its predecessor's
kind and plan. To revise a stale shared draft, read the active version again
and supply it as the new base. Serialize refinement with approval and Start
under the plan locks. Reject replacement after approval, Start, or
supersession. If the predecessor was superseded, return the successor's
reference when the caller is authorized to read it. Reject approval or Start
of a superseded version through either a review or a direct route. Preserve
committed receipts when requests are replayed.

## 3. One stored draft and browser review

Create the candidate version and its review reference in one transaction.
Store the review's workspace, preparing actor, verified member, plan and
version IDs, and any base version or predecessor. Store the exact one-off
focus, input, timing and stable Start request ID, or the proposed shared triggers.
Store the definition once on the version. Chat history and the URL carry the
reference. Derive identity from the credential and use the existing workspace
and version deletion rules for the review, including private starting input.

Return `{ draftId, planId, versionId, validation, reviewPath, reviewUrl? }`.
Use `/app/w/<workspace-slug>/jobs/drafts/<draft-id>` and the server's trusted
public origin for an absolute URL. Use only the workspace and opaque draft ID
in the path. Following a link signs the person in if needed and opens the
review. Reloading a card or link only reads review data and validation
status.

Reuse the background Jobs validator. Report `pending`, `valid`, or `invalid`
for the exact candidate and include bounded diagnostics on failure. Show a
distinct review state when a draft is superseded, withdrawn, approved, or
started. An agent can present a pending review with that status. It can say
the plan is ready only after validation passes. Automatic validation compiles the plan. For requests prepared through the
[automation journey](automation-journey.md), it also applies eligible
changes and starts eligible private one-offs in the same transaction.
The saved draft identifies the OAuth client or CLI login that admitted it
so the checker can recheck that connection before applying. A dry run is a separate request against the exact version
and sample, using the existing sandbox preview with its effect reporting and
limits. Keep reports private to their requesting member and recheck version
access when polling.

The card and page show the name as the title with the description under it,
then the goal as the instructions, completion criteria, exact version, plan
code, limits, an Access list (permissions and the mailbox each send uses), and
acting member and account where applicable.
For a one-off, show the focus, starting inputs and timing. A scheduled
review shows the reviewed zone, the scheduled date and the exact closing
time of the one-hour first-run window. Calls and sends can occur later.
When a Start decision is required, use the existing browser-only Start
preparation and proof with the stored request ID. The
server rechecks the reviewed version, input, focus, timing, account binding and
browser credential at confirmation. Record the resulting job ID against the
exact draft in the Start transaction. Any current authorized browser session
of the owner can see that the draft started and open the job. Receipt replay
still requires the browser credential that approved Start.

Stop cancels a scheduled job. After cancellation or a missed start,
**Schedule again** opens Chat for a fresh one-off candidate. Keep the earlier
job and its history. See [Schedule once](automations.md#5-once-at-a-particular-time).

For a shared plan, show the version being edited, existing triggers, and
any proposed additions separately. Collect account consent from the named
member when required. The admin approves the exact reviewed version against
its stored base. Adding a proposed trigger remains an explicit browser
decision after approval, tied to the approved version. Record each proposal's
result in the transaction that creates its trigger, so a retry returns the
same trigger. Reopening the review shows additions already applied and
offers only the remaining ones. Use the existing trigger controls to disable
an enabled trigger.

## 4. Credentials and interfaces

- Authoring is available when Jobs is enabled for the workspace. Web Chat
  uses the live member and pinned interactive turn. OAuth MCP uses
  the connected member, a grant bound to the workspace with write access for
  preparation, and the member's current role. Direct CLI and CLI chat use the
  first-party workspace login and existing elevation for preparation and dry
  runs. Recheck applicable grants, membership, role, and elevation under the
  domain locks before a mutation.
- Editors and admins can prepare their own one-offs and propose a new shared
  plan. The proposer can refine their initial shared draft before its first
  approval. An admin is required to edit an existing shared plan or approve
  a version. A browser review of a one-off is bound to its owner. Shared
  review permits the proposer to inspect their own draft, a browser admin to
  review and approve, and any named member to inspect the details needed for
  their consent. Derive each browser action's authority from the reviewing
  person's current credential.
- Agent and CLI status lookups are scoped to their authorized drafts and
  return only the status, diagnostics, and review reference. Apply the same
  workspace and credential checks to revision and preview. Authorize draft
  actions through a verified member credential and restrict OAuth access to
  drafts created by that member through the same app. Extend the existing
  Jobs preview admission so the preparing member can dry-run their own
  validated one-off or shared draft before browser approval or Start. Admit
  web Chat through its live interactive turn, direct CLI and CLI Chat through
  the member's elevated login, and MCP through the same live OAuth app grant
  used to prepare the draft. This also extends the existing CLI preview
  command to the member's own unapproved shared version. Keep browser
  approval, consent, activation, and Start on their browser-authorized routes.
- Pin the same authoring tools on new eligible web and CLI chats and expose
  them to eligible MCP connections. The set is `list_job_plans`,
  `get_job_plan`, `get_job_plan_for_edit`, `get_job_capabilities`,
  `prepare_job`, `get_job_draft_status`, `preview_job_plan`, and
  `get_job_preview`. Eligible chats belong to signed-in workspace members in
  accounts mode where Jobs is enabled. CLI chats require a first-party login
  bound to that member. Keep earlier chats' pinned tool sets. Add the exact
  authoring read over REST at `GET /v1/job-plans/:planId/authoring` with an
  optional `draftId` query parameter. Expose the same prepare and status
  service to the SDK and CLI through `POST /v1/job-drafts` and
  `GET /v1/job-drafts/:draftId`. Use
  `GET /v1/job-drafts/:draftId/review` for the browser-authorized draft read.
  Scope a supplied preparation idempotency key to the workspace and stable
  preparing identity, such as the OAuth app and member. An identical retry
  returns the original reference. Reusing the key with a changed payload
  returns a conflict.
- Support current pinned transcripts and MCP payloads during rollout.
  Continue rendering earlier inline cards and accepting the existing shared
  `planId` input as a compatibility path. New agents and CLI use the explicit
  edit target and revision check. Support exact version references in old
  status calls and use the draft ID for new calls. CLI text and JSON output
  include the review reference even when validation is still pending.

### Combined calling setup

Use [automation authoring](automation-authoring.md) for durable setup in
any supported client. For inbound after-call work on the author’s own
accounts, `prepare_automation` saves the full `followUp` candidate alongside
the Voice. Retainer reserves a version and line, checks the Job, then the
person enables both with one decision after the operator assigns that line.
For outbound or another owner’s account, `jobSetup` retains the separate
review flow.

An edit preserves current routing when routing is omitted. Submit
`routing: { kind: "replace", triggers, pending }` to change the start
rules. Pending work drains by default. An explicitly requested discard
still requires confirmation. Review the new version first. Activation switches it and the proposed rules atomically.

## 5. Acceptance

1. From each surface, stage a one-off for a record, revise it, validate it,
   and dry-run the revision. Open its review as the member and confirm it
   twice. Exactly one Job starts with the reviewed version and input. A new
   browser session for the owner shows that the draft started. Verify that
   an older card rejects Start after revision.
2. From each surface, including both new CLI Chat and CLI commands, find an
   existing shared plan, read its editable version, stage a revision, and
   dry-run the validated candidate before browser approval. Also propose a
   new shared plan. Verify that an admin sees the same candidate in the
   browser and that required consent comes from the named member. Approving
   the candidate applies to future Starts and live jobs use their pinned
   versions. Enabling proposed triggers requires its own decision, with
   duplicate requests returning the existing trigger.
3. Use real Postgres to race prepare retries, revisions, approval, and Start.
   Competing refinements of the same predecessor yield one successor. Check
   that a newer active version blocks approval of an older candidate through
   both approval routes. Check expired CLI elevation, downgraded roles,
   revoked OAuth grants, another OAuth app, and incorrect workspace or owner.
   Verify that failed writes roll back the review and candidate together and
   that opening a review is read-only.
4. Verify that older Jobs chat cards and existing bulk
   review links still open. Publish and verify the CLI command surface before
   calling terminal authoring available to users. Update the CLI, SDK, MCP,
   and REST references along with implementation.
