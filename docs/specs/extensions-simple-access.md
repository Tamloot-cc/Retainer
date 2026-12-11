# Extension access, simplified: spec

Status: **implemented** 2026-12-11.

Every statement about today's design was checked against the code on `main`
at `3f8c87b6`: `packages/server/src/extensions/auto-upgrade.ts`,
`extensions/service.ts`, `extensions/bindings.ts`,
`extension-runtime/admission.ts` and `packages/extension/src/index.ts`.

There are no users yet. This spec deletes rules rather than adding new ones.
It doesn't keep old installations or approvals working: §9 lists what it
replaces.

## As built

- After install the web app opens the installation detail page. The catalog card and the detail page both present waiting destinations and their approval controls as setup finishes.
- The first install still previews the displayed selections internally and commits their digest with an idempotency key. The admin clicks once. Later destination changes use the release digest, bindings revision and database IDs.
- The destination endpoint also accepts the contact creation policy. Changing it uses the same revision check and validated replan as changing a mapping.
- The build generates local development artifacts at version `1.0.0`. The production build assigns all bundles a new version from the merged main commit and hashes their manifests and executable contents.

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
  bindings describe their fields, changed the affected bundles’ contracts. Their installations could no longer
  take those releases automatically.
- Tuning: a timeout, a schedule, a tool's input schema, `serverRange`.
- Additions within what was approved: a tool or trigger with the same scopes
  and secrets, an optional setting with a default.
- Less access: dropping a scope, a function or a model use.

It also holds an upgrade when the installed release left the catalog
(`previous_release_unavailable`), when the workspace changed under the
extension (`schema_changes`, `view_changes`, `binding_changes`), when
planning raises an `AppError` (its code becomes the hold reason). Other
failures are retried. Disabled and setup-failed installations are excluded
from the pass. A read reports a stored hold for the target digest first,
otherwise `not_active` when a target exists.

First install takes two approvals when the release has a `configure` function
([extensions-configure.md](extensions-configure.md)): access, then the
reviewed plan, on the guided path. Manual setup can bypass configure.
Running configure for a target that increases access needs approval first
(configure spec §5.3). The regular upgrade can acknowledge a grant increase
with `grantChange: true` ([extensions.md](extensions.md) §7).

## 3. Access is the workspace

Installing an extension grants it what its release requests: its actor, its
scopes (`read`, `write`) and its `uses`. The grant follows the release. When
an upgrade asks for more or less, the installation takes the new release's
grant with no review.

- `granted_actor`, `granted_scopes` and `granted_uses` are set from the
  release on install and on every upgrade.
- An upgrade no longer advances `grant_generation` for a scope or actor
  change. An OAuth API call already intersects the token's scopes with the
  live grant (`src/auth/oauth-token.ts`). Two SQL functions instead require
  the credential's scopes to be a subset of `granted_scopes`
  (`c.scopes <@ i.granted_scopes`), so a narrowing ends the credential:
  `retainer_lookup_extension_key` (last defined in `drizzle/0089`) rejects
  the whole key, and `retainer_oauth_reference` (last defined in
  `drizzle/0142`, called from `accounts/auth.ts` when tokens are issued)
  marks the OAuth grant inactive, so the app's next refresh fails with
  "connect again". Change both to accept a credential that shares at least
  one scope with the grant, and return the intersection. Keep
  the transaction-time scope check in `admitInstallation`. The generation still
  advances for a change of execution model or OAuth client, which changes who
  holds the credentials, when the installed release has left the catalog
  (nothing says whether those changed, `!previous?.available` in
  `extensions/service.ts` today), and on disable, uninstall, reconnect and
  account replacement, as today.
- A **wider** grant reaches a workspace extension's next run at once: run
  credentials are minted per job from `granted_scopes`. A standalone app's
  key or OAuth credential keeps the scopes it was issued with (admission
  requires both the credential's and the installation's), so the app gets
  the new scope only with a new key or a reconnect.
  The card explains how to issue a wider key or reconnect for OAuth when
  the app needs the added scope. The release applies immediately.
- `granted_uses` also carries the calendar uses (`calendar_participants`,
  `calendar_guests`, `calendar_all`, from `manifest.calendar.qualify`). They
  follow the release like scopes; only `model` and `agent` are gated, by §4.
- Bindings still say where an extension reads and writes. They describe what
  the code does. They aren't something an admin approved, so a release that
  reads more fields or more objects applies without review. Today public CRM
  writes do use the binding plan as an allowlist: `requireStandaloneBinding`
  checks standalone writes and `requireRecordCreationBinding` also checks
  inserts from run credentials. Remove those per-field authorization checks
  from the records and memory APIs. A caller with write scope can use an
  existing workspace field without mapping it. Binding-based operations
  still resolve their declared destinations and honor §5; an explicitly
  stamped write still checks its revision and target IDs to avoid a stale write.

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
  aiConsent?: { enabled: boolean; at: string; by: Actor };
};
```

- **When it's asked.** If the setting is unset when an admin first installs an extension that
  declares `uses: model` or `agent`, the install screen asks first,
  with a notice that names Anthropic and explicitly covers all current and
  future extensions. Today’s `MODEL_USE_NOTICE` describes one extension;
  `agentUseNotice` describes the current function set. An admin can also
  turn it on or off in workspace settings. A pending install screen cannot
  overwrite a newer workspace decision: record its answer only if still unset.
- **What it covers.** Every extension, every release, every function that
  declares `model` or `agent`. There's no per-extension or per-field list.
- **When it's off.** Installs and upgrades apply with AI off, including a
  release's first use of AI. The card says AI is off. Declining or turning
  AI off records `enabled: false` so the next install doesn't ask again.
  An admin can enable it later. Tamloot can still be mapped by hand.
- **Where it's checked.** The extension worker currently issues the model
  token before invoking the handler (`worker/extensions.ts`, `issueModel`).
  With AI off, run the handler without a model token and surface
  `ai_consent_required` if it requests a model. A function can still do
  its non-AI work. Check current consent when issuing a token, including
  for a job queued before consent changed. Already-issued tokens work at
  the proxy until expiry, at most five minutes.
- For extension-originated agent tasks, check at staging and again before
  sending data to the model, including queued tasks and later turns. An
  already-dispatched request can finish. Turning AI on takes effect for new
  calls without reinstalling or releasing a held upgrade.

The setting covers extensions. Chat, recording notes, jobs and routines keep
their existing behavior.

## 5. New fields and objects

When a release adds a destination (a binding, or a field in a binding), the
upgrade decides where it goes without asking, by one rule.

| What the release adds                                       | What happens                           |
| ----------------------------------------------------------- | -------------------------------------- |
| An object it owns (`owned: true`)                           | Created                                |
| A field on an object this installation created              | Created                                |
| A new view                                                  | Created once its binding has an object |
| A field on any other object                                 | Waits for an admin                     |
| A binding to an object it doesn't own                       | Waits for an admin                     |
| A field that already has a destination in the stored plan   | Kept                                   |

"An object this installation created" is one in `extension_contributions`
for this installation. Today `resolveBindingPlan` records an object contribution
only for a declaration with `owned: true`. Record actual creation even for a
non-owned declaration, including creation after approval. Mapping an existing
object never establishes creation. Keep creation provenance separate from the
right to update publisher-managed labels or release an owned contribution.

**Waiting.** An unmapped destination is absent from the runtime mapping. The extension runs; its binding-based writes to that destination are dropped;
reads of it return nothing; a trigger on a binding that waits doesn't fire.
Required destinations can wait too: today only optional ones can be skipped
(`validateBindingPlan` in `extension-runtime/bindings.ts`). Relax the
missing-destination check for declared waiting or dismissed keys. A bundle must cope with a
destination it doesn't have.

Today `mappedWrite` rejects the whole request when even one supplied field
has no mapping. For declared waiting or dismissed outputs, skip just those
values and process the mapped ones. If the binding or a necessary lookup
is waiting, skip the operation. Keep validation for unknown keys and invalid
mapped values. Apply the same dependency rule to source ingestion and to
relations whose target binding is waiting. If a pending mapping leaves a
required record field unsupplied, skip record creation through that binding.
Do not let the planner make workspace fields nullable merely because an
extension is running with a partial plan.

The stored plan records what an admin dismissed, and a destination the
release declares that is neither mapped nor dismissed is waiting, so the
plan needs no new column. Its JSON shape changes for fields, though. Today a
skipped binding is `destinations[key] = null`, which works, but a skipped
field is only implied: absent from `destinations[key].fields` while the
stored `declarations` list it (`fromPrior` in `extensions/bindings.ts`).
Each upgrade stores the new release's declarations, so a field waiting
through one upgrade would read as dismissed on the next. A dismissed field
is stored explicitly (`fields[key] = null`); an absent one waits.
`StoredBinding.fields` becomes `Record<string, {...} | null>`, and every
reader of the stored plan's fields (`mappedWrite`, `presentBindingPlan`,
source ingestion, `binding-migration.ts`) treats `null` as
unmapped instead of reading `.id`.

A mapped field or object can't be deleted out from under a plan today. The
schema engine checks every installed plan on each schema change
(`validateInstalledBindings` in `schema-engine/engine.ts`, which calls
`validateBindingPlan`) and refuses one that leaves a mapped ID unresolved:
"Exa enrichment needs this binding. Change Exa enrichment's setup first."
That guard stays. To delete a mapped field, first remove every mapping to it. The card must
therefore allow dismissal of a mapped destination too. For an element still
managed by an installation, `refuseContributedDeletes` also blocks deletion
until its management is released. Unmapping never deletes workspace data.

So a field key in `destinations[key].fields` has three states, and a
binding key in `destinations` has the same three:

- **absent**: never decided. On a created object it's created; elsewhere it
  waits.
- **`null`**: dismissed by an admin. Never created again, even on a created
  object.
- **a stored target ID**: mapped.

`validateBindingPlan` accepts both absent and explicitly dismissed required
keys. When a partial plan cannot create records, its unsupplied non-nullable
field also cannot be a plan-validation error: skip that create operation
as above. Continue validating every target actually mapped. An unrelated
schema change must succeed while the installation waits.

Views aren't in the plan and aren't guarded. A contributed view the
workspace deleted stays deleted (`deleted_workspace`, below); nothing waits
for it.

**The prompt.** The extension's card says what waits, in one line: "Exa
enrichment wants to add Headcount and Funding to Companies." The admin can
approve it, map it to an existing field, or dismiss it. If the release has a
`configure` function, it runs on the installed release after the upgrade
(`reason: 'upgrade'`, with `newOutputs`) and its suggestions fill the prompt.
It retains configure's existing read-only CRM scope on the active
installation. Its suggestions never change the live plan on their own.

**After approval** create or map the destination and advance the plan revision.
For a workspace extension, reuse the same-release re-plan lifecycle under
the installation lock: fence the old generation, enter `upgrading`, and
queue setup in that transaction. Merely queuing an install hook on an
active installation would reuse its generation's lifecycle dedupe key,
and admission only allows setup in `installing` or `upgrading`. Today setup gets
`previousVersion`; `newOutputs` is a configure input. To support targeted
backfill, add the approved binding and field keys to the setup input. A
standalone app reads its updated plan and revision through the bindings API.

**Workspace changes are kept.** A field an admin dismissed isn't recreated,
and a view the workspace deleted isn't either. A destination an admin moved
stays where they moved it. Today a changed plan or new schema operations can hold an upgrade. A
deleted contributed view already stays deleted (`deleted_workspace` in
`extensions/service.ts`), without a view-change hold.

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

A value that cannot be fetched again may stay missing permanently. This is
an accepted cost of running before approval.

## 6. When an upgrade can't apply

The automatic pass applies every upgrade except these. Each one leaves the
installation pinned to its current release, with a reason on its card
and in `availableUpgrade`. The pass skips it until the cause changes, using
the `upgrade_held_digest` and `upgrade_held_reason` columns it uses today.

| Reason             | When                                                                                | What resolves it                 |
| ------------------ | ----------------------------------------------------------------------------------- | -------------------------------- |
| `input_required`   | Missing required installation input, or a retained setting that needs a replacement | An admin supplies it; it applies |
| `upgrade_conflict` | A structural change the schema engine refuses                                       | The publisher fixes the release  |

A held release keeps running while its executable is still deployed. When
the old release has left the catalog, its workspace jobs cannot run until
the hold is resolved. These holds precede the release change. A failure
in the new version's setup after commit follows the existing lifecycle
(`disabled` with the setup error on upgrade); it does not roll back to the
previous version.

Today `autoUpgrade` passes the old settings unchanged, and `plan` rejects
unknown keys, wrong types and absent required values. Build the target's
installation settings before validation: keep valid stored values, drop
removed keys and use declared defaults for new ordinary settings. If a
retained value is invalid, ask for a replacement instead of silently
overwriting an admin's choice. `input_required` names the affected keys.
Member connection settings and provider-generated secrets are never admin
inputs on this card.

A structural conflict is one like an incompatible field type. Only
deterministic input or schema conflicts become digest holds. A transient
error in the upgrade transaction rolls it back and leaves it eligible for
retry. Setup runs after that transaction commits. Supplying missing input retries the held digest
through the upgrade route. A new target digest is tried afresh.

The `downgraded` hold stays: when a person moves an installation to an older
release through the upgrade route, the newest release is held so the pass
doesn't undo their choice within minutes (`setHold` in
`extensions/service.ts`). It's a person's choice, not an approval. The next newer digest is eligible.

A disabled or failed installation doesn't upgrade in the background. It
upgrades when an admin turns it back on, to the newest release, with the same
rules.

One exception. Today an upgrade whose setup fails leaves the installation
`disabled` (`extension-runtime/lifecycle.ts`, `setup_kind = 'upgrade'`), the
same state an admin's disable leaves. With upgrades reaching every
workspace within minutes, one broken release would turn the extension off
everywhere, and the publisher's fixed release would reach no one until each
admin turned it back on. An installation that an upgrade's setup disabled
therefore stays due: the pass applies the next newer release and runs its
setup, and if that succeeds the installation is `active` again. The
installation records why it's disabled (setup failure or an admin), so an
admin's disable still stops background upgrades. Disables for reconnect
(`source_verification_required`, `webhook_binding_required`) aren't setup
failures eligible for automatic recovery and still wait for the admin.
Make the same eligibility change in the SQL discovery function
(`retainer_extension_upgrades_due`) and the service's recheck under lock.
An explicit disable clears eligibility even if the row is already disabled;
otherwise a pass that discovered it before the click could turn it back on.

Every other hold reason is removed: `release_changes`,
`previous_release_unavailable`, `schema_changes`, `view_changes`,
`binding_changes` and `not_active`.

`POST /v1/extensions/:id/upgrade` stays, for a human admin to apply a stopped
upgrade with the missing input. Bind the request and any staged secrets to
the displayed target digest. Recheck it under lock: if a newer release has
already applied, an old card must not downgrade it. Explicit rollback is a
separate intent. The upgrade no longer takes `grantChange`, `accessOnly`
or a reviewed plan digest.

## 7. First install

One screen, one click, by a human admin:

1. **Install.** The screen shows what the extension does, its settings and
   secrets, and the AI question if the workspace hasn't answered it (§4). For
   a release with destinations on objects it doesn't own, it shows the
   proposed destinations from the manifest's defaults, which the admin can
   change before clicking. The click approves the displayed selections.
   Today the planner also merges stored agent proposals and configure
   suggestions. Neither may fill an unset choice behind the admin's back,
   on install or on an automatic upgrade.
2. **Active.** The installation goes straight to `installing` and then
   `active` after successful setup (a ready standalone app goes directly
   to `active`). Owned objects and their fields are created. Destinations the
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
only on the installed release. A human admin can approve, map or dismiss
destinations (including a previously mapped destination) via `POST /v1/extensions/:id/bindings`, with the
displayed release digest, bindings revision, selected keys and choices.
Under the same schema and installation locks as upgrades, re-read the plan
and validate the selected changes against the live schema. Identify a
selected existing object or field by its stable ID: an unmapped field can
be renamed and its old name reused without changing the bindings revision.
If the selected ID disappeared or became ineligible, refresh the prompt
instead of mapping to a different field with the same name. A stale prompt
returns a conflict and the card refreshes. Suggestions never apply choices.
Dismissing a mapped destination updates the runtime mapping and advances its
revision, so an older stamped write cannot use the former target. Dismissal
does not schedule a backfill. The admission exception for a `configure` job
on another release (configure spec §5.4) goes.

`GET /v1/extensions` and `GET /v1/extensions/:id` report:

- `availableUpgrade` only while an upgrade is stopped, with its §6 reason.
  The `automatic` and `needs_approval` modes go.
- `waiting`: the destinations that wait, with a kind (binding or field), stable key,
  label and optional suggestion.

MCP's `list_extensions` and `get_extension` show the same two. No new tools.

Web (`packages/web/src/routes/extensions/`):

- The card shows "Updated to 1.2" for a day after an upgrade, the waiting
  prompt when there is one, and a stopped upgrade's reason with the input it
  needs. Use the last successful version change for the one-day window. The
  pass also touches `updated_at` on retries. The upgrade review screen goes.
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
  that omits it. The workspace notice describes the same data transfer for all extensions.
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
  a field or binding on another object waits; a dismissed field on a created
  object isn't recreated.
- `validateBindingPlan` treats an absent required key as waiting, and still
  reports a mapped ID that doesn't resolve.

Integration, against real Postgres:

- Narrow a read/write grant to read. The same key and a refreshed OAuth
  token can read and cannot write. Changing the OAuth client ends its grant.
- A write-scoped standalone key and workspace run can each create a record
  on an existing object outside their bindings. A stale stamped write still
  fails, and a mapped write still skips a waiting output.
- A write to a waiting destination is dropped; approving it creates the
  field, advances the plan revision and runs setup with the new fields.
- A required destination can wait, and a trigger on a waiting binding
  doesn't fire. While it waits, an unrelated schema change in the workspace
  succeeds; deleting a mapped field is still refused until it's dismissed.
- With AI off, an upgrade adding model or agent use applies. Its non-AI
  work succeeds. New model calls and extension agent tasks are refused.
  Cover a queued task, an already-issued token and enabling AI afterwards.
- Race an upgrade against approval from the old card. If the upgrade wins,
  the stale approval creates nothing. If approval wins, the upgrade keeps
  its mapping. Replaying approval never queues a second setup for it.
- A field that waited through one upgrade still waits after the next; a
  dismissed one stays dismissed.
- An upgrade from a release that left the catalog applies, and ends a
  standalone app's credentials.
- An upgrade whose setup fails disables the installation; the next newer
  release applies on the pass and makes it `active` again. An installation
  an admin disabled stays on its release, including when the admin disables
  an already-failed installation between discovery and the pass's recheck.

Web (`pnpm test:web`): one-click install of an extension with only owned
objects; install with a waiting destination and its prompt; the AI switch.

## 11. Delivery

One PR: server, extension package, web, MCP, and these doc edits. Publish rebuilt bundles with new versions and digests. Once deployed,
the pass picks up eligible installations on its normal schedule (§6).
