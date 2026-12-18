# Workspace capabilities across MCP, SDK, and CLI

> [Jobs](jobs.md) replaced Routines on December 13, 2026. Where this spec
> mentions routines, enrollments or their runner, those parts are gone.

Status: **built**, 2026-12-01 (#273).

## 1. Outcome

A person can read and work with Retainer's workspace data through MCP,
`@retainer/sdk`, or the public `retainer` CLI. Each surface offers a path
to the same workspace outcomes. The server decides which data and actions
the caller's credential can access. Interactive agents prepare changes that
need review. Authorized scripts can perform ordinary writes and explicitly
start already approved routine work.

The first release covers building views, dashboards, and routines and
starting enrollments and manual routine runs. Records, events, and memory
follow. The work uses the existing domain services and write rules.

[Authoring Jobs in Chat, MCP, and CLI](jobs-authoring.md) applies this
policy to one-off Jobs and shared Job plans.

## 2. Access policy

In accounts mode, effective access is the intersection of the caller's
current role, the credential's grants, the workspace binding, and the
operation's requirements. In key mode, use the existing workspace and
scope rules. Resolve the actor from the credential. Preserve assertion
precedence, source attribution, and audit history on every surface.

| Action | Workspace MCP | SDK and public CLI |
| --- | --- | --- |
| Read records, events, memory, schema, views, dashboards, routines, runs, and enrollments | Expose domain reads under the caller's current access | Expose the same domain reads |
| Write ordinary records, events, and facts | Direct tools with a write grant | Direct calls with write access. CLI data writes require workspace elevation |
| Create or update a view or dashboard | Prepare a draft for the person to keep in Retainer | Support the same prepared flow. Authorized scripts can also call the existing direct write APIs |
| Validate, preview, or propose a routine | Prepare a draft for review. Keep the existing explicit proposal tool | Support the same draft flow and direct proposal API. A proposal remains inactive until an admin approves it |
| Start an enrollment or run an approved manual routine | Prepare the exact action and return a browser confirmation link | Offer the same review link and an explicit execution path under the existing routine authorization rules |
| Delete or merge individual records | Preview the impact and link to confirmation of the exact operation | Preserve existing authorized APIs and give new CLI commands a preview and confirmation path |
| Bulk-delete records | Offer impact preview where readable | Require an explicit bulk-delete grant and the operation's confirmation. Define the grant and limits before implementing public bulk execution |

Standard workspace MCP does not register administrative decision tools.
This includes issuing or revoking credentials, changing membership or
ownership, deleting workspaces, approving schema changes or routine
versions, and granting extensions broader access. It can provide context
and links to the relevant review screens. Admin actions use the existing
person-bound SDK APIs and CLI approval rules where available. The CLI
continues to hand off routine approval and extension access changes to the
web app. A workspace admin role alone does not make an MCP grant or a
general-purpose bearer token eligible to perform a person-only action.

Database migrations, workspace purge, passkey recovery, and cross-workspace
operator tasks use `retainer-ops` or deployment tooling. The standard
workspace surfaces expose operational state the caller can see. Secret
values and service credentials remain subject to their own access rules.

### CLI identity and route access

Keep the default-deny method-and-path allowlist for CLI tokens. Add entries
for each workspace operation as it ships. Login alone enables reads.
Ordinary data mutations with CLI credentials require an active elevation
in the target workspace and the current role for the action. Recheck
elevation and membership in the mutation transaction, after waiting for
any domain locks. Data writes made with a CLI token, including CLI agent
chat writes, retain agent attribution. Existing person-attributed decision
routes keep their current rules. Browser confirmation derives its actor
from the browser credential.

Direct CLI routine execution must use the existing execution identity
checks. A CLI data token must not acquire a member's connected tool account
by using its login ID as a substitute for the required member identity.
When the caller cannot run with the approved connection, return the review
link if eligible or the domain error. A connected MCP app grants only the
workspace scopes explicitly delegated to it. Agent tasks, routine runners,
and extensions do not acquire these interactive preparation or confirmation
capabilities through their tool groups.

## 3. Prepared builds

Extend [Building with agents](feature-builds.md) to the SDK and CLI.
The existing contract owns feature definitions, revision checks, preview
behavior, expiry, and keep receipts. New surfaces call the same service.

- Add `POST /v1/builds` for preparation and
  `GET /v1/builds/:id/status` for the preparing caller's status lookup.
  Use the same typed definition and edit target as MCP `prepare_build`.
  Return the draft ID, expiry, check problems or warnings, and a trusted
  review URL, or a review path when no trusted origin is available.
  Status includes the existing keep receipt when the caller may see it.
  Keep review and keep on the existing browser-authorized routes.
- Add SDK `prepareBuild` and `buildStatus` methods alongside
  `featureBuild` and `keepFeatureBuild`. In accounts mode preparation
  requires a verified person-bound credential with a browser review
  destination. Extend the CLI login binding explicitly. For key mode,
  reuse the existing MCP review model. Unbound accounts-mode credentials
  can continue to run the standalone checks.
- Add `retainer build prepare --file <path|->` and
  `retainer build status <draft-id>`. Preparation accepts the typed
  definition as JSON. `-` reads stdin. Print the review link and draft
  ID in terminal and JSON output. New CLI chats can use the shared tools
  and return the link in the transcript and structured stream output.
  Older chats retain their pinned tools.
- In the browser, the reviewer can pin a dashboard, save a view, or
  propose a routine. A routine draft uses the checked source and any
  stored dry run. Opening the review page never triggers another dry run.
  Updates use the stored target and revision. The existing keep transaction
  handles duplicate requests, competing revisions, and stale targets.

Example. A developer submits a view definition from stdin, sends the
review link to the verified person who owns the draft, and checks whether
that person saved it. The same flow applies when an MCP conversation or a
CLI chat drafts the definition.

## 4. Confirming routine actions

Extend `prepare_routine_run` and `prepare_enrollment` to issue review
links from workspace MCP, SDK, and CLI. The web chat cards can use the
same backend contract. A run targets 1–50 exact records. An enrollment
start targets 1–20 exact records and includes the checked input.
Preparation validates eligibility and queues nothing.

- Add `POST /v1/routine-actions` for typed preparation. The response
  includes the action ID, expiry, resolved version, preview, and review
  link or path. Add SDK `prepareRoutineRun` and `prepareEnrollment`.
  Add `retainer routine run <id>` and `retainer enrollment start <id>`,
  taking explicit record IDs and, for enrollment, an input file or stdin.
  Both commands prepare by default. `--execute` selects the existing
  direct write path with an explicitly supplied expected version and
  idempotency key. The new CLI commands do not change the SDK's existing
  direct method signatures.
- Store the prepared action under an opaque ID for 24 hours, scoped to
  the workspace and the verified reviewer in accounts mode. In key mode,
  reuse the standalone build link's review scope for a user browser key
  in that workspace. Existing tool-account rules still apply. Store the
  action kind, routine and approved version IDs, exact record IDs, and
  validated enrollment input. Carry only the workspace and action IDs in
  the link. Resolve it after sign-in and workspace selection.
- Use `GET /v1/routine-actions/:id` to review and
  `POST /v1/routine-actions/:id/confirm` to execute, both with a browser
  credential. Return the same response for a missing action and one
  outside the caller's review scope.
- The page shows the version, records, and input. It also shows enrollment
  limits, declared effects, and whose connected account the action will
  use where applicable. The person clicks **Run routine** or **Start**.
  The confirmation request identifies the immutable action. It does not
  accept replacement records, inputs, or a version from the browser.
- Confirmation uses the existing run or enrollment service with the
  reviewer's current access and tool connections. Recheck eligibility,
  including the routine's state and active version, under the existing
  locks. A stale version, newly ineligible record, or unavailable connection
  blocks execution and explains what to refresh. An edit requires a new
  preparation.
- Serialize confirmation by action ID across eligible reviewers. Commit
  the result and receipt in the same transaction. A concurrent or retried
  confirmation returns the same run or enrollment IDs to a reviewer who
  can still read them. Keep the receipt through the existing idempotency
  retention window, including after the action can no longer start new
  work. Another intentional run requires a fresh action.

An enrollment starts work under an already approved routine. It does not
approve a version or expand the routine's declared effects. Starting or
stopping an enrollment follows the existing domain permissions. Scheduled
**Run now** remains an administrative operation.

## 5. Delivery and acceptance

1. Add SDK and CLI build preparation and status for all three build kinds,
   sharing the existing browser review and keep flow. Add the same flow to
   new CLI chats.
2. Add routine action review links, with SDK and CLI preparation and the
   explicit CLI execution path. Add enrollment list, show, and stop
   commands. MCP exposes enrollment reads and the Start confirmation
   workflow. A stop requested in MCP can hand off to the enrollment's
   existing controls.
3. Add the remaining workspace data commands and MCP reads by domain.
   Use existing schemas and services for records, events, and memory.
   Register each operation with its required scopes, identity, and review
   behavior. Document which destructive operations have shipped before
   enabling bulk writes.

Verify each release against real Postgres. Test viewer, editor, admin,
delegated MCP, CLI, and applicable key-mode credentials. Cover workspace
and owner isolation, wrong or expired elevation, revoked grants,
mid-request downgrade, and attempts to call administrative routes with
workspace credentials. Check audit actors and assertion precedence for
equivalent writes across surfaces. Race two confirmations, retry after a
lost response, and change the approved version or target eligibility
between preparation and confirmation. Verify in browser that opening a
build or routine action review page does not write data or queue work.
Verify that keeping a routine creates an inactive proposal, and that
confirmed starts and runs use the reviewed version and records.

When implementing, update the MCP tool reference, SDK guide, CLI command
reference, and REST reference. This spec expands the workspace data scope
in [CLI §§3, 5.2, 6.4, and 9.1](cli.md#3-who-can-do-what) and replaces the
MCP handoff described in Routines in chat §3.4 (retired)
and Routine enrollments §7 (retired).
The [chat-build starters](chat-builds.md#52-starting-from-a-feature-page)
continue to open the existing web chat flow.
