# Simpler automation publishing

**Status** · Built, 2026-12-15 (#425). This changed the
[automation authoring flow](automation-authoring.md). It covers shared Jobs,
Voice agents and their linked follow-ups. Private one-off jobs keep their
existing owner and Start controls.

[A lighter automation journey](automation-journey.md) (proposed
2026-12-18) lets agents apply changes that add no new power and keeps a
person's click only for new power. Where the two differ, that spec wins.

## The decision

If a trusted Editor can manually perform an action, they should generally
be able to automate it within the same permissions and limits.

For example, Ariel manages reception. She changes how the agent asks for
a callback time, checks the revised wording and clicks **Publish changes**.
The next call uses it. She can see which line is affected without having
permission to move that line to a different agent.

If Ariel adds a follow-up that books visits on Shiri’s private calendar,
Shiri decides whether to allow that use as the account owner. Workspace
Admin privileges alone cannot grant that access.

## Workspace permissions

| Shared automation action | Viewer | Editor | Admin |
| --- | --- | --- | --- |
| View shared automations | Yes | Yes | Yes |
| Create, test, edit and publish | No | Yes | Yes |
| Run, change start rules, pause and resume | No | Yes | Yes |
| Restore an earlier version through publication | No | Yes | Yes |
| Delete an automation | No | No | Yes |
| Manage shared connections or assign phone numbers | No | No | Yes |

Keep existing visibility rules for private drafts, conversations and
credentials. Apply these permissions to the specific operations on the
server. Editors retain their existing workspace role. They can use shared
capabilities available to them, subject to the same record access, account
permissions, sending limits and spending limits as manual work.

An edit must never let the publisher borrow the previous author’s authority.
Check the effective actions, including linked Jobs and Voice tools. If an
Editor cannot use a required capability, identify it and let them save the
draft. An eligible publisher can review it directly. Keep existing operator
requirements for provisioning phone numbers.

## One review, one primary action

Open the review directly from the draft or the agent’s result. For edits,
lead with what changed. Show who will act, accounts and channels, recipients,
start conditions, limits and effects on live work. Include affected lines
and the number of jobs that will adopt an edit. Keep code and history
available on demand. Testing is optional. Validation runs automatically.

| Situation | Primary action | Result |
| --- | --- | --- |
| New automation | **Publish** | Make the reviewed configuration available, including any start rules explicitly shown as enabled. |
| Existing automation | **Publish changes** | Apply the reviewed changes and preserve unchanged routing. |
| Publisher must grant their own account access | **Allow access and publish** | Record consent and publish the reviewed version in one interaction. |
| Another person must grant access | **Request access** | Send the exact request to the owner’s **Needs attention** list. Keep the current version running. |
| Owner opens the request | **Allow access** | Return the ready draft to the publisher for publication. The owner can also decline. |

When publishing enables automatic outreach, say who will be contacted
and when beside the button. Show material increases in reach prominently.
For changed routing, show the new cutoff and let pending starts drain by
default. If a request explicitly discards held work, keep the separate
confirmation. Publishing a
manual action never starts a job. Publishing an explicitly paused automation keeps it paused. A checked
journey edit of a failure-paused plan resumes it with Undo. A missing phone assignment is an Admin task with a direct link.
Never imply the agent is taking calls before it has a line.

Remove intermediate **Propose**, **Continue setup**, **Review publication**
and **Activate** screens for decisions already covered by this review.
In Web Chat, CLI, MCP and SDK, return the same review or a direct link to
the next decision. Reopening a link shows the outstanding action or receipt.
An agent can prepare a draft. New authority needs the person’s decision;
changes within existing authority follow the journey rules.

## When to ask for consent again

Remember the owner’s authorization for this automation, account and
executable access across versions. Each publication still binds to the exact
revision reviewed. Record which consent covers it.

| Change | Ask again? |
| --- | --- |
| Wording, goal, completion criteria, or a program change | No, if executable access and start scope stay within the approved scope. |
| Narrower audience or lower limits | No. |
| New channel, different acting member or different account | Yes, from the affected owner. |
| Read availability becomes booking or individual replies become bulk outreach by widening the enforced scope or limits | Yes. |

Compare the requested use against the last authorized scope on the server.
Include account identity, actions, recipient eligibility, input permissions,
stop and send-gap rules, start conditions, and limits. The use hash excludes
free-form goal and completion criteria and the program. The exact start
rules and schedule time zone must still be covered. Compare against the grant even after
several small edits. A matching tool list alone cannot establish the same
use. If the scope cannot be established, show what needs confirmation.
Never infer broader access from legacy version approvals or copy consent
to a duplicated automation.

Recheck access at publication and execution. Revocation blocks the affected
action and surfaces the owner and remedy. Never silently substitute another
account. Keep access decisions and publication separately auditable even
when one click records both.

## Status, recovery and rollout

Use **Draft**, **Active**, **Paused** and **Needs attention**. Keep an
active version visible while edits are pending. For example, show
**Active · Draft changes** with **Review changes**. Name the person and
decision blocking a draft. Link straight to that decision.

Reuse the existing requests, validation, version history and receipts.
Recheck the reviewed revision and dependencies at publish time. A stale
review must show the new differences. A retry after a lost response must
return the same result without duplicate rules, calls or sends. Keep the
previous behavior running until the replacement is ready to take over.
Preserve the [continuity rules](automation-authoring.md#5-editing-live-work)
for unchanged triggers, waiting jobs and in-flight work.

**Restore version** opens the same review against current permissions
and accounts. Restoring changes future behavior. It cannot undo messages
already sent or replay past events.

Keep existing live work and pending reviews intact during rollout. Existing
review links should resolve to the corresponding decision. Defer configurable
approval policies and custom roles until a team needs them.

## Acceptance checks

- An Editor publishes a new shared Job and edits a live Voice agent in one
  review each. The same operations fail for a Viewer, including via API.
- An Editor cannot reassign a line, manage shared connections, delete an
  automation or publish actions beyond their authority through a linked plan.
- A publisher who owns the account grants access and publishes in one click.
  A wording or program revision inside the approved scope reuses consent. A broader audience using the same
  tools requires fresh consent. A different owner can decline.
- Two people publish conflicting edits concurrently. Only the reviewed
  current revision wins. Retrying the winning request creates no extra work.
- A failed publication leaves the live version usable. A successful edit
  preserves wake times, lets in-flight runs finish and applies to the next
  eligible run. A paused plan stays paused through an edit and a restore.
- A draft prepared in chat or the CLI opens directly at the same review in
  the browser. No client can let an agent publish its own draft.
