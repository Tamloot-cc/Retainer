# Platform admin

**Status:** built, December 5, 2026 (#299). Jobs have since replaced the
routines and enrollments in the examples; the same rules apply to Jobs.

## 1. The experience

A Retainer team member signs in with their own account, opens **Manage
workspaces**, and searches by organization or workspace name. A platform admin
can enter every active workspace on the hosted installation, including one
created after sign-in. Staff can do this with zero customer memberships.

For example, a staff member opens Acme, prepares a follow-up routine in their
own chat, and approves it. Acme’s routine history names the staff approver.
While managing Acme, the web app displays **Managing Acme / Sales** and a
**Back to workspaces** link. The staff member can open Beta in a second tab.
Each tab continues to read and write only its own workspace.

## 2. Grant and workspace entry

- Add operator commands `retainer-ops platform-admin grant --user-id <id>`
  and `retainer-ops platform-admin revoke --user-id <id>`. The target is an
  existing Retainer account. Persist a grant with its own ID for each new
  grant period. Repeating the same command is idempotent. A later re-grant
  issues a new ID so it cannot revive earlier work.
- Record each grant or revocation in a new installation-level audit table in
  the same transaction as the change. Store the action, target user ID, grant
  ID, timestamp and authenticated operator principal. The CLI currently
  connects directly to Postgres, so record the database login as the
  principal. A shared login identifies only that operator credential.
- Enable platform access explicitly in the hosted accounts deployment for
  the web control service, workspace API and staff-authoring workers. Keep
  it disabled by default elsewhere. Account sign-in or the hosted onboarding
  setting alone does not enable it.
- Expose a staff-only paginated directory showing organization, workspace name
  and slug. A staff account can reach it before first-run organization
  creation. List and admit only workspaces with `deletion_scheduled_at IS NULL`,
  including when resolving a direct link. A workspace becomes eligible again
  on restoration. Entering creates zero organization or workspace member rows
  and does not count toward the organization's member limit.
- Use a distinct staff URL context. Carry it through workspace slug links
  such as `/app/w/<slug>/…` and workspace-ID review links such as
  `/app/builds/<workspaceId>/<draftId>` generated during staff work. The
  staff link resolver authorizes the target on the server and opens it in
  staff context even when it is absent from `GET /account`. Reloads and new
  tabs preserve this context. Ordinary URLs continue to use ordinary access,
  including for a staff user who separately belongs to the workspace.
- Derive staff identity from a live browser session. Recheck the current
  grant, target workspace and session on each staff request. Record successful
  workspace entry with user ID, grant ID, workspace ID and timestamp. The
  directory and staff URLs require the grant even if someone knows the URL.

## 3. What the grant authorizes

| In staff context | Rule |
| --- | --- |
| Shared workspace data and configuration | Use workspace-admin authority for shared records, facts, schema, workspace-level extension settings, voice agents, and routines. Apply domain-specific checks, including human approval. Attribute human writes to the staff user from the credential. |
| Routine runs and enrollments | Staff may start test runs, approved manual runs and enrollments that need only workspace resources. Validate the declared connections before starting. Refuse a start requiring a personal connection with the applicable connection error, such as `tool_not_connected`. A Calendar tool requiring an account owner's consent retains its owner checks. |
| Private data and connections | Staff may use their own staff authoring chats. They cannot open customer chats or personal memory, create a member profile, connect a personal service, consent for a member, or borrow a member-bound connection. These rules also apply inside staff-started agent work. |
| Organization and account administration | Billing, memberships, invitations, credential issuance, and organization or workspace deletion require their existing account-management authority. Only the operator can grant platform access. |
| Other credentials | OAuth, public CLI, API keys and external integrations keep their credential-specific workspace lookups and grants. The staff directory supplies no targets for OAuth consent or the ordinary workspace switcher. |

## 4. Enforcing staff authority

**Workspace writes.** Reuse browser sign-in. Add a separate server-side staff
authority check bound to the authenticated user, originating session, grant ID
and workspace. Keep the caller's user ID for attribution and leave its personal
memory identity (`caller.person`) unset. Existing services use membership
checks for several purposes. Where a check guards a shared workspace action,
accept a current staff grant inside that operation's transaction. Where it
guards a private resource, preserve the member check. Apply this distinction
to shared record and fact writes, schema decisions, record and routine action
confirmations, build preparation and keep, voice-agent configuration, and
workspace-level extension changes. Assigning admin scopes at request entry is
insufficient. Keep each data transaction in the target workspace under its
existing database isolation.

**Authoring chats.** Give staff web chats an explicit staff access kind. Bind
their owner, drafts, review links and turns to the staff user and workspace.
Keep this context distinct from the same user's member chats and bind each
turn to the originating session and grant period using an internal session
reference. A worker can validate that reference without holding a reusable
browser credential. Check the binding when issuing a stream token, claiming a
turn, making a tool call, opening a draft and keeping it. Staff can follow the
normal **New routine → dry run → Propose → Approve** path with zero
memberships. Customers see the shared proposal and approval history. Only the
staff author can read the authoring chat. Agent writes keep agent attribution
and ordinary agent tool limits. Approval requires a human.

**Concurrent revocation.** In a staff-authorized mutation, acquire a shared
row lock on the current grant, verify the grant ID, live session and active
workspace, and hold the lock through commit. Revocation takes a conflicting
lock on that same grant. A write that obtained authority first may commit
before revocation completes. If revocation wins, the write fails with no
domain changes. Apply the same rule inside a queued agent tool's actual
mutation transaction and on draft keep and approval. Checking only at turn
claim or tool dispatch leaves a gap before the write.

**Work already admitted.** A signed-out session or revoked grant cannot start
another privileged action. An admitted dry run or validation job can finish
under its existing read-only execution rules. Keeping its result or approving
a proposal requires fresh authority. An approved routine or already-started
workspace run follows its own runtime authorization. Removing its approver's
grant does not cancel it or remove its attribution.

See [accounts and access](accounts-and-access.md), [building with agents](feature-builds.md),
and routine approval and execution (retired).

## 5. Acceptance

| Scenario | Observable result |
| --- | --- |
| Grant access to staff with zero memberships. Two organizations have workspaces named Sales. | Staff can distinguish and enter both, including one created after sign-in. Membership rows and counts stay the same. A workspace scheduled for deletion is absent from search and direct entry. |
| Staff authors and approves a routine in Acme with Beta open in another tab. | Reloading the staff draft review link in a new tab opens Acme. The chat is private to its staff author. The proposal, approval history and subsequent workspace-only run belong to Acme. |
| Staff starts a workspace-only enrollment, then attempts a run requiring a personal connection. | The enrollment starts. The second request fails before queuing a run. No personal profile or connection is created, and customer private data is inaccessible by direct ID. |
| Try staff entry with an ordinary account or a credential belonging to a staff user. | The ordinary user cannot enter or enumerate customers. External OAuth, CLI and API-key requests retain only their existing grants. An installation without staff access enabled exposes no staff entry. |
| Revoke while a browser approval and a queued agent write are competing for authority. | Test both lock orders. No staff mutation commits after revocation completes under the old grant. Subsequent staff calls fail, including from open tabs. Re-granting does not revive an old turn. Approved routines continue running. |
| Inspect the audit records after entry, approval and revocation. | The installation history identifies the grant change and operator credential. Entry identifies the staff user and workspace. Workspace history identifies the human approver and preserves agent attribution for agent work. |

Use real Postgres integration tests for authority, isolation, audit and
concurrent revocation. Exercise zero-membership sign-in, opening the staff
review link, approval, and switching between two unrelated organizations
through the web app.
