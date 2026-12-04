# Platform admin

**Proposed · December 4, 2026**

## 1. The experience

A Retainer team member signs in with their own account, opens **Manage
workspaces**, and searches for a prospect by organization or workspace name.
They can open any active workspace on that hosted installation, including one
created after they signed in. The prospect does not need to invite them.

For example, a staff member opens Acme, prepares a follow-up routine, and
approves it under their own name. Acme’s workspace history identifies the
staff member as the approver. They can return later using the same account.

## 2. Platform administrators

**Platform admin** is a grant on a Retainer account identified by its stable
user ID. The operator grants or revokes it through `retainer-ops`. An account
may hold the grant with zero organization or workspace memberships. Entering
a workspace creates no membership, consumes no member seat, and leaves the
customer's member directory as a list of actual members.

| Action | Platform admin in the hosted web app |
| --- | --- |
| Find and enter a workspace | Search all active workspaces on this installation. Show organization name, workspace name, and slug so similarly named prospects are distinguishable. |
| Configure a workspace | Use the workspace product screens with workspace-admin authority, including schema changes, shared record edits, and routine authoring and approval. Existing operation-specific checks still apply. |
| Act for a customer | Staff act as themselves. A customer's private chats, personal memory, and member-bound service connections retain their existing identity checks. |
| Administer the customer's organization | Billing, organization ownership, invitations, and organization or workspace deletion continue to require the existing account-management authority. |
| Grant platform access | Operator-only. Customer roles, workspace invitations, an email domain, or a value supplied by the browser confer no platform role. |

The staff directory is a separate entry point. An account with the grant can
reach it immediately after sign-in, including when ordinary first-run routing
would offer to create an organization. Only the staff directory enumerates
customers. The ordinary workspace switcher, organization memberships, OAuth
consent screen and CLI continue to describe the person's ordinary access.
Key-mode installations have no account-based staff flow.

Inside staff access, show **Managing Acme / Sales** and a **Back to workspaces**
link across workspace screens. Reloading or opening a record, draft or routine
in another tab must resolve the same target and access context. Use the
workspace in the request, as Retainer does today. Opening Beta in a second tab
must never redirect an Acme write to Beta.

## 3. Server and identity contract

- **Entry and lookup.** Add a platform role indicator to the signed-in
  account response and a separate staff-only, paginated workspace search.
  Resolve staff workspace entry on the server using a live browser session,
  a current grant, and an active target workspace. Staff routes must work
  when the target is absent from the ordinary account workspace list. Keep
  search results and workspace contents unavailable to ordinary callers.
- **Scope.** Carry the staff access context explicitly into existing
  workspace services. Keep each data request bound to one workspace and its
  existing database isolation. The staff grant must not extend the effective
  membership lookup shared by OAuth, API keys, public CLI logins, or ordinary
  account-management endpoints. Reuse the existing browser session and its
  request protections.
- **Routine authoring.** Support the complete web path from **New routine**
  through chat, dry run, **Propose**, and human approval. Today the chat and
  draft services also check the initiating person's workspace access.
  Bind a staff-started authoring chat, its turns and build handoffs to the
  staff user and the target workspace. Recheck staff authority wherever
  ordinary authoring rechecks membership, including queued work and draft
  keep. The agent retains its normal tool grants. Only the human can approve.
- **Attribution.** Derive the actor from the credential. Record staff entry
  with staff user ID, target workspace ID and timestamp. Record who granted
  or revoked staff access in operator history. Attribute staff edits and
  routine approvals to the signed-in staff user in workspace history, even
  though they have no membership row. Preserve agent attribution for agent
  writes and the initiating person where the product already tracks one.
- **Revocation.** Ending the session or removing the platform grant ends new
  staff requests on their next authorization check, including an open staff
  tab. A queued staff-authoring action must recheck its bound authority
  before committing a write. A previously approved routine continues under
  its existing runtime authority. Revoking staff access does not undo a
  completed customer configuration.

The relevant existing contracts are [accounts and access](accounts-and-access.md),
[building with agents](feature-builds.md), and [routine approval and execution](routines.md).

## 4. Acceptance

| Scenario | Observable result |
| --- | --- |
| Staff starts with no memberships. Two prospects have identically named workspaces in different organizations. | Staff can distinguish and open both, including a workspace created after the platform grant. Neither member list gains a row. |
| Staff builds and approves a manual routine in Acme, with Beta open in another tab. | The draft, approval, and button belong to Acme. History identifies the staff approver. Beta receives no change. |
| An ordinary user opens the staff directory or tries a staff workspace URL. | The request gives them no staff access or customer directory. A staff user's external OAuth or CLI connection lists only workspaces available through its ordinary grants. |
| An operator revokes the grant while a staff tab and an authoring turn are open. | Subsequent staff reads and approvals fail. A pending authoring write that checks authority after revocation fails. Already approved routines remain active. |

Cover grant, scope, attribution, and revocation with real Postgres integration
tests, including a revocation racing a queued authoring action. Exercise
zero-membership sign-in, workspace selection, and routine approval through
the web app using a staff account and two unrelated customer organizations.
