# Extension access, simplified: spec

Status: **proposed** 2026-12-11.

Every statement about today's design was checked against the code on `main`
at `ba28eb61`: `packages/server/src/extensions/auto-upgrade.ts`,
`extensions/service.ts`, `extensions/bindings.ts`,
`extension-runtime/admission.ts` and `packages/extension/src/index.ts`.

There are no users yet. This spec deletes rules rather than adding new ones.
It doesn't keep old installations or approvals working: §9 lists what it
replaces.

## 1. The change on one page

Today an admin approves an extension's access when they install it, and again
on almost every upgrade. An upgrade applies on its own only when the new
release changes code alone (§2). Nobody asked for that control, and it puts an
admin in the way of every release.

The new rules:

1. **Installing grants access to the whole workspace.** An admin who installs
   an extension lets it read and write the workspace's data. Nothing lists the
   fields it may read or send, so it doesn't need approval to read or send more.
2. **AI is asked once per workspace.** Sending workspace data to a model
   (`uses: model` or `agent`) is the one permission an admin gives. They give
   it once, and it covers every extension.
3. **Upgrades always apply.** The extension runs the newest release a few
   minutes after it deploys. No admin approves a release.
4. **New fields and objects:** an extension adds fields to **its own objects**
   without asking. Anything it wants to add to an object it doesn't own
   (People, Companies, another extension's or the workspace's own) **waits**
   for an admin's one-click approval. Meanwhile the extension runs without it.
5. **An upgrade stops only when it can't apply:** it needs a value only a
   person can give (an API key, a required setting) or it conflicts with the
   schema. The card names what's missing. It never asks for approval.

The approval machinery goes: the release contract comparison, the access
approvals table, the `configuring` state, the `grantChange` flag and the
cross-release `configure` runs.

## 2. Today

The automatic pass (`auto-upgrade.ts`) compares two manifests with only the
version, the package digest and each function's handler digest removed
(`releaseContract`). Any other difference holds the upgrade as
`release_changes`. So all of these wait for an admin today:

- Text only: an extension's description, a function's description, a
  setting's label or help, a binding field's description. #189, which made
  bindings describe their fields, changed every extension's contract and held
  every installation.
- Tuning: a timeout, a schedule, a tool's input schema, `serverRange`.
- Additions within what was approved: a tool or trigger with the same scopes
  and secrets, an optional setting with a default.
- Less access: dropping a scope, a function or a model use.

It also holds an upgrade when the installed release left the catalog
(`previous_release_unavailable`), when the workspace changed under the
extension (`schema_changes`, `view_changes`, `binding_changes`), when
planning fails, and when the extension is off (`not_active`).

First install takes two approvals when the release has a `configure` function
([extensions-configure.md](extensions-configure.md)): access, then the
reviewed plan. An upgrade that asks for more access needs its own access
approval first (configure spec §5.3), and a release that increases scopes
needs `grantChange: true` ([extensions.md](extensions.md) §7).

## 3. Access is the workspace

Installing an extension grants it what its release requests: its actor, its
scopes (`read`, `write`) and its `uses`. The grant follows the release. When
an upgrade asks for more or less, the installation takes the new release's
grant with no review.

- `granted_actor`, `granted_scopes` and `granted_uses` are set from the
  release on install and on every upgrade.
- An upgrade no longer advances `grant_generation` for a scope or actor
  change. Admission already checks each credential's scopes against the
  installation's current ones (`extension-runtime/admission.ts:179`), so a
  narrower grant takes effect at once without ending credentials. It still
  advances for a change of execution model or OAuth client, which changes who
  holds the credentials, and on disable, uninstall, reconnect and account
  replacement, as today.
- Bindings still say where an extension reads and writes. They describe what
  the code does. They aren't something an admin approved, so a release that
  reads more fields or more objects applies without review.

Data an extension sends to its own provider (Exa, treg, a mail or calendar
API) is part of what the extension does, and the install is the consent to
it. The extension's description says what it does. Retainer has no way to
see that traffic, so it doesn't ask about it separately.

## 4. AI consent, once per workspace

A human admin turns AI on for the workspace once. It's stored in
`workspaces.settings`:

```ts
type WorkspaceSettings = {
  // ...today's settings
  /** Extensions may send workspace data to a model. Unset means not yet asked. */
  aiConsent?: { at: string; by: Actor };
};
```

- **When it's asked.** When an admin first installs an extension that
  declares `uses: model` or `agent`, the install screen asks first, with
  today's notice (`MODEL_USE_NOTICE`, `agentUseNotice`). An admin can also
  turn it on or off in workspace settings.
- **What it covers.** Every extension, every release, every function that
  declares `model` or `agent`. There's no per-extension or per-field list.
- **When it's off.** The model proxy and agent admission refuse with
  `ai_consent_required`. An upgrade that would start using a model where the
  installed release doesn't waits with that reason (§6), so the extension
  keeps working as it did. An install of an extension that needs a model
  asks for consent first.
- **Turning it off later** stops model calls at once. Installations stay as
  they are; their model calls fail with `ai_consent_required` until it's on
  again.

This covers extensions. Chat, recording notes and routines are started by a
person who sees that they use AI; they don't change.

## 5. New fields and objects

When a release adds a destination (a binding, or a field in a binding), the
upgrade decides where it goes without asking, by one rule.

| What the release adds                                       | What happens                           |
| ----------------------------------------------------------- | -------------------------------------- |
| An object it owns (`owned: true`)                           | Created                                |
| A field on an object this installation created              | Created                                |
| A view                                                      | Created                                |
| A field on any other object                                 | Waits for an admin                     |
| A binding to an object it doesn't own                       | Waits for an admin                     |
| A field that already has a destination in the stored plan   | Kept                                   |

"An object this installation created" is one in `extension_contributions`
for this installation: an owned object, or one an admin chose to create for
the extension on install.

**Waiting.** A destination that waits works the way a skipped optional field
does today. The extension runs; its writes to that destination are dropped;
reads of it return nothing; a trigger on a binding that waits doesn't fire.
Required destinations can wait too: today only optional ones can be skipped
(`extensions/bindings.ts`), and that check goes. A bundle must cope with a
destination it doesn't have.

The stored plan records what an admin dismissed as `skip`. A destination the
release declares that is neither mapped nor skipped is waiting, so the plan
needs no new column.

**The prompt.** The extension's card says what waits, in one line: "Exa
enrichment wants to add Headcount and Funding to Companies." The admin can
approve it, map it to an existing field, or dismiss it. If the release has a
`configure` function, it runs on the installed release after the upgrade
(`reason: 'upgrade'`, with `newOutputs`) and its suggestions fill the prompt.
It runs on the active installation with that installation's access, so it
needs no approval of its own.

**After approval** the destination is created or mapped, the plan revision
advances and setup runs again with `previousVersion` and the newly approved
fields, as a re-plan does today (configure spec §5.5).

**Workspace changes are kept.** A field or view the workspace deleted isn't
recreated: it becomes a waiting destination. A destination an admin moved
stays where they moved it. Today these hold the upgrade (`schema_changes`,
`binding_changes`).

### 5.1 Values made before approval

Between the upgrade and the admin's approval, the extension's new code is
already running. Say enrichment now finds a company's headcount. It finds 40
for Acme, but the Headcount field doesn't exist yet, so the 40 has nowhere to
go and is dropped. When the admin approves the field the next day, Acme's
Headcount is empty, even though the extension found the number once.

It fills in the next time the extension handles Acme. Setup also runs when
the admin approves (above), and an extension that wants to fill the records
it already handled starts that there. Whether it does is the extension's
choice. Retainer doesn't keep the dropped values, which would need a buffer
for writes that might never be approved.

So it isn't a real concern: the gap lasts only until approval, and a re-run
or a setup backfill closes it.

## 6. When an upgrade can't apply

The automatic pass applies every upgrade except these. Each one leaves the
installation on its current release, still running, with a reason on its card
and in `availableUpgrade`. The pass skips it until the cause changes, using
the `upgrade_held_digest` and `upgrade_held_reason` columns it uses today.

| Reason                | When                                                    | What resolves it                 |
| --------------------- | ------------------------------------------------------- | -------------------------------- |
| `input_required`      | A new required setting with no default, or a new secret | An admin supplies it; it applies |
| `upgrade_conflict`    | A structural change the schema engine refuses           | The publisher fixes the release  |
| `ai_consent_required` | It starts using a model or the agent, and AI is off     | An admin turns AI on; it applies |

A structural change is one like a field's type changing. "Starts using" means
the release declares `model` or `agent` where the installed one doesn't.

A disabled or failed installation doesn't upgrade in the background. It
upgrades when an admin turns it back on, to the newest release, with the same
rules.

Every other hold reason is removed: `release_changes`,
`previous_release_unavailable`, `schema_changes`, `view_changes`,
`binding_changes` and `not_active`.

`POST /v1/extensions/:id/upgrade` stays, for a human admin to apply a stopped
upgrade with the missing input. It no longer takes `grantChange`, `accessOnly`
or a reviewed plan digest.

## 7. First install

One screen, one click, by a human admin:

1. **Install.** The screen shows what the extension does, its settings and
   secrets, and the AI question if the workspace hasn't answered it (§4). For
   a release with destinations on objects it doesn't own, it shows the
   proposed destinations from the manifest's defaults, which the admin can
   change before clicking.
2. **Active.** The installation goes straight to `installing` and then
   `active`. Owned objects and their fields are created. Destinations the
   admin left unset wait (§5).
3. **Suggestions.** A release with `configure` runs it on the active
   installation (`reason: 'install'`). Its suggestions fill the waiting
   destinations' prompt, which the install screen keeps open while it runs.
   The admin approves in one click, or later from the card.

The `configuring` state goes, with its 14-day expiry, the "pin first-install
consent" rule (configure spec §4.3) and the turn-on route. An extension that
needs nothing outside its own objects installs in one click and is done.

Agents and admin keys can still preview an install; only a human admin
commits one, as today.

## 8. Data, API and screens

Through `packages/server/src/db/schema.ts` and `pnpm db:generate`:

- `WorkspaceSettings` gains `aiConsent` (§4).
- `extension_installations.state` drops `configuring`.
- `extension_access_approvals` is dropped.
- `extension_suggestions` stays, for the waiting destinations' prompt.

Removed routes: `POST /v1/extensions/:id/access`,
`POST /v1/extensions/:id/turn-on`, and the `accessOnly` and `grantChange`
inputs. `POST /v1/extensions/:id/configure` stays for "Suggest again" and runs
only on the installed release. The admission exception for a `configure` job
on another release (configure spec §5.4) goes.

`GET /v1/extensions` and `GET /v1/extensions/:id` report:

- `availableUpgrade` only while an upgrade is stopped, with its §6 reason.
  The `automatic` and `needs_approval` modes go.
- `waiting`: the destinations that wait, each with its binding, field, label
  and suggestion, if any.

MCP's `list_extensions` and `get_extension` show the same two. No new tools.

Web (`packages/web/src/routes/extensions/`):

- The card shows "Updated to 1.2" for a day after an upgrade, the waiting
  prompt when there is one, and a stopped upgrade's reason with the input it
  needs. The upgrade review screen goes.
- The install screen is §7's single screen.
- Workspace settings gain the AI switch.

## 9. What this replaces

- [extensions.md](extensions.md) §7: "Automatic upgrades require an unchanged
  contract and keep the approved plan"; "No release automatically increases
  scopes"; the `grantChange` paragraph. The `grant_generation` paragraph keeps
  its list except scope and actor changes.
- [extensions-configure.md](extensions-configure.md): the two approvals (§1,
  §4), the `configuring` state (§3), cancel and expiry (§4.4), the upgrade
  rules (§5.1 to §5.4) and the tables and routes they need (§6).
  `configure` itself, its suggestions and "Suggest again" (§2, §5.5) stay.
- [extensions-model-calls.md](extensions-model-calls.md) §3.1: model use as a
  per-installation grant approved with access, and the manual Tamloot install
  that omits it. The notice text stays, on the workspace consent.
- `auto-upgrade.ts`: `releaseContract`, `contractHash`, `releaseHold` and
  every hold reason but §6's.

Kept, because they keep data correct rather than ask permission: the `Actor`
on every write, generation fencing during an upgrade, the schema engine's
checks, the presentation override layer (an edited label or view wins), the
member `consent` settings that share one person's account with the workspace,
and reconnect.

## 10. Tests

Unit (`auto-upgrade.test.ts`):

- A release that changes text, timeouts, tools, scopes, actor or uses applies.
- Each §6 reason stops it, and only those.
- Destinations: owned object, field on a created object and view are created;
  a field or binding on another object waits; a deleted owned field waits.

Integration, against real Postgres:

- An upgrade that narrows scopes keeps a standalone credential working with
  the narrower scopes, and one that changes the OAuth client ends it.
- A write to a waiting destination is dropped; approving it creates the
  field, advances the plan revision and runs setup with the new fields.
- A required destination can wait, and a trigger on a waiting binding
  doesn't fire.
- With AI off, the model proxy refuses `ai_consent_required`; an upgrade
  that adds model use waits and applies once AI is turned on.
- Concurrent: the automatic pass and an admin approving a waiting destination
  on the same installation end with one plan revision and one setup run.

Web (`pnpm test:web`): one-click install of an extension with only owned
objects; install with a waiting destination and its prompt; the AI switch.

## 11. Delivery

One PR: server, extension package, web, MCP, and these doc edits. Every
bundle is rebuilt. After it deploys, the pass upgrades every installation
held today within a few minutes, including the hosted ones waiting for a
reviewed upgrade.
