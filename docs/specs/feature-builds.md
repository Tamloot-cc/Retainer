# Building with agents in chat and over MCP

> Historical design note. [Jobs](jobs.md) replaced Routines. The original
> Routine APIs, enrollments and runner described below have been removed.

Status: **implemented**, 2026-11-29. This contract covers new web chats
and eligible MCP connections. The [workspace capabilities contract](workspace-capabilities.md)
extends the same service to REST, the SDK, and new CLI chats. [Chat builds](chat-builds.md) describes the
earlier draft handoff for chats with their original pinned tools.

### What this contract supersedes

| Earlier spec | Current behavior |
| --- | --- |
| [Chat builds](chat-builds.md) §§2–5.1 and §6 (MCP) | Building starts in chat or over MCP. The shared service replaces feature-specific draft handoffs and keep calls. The **New** starters and suggestions in §5.2 carry forward. |
| [Dashboards](dashboards.md) §§5.1–5.3, 6.3, 8.1 and 8.3 | The agent sends a complete program, edits identify a target and revision, and chat renders after preparation. Keep uses the dashboard's save validation. |
| [Views](views.md) §§5.1–5.3 and 6.3 | Prepared drafts replace new view fences. **Open** uses a draft ID instead of settings in the URL. |
| Routines in chat (retired) §§3.1, 4–6 and 8 | Checked sources and dry runs feed the same build draft as the other features. The keep receipt replaces matching a fence against prior proposals. Routine approval and dry-run limits still apply. |
| [Agent](agent.md) §§6.6 and 8.1 | Update the first-message context and tool groups for build-capable chats. Tool lists stay fixed for a chat's lifetime (§8.3). |

At rollout, update [FRONTEND.md](../../FRONTEND.md) and the
[REST API reference](../rest-api.md) alongside the affected feature sections.

For calling, [Automations](automations.md) is the web entry point.
The build kind stays `voice_agent`. Its kept proposal opens the voice
settings for publication and line management.

## 1. The experience

A person can ask Retainer chat or a connected MCP agent to build a pipeline
dashboard, a view of stalled deals, a routine that flags stale records, or a
voice agent that answers service questions. The agent learns the feature, drafts from the workspace's schema and data, and
prepares a checked draft in Retainer. The person reviews the same draft in
Retainer and clicks **Pin**, **Save view**, or **Propose**. An admin approves
a routine or publishes a voice agent before it runs live.

```mermaid
flowchart LR
    A[Describe in Retainer chat or an MCP client] --> B[Agent reads guide and drafts]
    B --> C[Retainer checks and stores draft]
    C --> D[Inline card in Retainer chat]
    C --> E[Preview link from MCP client]
    D --> F[Same Retainer preview and keep action]
    E --> F
```

In Retainer chat, a feature page's **New** button still opens its starter.
In another client, the person starts by asking in their existing conversation.
For example, after “Make a view of deals with no activity in 30 days,” an MCP
agent can say how many deals matched at check time and give the person a link
to inspect the rows and save the view. Following the link creates no chat and
saves no view. The person can ask for changes in the conversation they started.

## 2. What a feature implements

A feature opts in with one guide, a typed draft definition, a check, a preview,
and the actions a person can take. The shared service owns draft identity,
access, lifetime, and the keep receipt. The feature owns what the definition
means and what gets saved. Its check problems retain the feature's vocabulary,
such as a dashboard statement, a view setting, or a routine manifest path.

| Feature | Definition and check | Preview | Keep |
| --- | --- | --- | --- |
| Dashboard | Name and complete OpenUI program. Check its statements, queries, and metrics using the dashboard checker. | Render the program with the viewer's live data. | Pin privately, update an explicit target, or save a new private copy. |
| View | Object and complete settings. Check layout, fields, filters, sorting, and grouping using the views service. An edit may be supplied as changes against a named revision and resolved to a complete definition on preparation. | Show the count and first rows or groups, with **Open** for the full temporary view. | Save privately, update an explicit target, or save a new private copy. |
| Routine | Checked `sourceId`, name, description, summary, report, optional flow, and optional preview reference. Check the source, target, report, and current type-check eligibility using the routines service. | Show Retainer's facts, current eligibility count, and the existing dry-run result when available. | Create an inactive proposal for a new routine or a new version. Approval is a separate action on the Routines page. |

The first features are [Dashboards](dashboards.md), [Views](views.md), and
Routines (retired). A future feature joins the explicit set of supported
kinds once it has these pieces. The build contract uses feature-specific input
schemas. Saved instances keep their existing domain tables, permissions, and
routes. A build draft is separate from a saved instance.

## 3. The agent contract

1. Read the feature's `get_guide` and inspect the schema and relevant data.
   Use the feature's read tools to inspect existing instances. For ideas alone,
   ground suggestions in the workspace and stop before preparing a draft or
   running a dry run.
2. Write a definition. On a follow-up to a prepared draft, call
   `get_build_status` first. If the person kept it, read the saved instance
   and prepare an edit. If it changed after the keep, check whether the
   request still applies to the newer version. If it is still unkept, prepare
   a new draft with the same intent and target. A missing receipt or a kept
   item the agent cannot read requires clarification before creating a copy.
   For an edit, read the exact target and capture its revision before drafting.
   Dashboards send the complete program even if only one tile changes. An edit
   of an unkept draft keeps that draft's explicit target and revision while
   they are current.
3. Call `prepare_build` from either surface. For routines, first use
   `get_routine_capabilities`, `validate_routine`, and `preview_routine`, and
   poll those jobs as needed. Reuse the checked source and dry run when only
   the proposal text changes. Report known gaps and dry-run failures.
4. Fix blocking problems and prepare again. In chat, the successful tool
   result supplies the inline card. In MCP, present the returned **Preview in
   Retainer** link with a short description and any preview limitations.

`prepare_build` takes `{ feature, definition, target?, revisesDraftId? }`.
Pass `revisesDraftId` when refining a draft the agent checked as unkept.
Verify that both drafts have the same feature, originating chat or MCP actor,
and review scope. The person can keep one version of the draft.
If a version was already kept, return a conflict and ask the agent to prepare
an edit against the saved instance. That edit starts a new series of revisions.

The feature selects the schema for `definition` and `target`. For dashboard
and view edits the target contains the saved ID and `expectedUpdatedAt`.
For routines and voice agents it contains the saved ID and the active
version ID the agent read, or `null` if no version is active. Multiple pending proposals remain
possible. A missing target means create. The tool resolves and verifies the
target using the agent's read access. A target that has moved since the read
must be read again before preparing an update. An unresolvable target never
silently becomes a create.

On success the tool returns `{ ok: true, draftId, feature, title, expiresAt,
previewPath, previewUrl?, summary }`. `summary` contains bounded feature facts
such as the view count, dashboard query summaries, or routine dry-run status.
On check failure it returns `{ ok: false, problems }` with no usable draft ID.
The HTTP MCP server and in-process chat use the same handler and result shape.
`get_build_status({ draftId })` returns pending, expired, or kept for a draft
from this chat or MCP actor in the same review scope. It reports which draft
version was kept if the person chose a different revision. It returns the kept
instance's ID and revision only when that instance is readable by the caller.
It returns no draft definition or preview data. When an agent in key mode
cannot read the person's private saved instance, the person can continue from
**Edit with the agent** in Retainer.

Both tools use an explicit build allowance for Retainer web chat and eligible
MCP connections. Preparation needs `read`, like routine validation and dry
runs. It persists a draft, so maintenance blocks it when storage is read-only.
Keeping needs `write`, and so does preparing a voice agent
([voice-agents.md](voice-agents.md) §11). `retainer build prepare` is
the one exception: a CLI login holds only `read`, so the person's current role
decides. An editor or admin needs no elevation, and a viewer is refused. CLI chats stay on their existing tool set for
this rollout. Tasks, routines, and extensions cannot call the build tools
through their general read or write tool groups.

Add `list_dashboards` and `get_dashboard` to discover saved dashboards and
read their full programs and revisions, as views and routines can already be
discovered. Dashboard reads used by the builder can include the delegated
person's own private dashboards, following the existing view read pattern.
This adds read access for that verified delegation only. Existing dashboard
mutation permissions still apply. Reuse `list_views`, `list_routines`,
and `get_routine`. The standalone check tools remain available. New guide
instructions use `prepare_build` as the final check for dashboards and views;
agents need only one call when the definition already passes.

Each feature has one guide for both surfaces. Shared workflow instructions
come from one source. When the build tools are available, the only difference
in instructions is how the preview is presented. The standalone check tools
serve callers without the build tools. Keep `propose_routine` callable for
existing MCP automation. Its tool description and the routines guide direct
interactive build requests to `prepare_build` and the person's **Propose**
action. The direct API is for callers explicitly submitting proposals. Both
paths still require admin approval.

## 4. The same draft on both surfaces

Store one immutable draft with an opaque ID, workspace, review scope,
preparing actor, feature, validated definition, optional target and revision,
the first draft's ID, creation time, and expiry. Record the
originating chat from the current interactive turn. Store a complete definition
for a dashboard, view or voice agent and a source reference for a routine. Store no query
results or dry-run output in the draft.
Use existing feature limits and stable object and field identifiers where the
feature supports them. A rename resolves to the new name. A removed field or
an unrepresentable setting is surfaced by the feature check.

### Web chat

Render the card from a successful `prepare_build` result in its turn. Persist
the result so the card survives reload. Streaming shows **Preparing draft**
until the result is ready. For dashboards this replaces drawing the program
as tokens arrive. Label `get_build_status` **Checking draft status** in the
trace. The card reads its content from Retainer. Only the latest dashboard
card runs live queries by default. Earlier dashboard drafts show their title
and can be opened on demand. Only the latest routine card polls a pending run
by default. Existing view previews remain on demand when opened from history.

The card takes its update target from the stored draft. **Edit with the agent**
opens a new chat and puts the saved ID, revision, definition, and any issues
in the agent's first-message context. A chat URL alone cannot tell the agent
which instance to edit. This replaces reopening a dashboard's source chat for
edits. The source chat remains accessible from the saved dashboard where linked.

Use the same tool-result rendering in the transcript for the **Run routine**
card. Its result names an existing routine version and target records. Its
button calls the existing manual-run endpoint with the person's credential.
The invocation contract is in
Routines in chat §3.4 (retired).

The same transcript rendering shows the **Start** card for
`prepare_enrollment`. The approved version, records, input, limits, and tool
account come from Retainer's prepared result. The button calls the routine
enrollment endpoint with the person's session.
Routine enrollments §7 (retired)
defines the action.

### Review page and lifetime

MCP clients receive an ordinary link to `/app/builds/<workspaceId>/<draftId>`.
HTTP MCP returns an absolute `previewUrl` from the trusted public origin, or
from the request origin if the server's existing origin handling can verify
it. If neither is available, return `previewPath` with instructions to use the
configured Retainer address and point operators to `RETAINER_PUBLIC_ORIGIN`.
Never construct a link from an untrusted forwarded host.
The page signs the person in if necessary and then selects the named workspace
through the normal workspace session flow. In key mode it uses the normal
browser key setup. The page and the inline card use the same preview components
and `GET /v1/builds/:id`. The response provides the definition, target label
and visibility where applicable, current problems, and allowed actions, or
the keep receipt. Dashboard and view previews run under the viewer's current
access. The full temporary view also resolves the draft ID under the same
access check. Routine previews show the stored run output and never enqueue
a check or a dry run on open. A preview ID must belong to the checked source
and the same person in accounts mode or preparing actor in key mode, as
derived from the run's recorded initiator.
A pending, failed, or unavailable run is shown as such. An omitted preview
is shown as no dry run attached, separate from today's eligibility count.
Existing routine rules for a fresh type-check still apply.

The keep action expires seven days after preparation. For routines it expires
earlier if the accepted type-check's result reaches its seven-day retention
limit first. Report that earlier deadline in `expiresAt` and still recheck
eligibility on keep. An expired draft asks the person to have the agent prepare
it again. A dashboard or view in chat history stays available for preview
until the chat is deleted. A historical routine card shows the facts and dry
run while retained under the existing routine policy. If its source has been
cleaned up, show its title and that the source is unavailable.

Clean up standalone draft definitions after expiry. Retain the first draft's
ID while any revision can still be kept. Keep receipts for the lifetime of an
originating chat or for 30 days after keeping a standalone draft. A kept draft
links to the saved item while the viewer can still read
it. A draft made in chat can link a newly pinned dashboard to its source chat
and record existing build activity. A draft made over MCP records the edit or
creation without inventing a chat ID.

## 5. Access and keeping

- In accounts mode, an interactive turn uses its verified person and a
  connected MCP app uses the person from its current OAuth consent or
  person-bound key. The tool stores the draft for that person and workspace.
  The preparing actor remains the agent. Check authorization at draft insert,
  including the interactive turn's write deadline. An unbound accounts-mode
  key can use the standalone checks. It has no personal review destination.
- Accounts-mode review requires a current signed-in session for the owner in
  that workspace. In **key mode**, a chat draft belongs to the chat owner's
  actor. An MCP draft is reviewable by link by a `user` actor with a browser
  key from the same workspace. The tool tells the agent that anyone with the
  link and such a key can review it. There is no workspace-wide draft listing.
  This lets the person keep with their own key even if the agent used a
  separate key. Read and write still follow the reviewer's scopes, and the
  new dashboard or view is private to the reviewer. Record the reviewer on
  the receipt. A routine proposal uses the feature's existing review rules.
- The URL carries no credential or definition. A caller outside the draft's
  review scope gets the same response as for a missing draft. Readers can
  preview. Revoking an app's grant blocks future preparation. Drafts already
  prepared remain reviewable under their recorded scope within their lifetime.
- Both surfaces call `POST /v1/builds/:id/keep` with an allowed action only.
  The server gets the definition, target, and expected revision from the
  stored draft and derives the actor from the browser credential. The review
  and keep action use the feature's save validation. For dashboards that is
  program translation and structural validation. Live queries and metrics
  help check the design at preparation and preview. Temporary empty results
  are preview warnings and never block keeping a structurally valid program.
  Views use the same configuration validation as create and update. Routines
  recheck the static manifest and the accepted type-check for current types.
  Keep applies the saved feature's mutation permissions. An update preserves
  visibility. The review names the target and shows who can see it. Check the
  target revision again at the write, with the target locked. A stale target
  requires a new draft for **Update**. **Save as new** can use the complete
  draft if it still passes as a private create. Recheck routine availability, type-check eligibility, and
  target status when proposing. The existing active version continues to run.
- Serialize keep by the first draft's ID across all unkept revisions. Commit
  the saved instance or proposal and its receipt in the same transaction using
  the feature's existing write logic. A receipt records the chosen draft ID,
  action, saved ID, resulting revision (including the proposal version for
  routines), reviewer, and time. The first successful action settles all
  unkept revisions of that draft. Retrying the same action on the same version
  returns the receipt even if the original response was lost. A different action or draft version
  returns a conflict with the existing receipt. A failure leaves the draft
  available until expiry. Link to a kept item and return its identifying
  receipt fields only if the current caller can read that item.

**Edit with the agent** can still open Retainer chat with the kept instance
and its issues. An external agent can inspect that same instance using the read
tools and prepare an edit from the returned revision. Visibility changes and
routine approval still happen through the saved feature's controls.

## 6. Rollout and acceptance

Land the shared service, preview route, and dashboard and view adapters first.
Move both surfaces onto each adapter together. Add the routine adapter using
existing source and dry-run storage. Ship **Run routine** with that adapter
so new web chats pin `prepare_routine_run` alongside the shared build tools
in the same release. For each feature switch the guide,
first-message context, and tool descriptions together. Pin `prepare_build`
and `get_build_status` on new web chats, plus the dashboard reads when
available. Keep the existing tool list on older chats. Give the shared guides
a short fallback for sessions pinned without the new tools. Existing web
chats can continue generating and keeping legacy cards through their existing
routes. Keep legacy `openui-lang`, `retainer-view`, and `retainer-routine`
renderers and actions for the lifetime of those chats. In build-capable chats
new cards and their keep actions come from prepared drafts.

- **Unit.** Feature input rejection, action eligibility, problem and receipt
  rendering, preview link generation, and displaying the correct inline card
  from a successful tool result. Exercise legacy fences, pinned-tool guide
  fallback, current starters, and edit context with a target revision.
- **Real Postgres.** Prepare through in-process chat and HTTP MCP. Check
  workspace and owner isolation, revocation and downgrades, private ownership, key
  mode with separate agent and browser keys, expiry, stale edits, empty
  dashboard results, schema changes, and preview/source binding. Race two
  keeps for the same draft, race a revision against keeping its predecessor,
  and retry after a simulated lost response. Verify a failed keep
  leaves no saved instance or receipt, and a routine proposal stays inactive.
  Verify that a manual run queues only after the person's click, refuses a
  stale version, and returns the original run IDs on retry.
- **Browser and live client.** Build, refine, preview, and keep each feature
  from Retainer chat and an external MCP conversation. Open the MCP link
  after sign-in and from a different active workspace. Check that a dashboard
  renders live, a view opens its filtered rows, and reopening a routine
  preview queues nothing. Verify the same presentation and keep actions from
  the link and inline card. Refine a kept dashboard in both surfaces and
  check that the edit points at the existing instance. Run the existing
  routine Docker tests before pushing runtime changes.

### Resuming a voice and job setup

In Web or CLI Chat, a voice build can carry a private `jobSetup` in the
conversation. The shared proposal holds the voice definition. Build
status reports the exact kept proposal's publication state. When that
version is active, the person can continue the job setup from the same
chat. See [Automations §6](automations.md#6-outbound-calls-and-combined-setup).

## Voice agents

The fourth feature is `voice_agent`. Read `get_guide("voice_agents")`
and `get_voice_agent_capabilities` for the stable schema IDs and
installed tools. Check the definition with `check_voice_agent`, then
pass the complete definition to `prepare_build`. For an edit, use
`get_voice_agent` to read the ID and active version ID for
`target: { id, expectedVersionId }`. The review offers voice and typed
previews. A `retainer-voice-agent` fence containing a complete definition
can also prepare a preview. Keeping it proposes a version. An admin
publishes it on the Voice agents page.
