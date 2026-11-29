# Building with agents in chat and over MCP

Status: **proposed**, 2026-11-29. Companion to [chat-builds.md](chat-builds.md).
This spec proposes one build contract for both surfaces. The chat spec describes
the shipped experience. If adopted, this contract replaces its draft format,
validation handoff, and save flow for new builds.

## 1. The experience

A person can ask Retainer chat or a connected MCP agent to build a pipeline
dashboard, a view of stalled deals, or a routine that flags stale records. The
agent learns the feature, drafts from the workspace's schema and data, and
prepares a checked draft in Retainer. The person reviews the same draft in
Retainer and clicks **Pin**, **Save view**, or **Propose**. A routine still needs
an admin's approval before it runs.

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
| Routine | Checked `sourceId`, name, request, summary, report, optional flow, and optional preview reference. Check the source, target, report, and current type-check eligibility using the routines service. | Show Retainer's facts, current eligibility count, and the existing dry-run result when available. | Create an inactive proposal for a new routine or a new version. Approval is a separate action on the Routines page. |

The first features are [Dashboards](dashboards.md), [Views](views.md), and
[Routines](routines.md). A future feature joins the explicit set of supported
kinds once it has these pieces. The build contract uses feature-specific input
schemas. Saved instances keep their existing domain tables, permissions, and
routes. A build draft is separate from a saved instance.

## 3. The agent contract

1. Read the feature's `get_guide` and inspect the schema and relevant data.
   Use the feature's read tools to inspect existing instances. For ideas alone,
   ground suggestions in the workspace and stop before preparing a draft or
   running a dry run.
2. Write a definition. For an edit, read the exact target and capture its
   revision before drafting. Dashboards send the complete program even if
   only one tile changes. A revision of an unsaved draft is a new draft with
   the same explicit target and revision if it is still an edit of that target.
3. Call `prepare_build` from either surface. For routines, first use
   `get_routine_capabilities`, `validate_routine`, and `preview_routine`, and
   poll those jobs as needed. Reuse the checked source and dry run when only
   the proposal text changes. Report known gaps and dry-run failures.
4. Fix blocking problems and prepare again. In chat, the successful tool
   result supplies the inline card. In MCP, present the returned **Preview in
   Retainer** link with a short description and any preview limitations.

`prepare_build` takes `{ feature, definition, target? }`. The feature selects
the schema for `definition` and `target`. For dashboard and view edits the
target contains the saved ID and `expectedUpdatedAt`. For routines it contains
the routine ID and the active version ID the agent read, or `null` if no
version is active. Multiple pending proposals for the same routine remain
possible. A missing target means create. The tool resolves and verifies the
target using the agent's read access. A target that has moved since the read
must be read again before preparing an update. An unresolvable target never
silently becomes a create.

On success the tool returns `{ ok: true, draftId, feature, title, expiresAt,
previewPath, previewUrl?, summary }`. `summary` contains bounded feature facts
such as the view count, dashboard query summaries, or routine dry-run status.
On check failure it returns `{ ok: false, problems }` with no usable draft ID.
The HTTP MCP server and in-process chat use the same handler and result shape.
Registration uses an explicit build allowance for interactive chat and eligible
MCP connections. Preparing a draft requires `write` and is a write for
maintenance checks. Task, routine, and extension callers are ineligible even
when they have `retainer.write`. Guides explain the available standalone
checks when preparation is unavailable.

Add `list_dashboards` and `get_dashboard` to discover saved dashboards and
read their full programs and revisions, as views and routines can already be
discovered. Dashboard reads used by the builder can include the delegated
person's own private dashboards, following the existing view read pattern.
This adds read access for that verified delegation only. Existing dashboard
mutation permissions still apply. Reuse `list_views`, `list_routines`,
and `get_routine`. The standalone check tools remain available. New guide
instructions use `prepare_build` as the final check for dashboards and views;
agents need only one call when the definition already passes.

Each feature has one guide for both surfaces. Shared workflow instructions are
included from one source. Client-specific guidance covers presentation only.
The existing `propose_routine` tool stays available to existing MCP callers as
the explicit proposal API. The shared interactive builder uses `prepare_build`
and the person's **Propose** action. Existing approval rules apply to both paths.

## 4. The same draft on both surfaces

Store one immutable draft with an opaque ID, workspace, owner, preparing actor,
feature, validated definition, optional target and revision, creation time, and
expiry. Record the originating chat when the server has a current interactive
turn. Store a complete definition for a dashboard or view and a source
reference for a routine. Store no query results or dry-run output in the draft.
Use existing feature limits and stable object and field identifiers where the
feature supports them. A rename resolves to the new name. A removed field or
an unrepresentable setting is surfaced by the feature check.

Retainer chat renders the card from a successful `prepare_build` tool result
in its own turn, in the transcript. Persist the result with the turn so the
card is present after a reload. Streaming shows tool progress until the result
is ready. New cards no longer reconstruct source from
chat fences or infer an update target from the most recently pinned dashboard.
The tool result identifies the draft; the card reads its content from Retainer.
Code blocks remain useful in explanations. Preserve the existing renderers for
historic `openui-lang`, `retainer-view`, and `retainer-routine` messages.

MCP clients receive an ordinary link to `/app/builds/<workspaceId>/<draftId>`.
`previewUrl` is absolute when a trusted public origin is configured. Otherwise
the client can resolve `previewPath` against its configured Retainer origin.
The page signs the person in if necessary and then selects the named workspace
through the normal workspace session flow. In key mode it uses the normal
browser key setup. The page and the inline card use the same preview components
and `GET /v1/builds/:id`. The response provides the definition, target label
and visibility where applicable, current problems, and allowed actions, or
the keep receipt. Dashboard and view previews run under the viewer's current
access. The full temporary view also resolves the draft ID under the same
access check. Routine previews show the stored run output and never enqueue
a check or a dry run on open. A preview ID must belong to the checked source
and the same draft owner, as derived from the run's recorded initiator.
A pending, failed, or unavailable run is shown as such. An omitted preview
is shown as no dry run attached, separate from today's eligibility count.
Existing routine rules for a fresh type-check still apply.

Pending drafts expire after seven days in either surface. The card or page then
asks the person to have the agent prepare the draft again. Kept drafts show
the receipt and **Open** while the receipt exists. Draft content can be cleaned
up after expiry. Keep lightweight receipts for the lifetime of the originating
chat, or for 30 days after keeping for a standalone draft. Old chat messages
retain their legacy behavior. A draft made in chat can link a newly pinned
dashboard to its source chat and record the existing build activity. A draft
made over MCP records the edit or creation without inventing a chat ID.

## 5. Access and keeping

- In accounts mode, an interactive turn uses its verified person and a
  connected MCP app uses the person from its current OAuth consent or
  person-bound key. The tool stores the draft for that person and workspace.
  The preparing actor remains the agent. Check authorization at draft insert,
  including the interactive turn's write deadline. In key mode the draft
  belongs to the exact key credential used to prepare it. In accounts mode an
  unbound key can use the standalone check tools. It has no personal review
  destination and cannot call `prepare_build`.
- Opening or keeping a draft requires a current signed-in session for the
  owner in that workspace, or the original key-mode credential through the
  existing write rules. The URL carries no credential or definition. Another
  account or workspace gets the same response as for a missing draft. A
  person who still has read access after a downgrade can preview and sees no
  keep action. Revoking an app's grant blocks its future preparation. Drafts
  already prepared for a person remain theirs to review within their lifetime.
- Both surfaces call `POST /v1/builds/:id/keep` with an allowed action only.
  The server gets the definition, target, and expected revision from the
  stored draft and derives the actor from the browser credential. It runs the
  feature's current check before saving and applies the saved feature's
  mutation permissions. An update preserves visibility; the review names the
  target and shows who can see it. Check the target revision again at the
  write, with the target locked. A stale target requires a new draft for
  **Update**. **Save as new** can use the complete draft if it still passes as
  a private create. Recheck routine availability, type-check eligibility, and
  target status when proposing. The existing active version continues to run.
- Serialize keep by draft ID. Commit the saved instance or proposal and its
  receipt in the same transaction using the feature's existing write logic.
  A receipt records the action, saved ID (including the proposal version ID
  for routines), and time. The first successful action consumes the draft.
  Retrying that action returns the receipt, even if the original
  response was lost. A different action returns the existing receipt and a
  conflict. A failure leaves the draft available until expiry. Live data can
  change between check, preview, and keep. Keep revalidates the definition for
  current conditions and preserves the user-reviewed target revision.

**Edit with the agent** can still open Retainer chat with the kept instance
and its issues. An external agent can inspect that same instance using the read
tools and prepare an edit from the returned revision. Visibility changes and
routine approval still happen through the saved feature's controls.

## 6. Rollout and acceptance

Land the shared service, preview route, and dashboard and view adapters first.
Move both interactive surfaces onto each adapter together. Add the routine
adapter using existing source and dry-run storage, then migrate its chat card
and guide to the common path. Switch each guide when its surface and tool
support are ready. Keep the original fence and check paths readable through
the rollout so deployed chats and current external integrations keep working.

- **Unit.** Feature input rejection, action eligibility, problem and receipt
  rendering, preview link generation, and displaying the correct inline card
  from a successful tool result. Exercise legacy fences and current starters.
- **Real Postgres.** Prepare through both MCP entry points. Check workspace
  and owner isolation, revocation and downgrades, private ownership, key
  mode, expiry, stale edits, schema changes, and preview/source binding. Race
  two keeps and retry after a simulated lost response. Verify a failed keep
  leaves no saved instance or receipt, and a routine proposal stays inactive.
- **Browser and live client.** Build, refine, preview, and keep each feature
  from Retainer chat and an external MCP conversation. Open the MCP link
  after sign-in and from a different active workspace. Check that a dashboard
  renders live, a view opens its filtered rows, and reopening a routine
  preview queues nothing. Verify that the draft link and inline card resolve
  the same presentation and keep actions. Run the existing routine Docker
  tests before pushing runtime changes.
