# Removing `forget`

**Proposed 29 November 2026.** PR 1 (#247) shipped on 29 November 2026.
PR 2 adds migrations 0171 (data and privileges) and 0172 (schema) and
removes every reader marked "until PR 2" below.

Remove `forget`, the hard delete for privacy
requests, together with everything that exists only to support it. Nothing
replaces it: no lighter hard delete, and no frozen copy left in the code.
The two smaller deletions of personal memory go with it: the "Clear all"
button, and the cleanup when a person leaves a workspace.

Read with `ARCHITECTURE.md` §2.1, which this spec rewrites.

## 1. Decision

- **Remove it entirely.** The endpoint, the web action, the SDK method, the
  suppression list, the event identity tombstones, the privacy lock, and the
  erasure hooks in extensions, routines, sources and files all go.
- **No lighter version.** A hard delete without the suppression list keeps
  the hardest code (the cascade across events, claims, files and sources)
  and gives a privacy button that the next source sync undoes.
- **No freeze.** Code left in place while new features stop honouring it
  makes the promise false without anyone noticing.
- **Personal memory follows the same rule.** A person removes their own
  facts one at a time. "Clear all" goes, and leaving a workspace no longer
  deletes the person's memory there. Nobody asked for either.
- **It returns only for a real request** from a paying customer, designed
  then from what that request needs (§12). Until then an erasure request is
  handled with manual SQL.

Retainer has no users, and nobody has asked for erasure. Existing
suppressions, tombstones and published SDK methods get no compatibility
path.

## 2. Why

`forget` makes four promises: wipe the record, wipe the events it took part
in, never let its emails, phones or events be stored again, and clear every
place that might hold a copy. The last two reach into every feature.

- **A workspace-wide lock with one user.** `forget` is the only code that
  takes the privacy lock exclusively. Every record write takes it shared,
  and so do 17 other call sites in workers, the schema engine, extensions,
  routines, agent tasks and files.
- **Checks on every write.** Record writes, participant matching, event
  logging, source sync and Gmail import check the suppression list or the
  tombstones.
- **A secret that can block writes.** Once a workspace has used `forget`, a
  missing or wrongly rotated `RETAINER_SUPPRESSION_KEY` makes logging an
  event, or writing an email or phone, fail with `503`.
- **States that exist only for it.** A routine run can end as `erased`, an
  extension job can be cancelled with the code `privacy_erased`, a source
  item can be `erased`, a participant `suppressed`, and a change a `forget`.
- **A section in every spec.** Routines, the workspace agent, extensions,
  comments, personal memory and routine enrollments each had to answer
  "what does `forget` do here". The agent spec reversed its answer during
  review.
- **Size.** About 850 lines of source that only `forget` calls, about 1,000
  lines of dedicated tests, and about 87 test cases in 39 files.

It also does not deliver its promise. `ARCHITECTURE.md` calls it "a deletion
workflow, not a guarantee": it does not reach agent chats, and mentions in
other records' facts are only listed for review. It is blunt as well: one
`forget` clears every routine's stored results in the workspace, cancels or
requeues every running extension job and deletes whole shared events.

## 3. What goes

| What                          | Where it lives today                                       |
| ----------------------------- | ---------------------------------------------------------- |
| `POST /v1/records/:id/forget` | `api/routes/records.ts`, `records/service.ts`              |
| The erase itself              | `privacy/forget.ts`                                        |
| Suppression list and key      | `privacy/suppression.ts`, `config.ts`, `suppressions`      |
| Event identity tombstones     | `privacy/suppression.ts`, `event_identity_tombstones`      |
| The privacy lock              | `db/tx.ts` and every caller                                |
| Extension erasure             | `privacy/extension-erasure.ts`                             |
| Source erasure                | `sources/erasure.ts`, state `erased`, `source_erased`      |
| Routine erasure               | `eraseRoutineContent`, status `erased`, `run_erased`       |
| File erasure on `forget`      | `collectFileErasure`, `eraseFileReferences`                |
| File erasure status           | `POST /v1/files/erasure-status`                            |
| Private derivatives           | SQL function `retainer_erase_private_derivatives`          |
| Web action                    | "Erase for privacy…", `ForgetDialog`, `ForgetReport`       |
| SDK                           | `client.forget()`, `client.fileErasureStatus()`            |
| Personal "Clear all"          | `POST /v1/records/me/forget`, `clearMyMemory`, its button  |
| Cleanup on leaving            | The `deletePersonalMemory` call in `workspaces/leaving.ts` |
| Personal memory deletion      | `privacy/personal.ts`                                      |
| Deletion audit log            | `deletion_audit_log`, written only by the code above       |
| Source participants           | `source_participants`, read only by source erasure         |
| Erasure database role         | `retainer_erasure`, its grants and policy exceptions       |

The file erasure status endpoint goes because only the `forget` response
hands out the deletion IDs it takes.

## 4. What stays

None of these depend on `forget`:

- **The trash.** `DELETE /v1/records/:id` soft-deletes, as today.
- **Deleting an event**, which retracts the claims that cite it.
  `event_retracted` still answers a re-log of a deleted event.
- **Source deletion.** An item deleted upstream is kept or retracted by the
  installation's `onSourceDelete` choice. The states `deleted` and
  `retracted` and the codes `source_deleted` and `source_retracted` stay.
- **File cleanup.** Expired uploads, the `file_deletions` queue, the file
  worker and the file states `erasing` and `erased`.
- **Removing a personal fact.** A person removes facts about themselves one
  at a time, as today. This hides the fact. It is not a hard delete: the
  profile, its private notes and stored responses stay.
- **The rest of leaving a workspace.** The person's API keys there are
  revoked for good, their connections are disconnected, and they are
  refused while they are not a member, as today.
- **Agent session deletion** and its SQL function.
- **Workspace deletion** and the purge 7 days later.

Helpers that `forget` shared with these stay: `releaseAndRecompute`,
`lockRecordsForUpdate`, `retractEventClaims`, `inboundRelationFields`,
`queueFileErasure` and the `assertion_dependencies` table.

## 5. Behaviour after the removal

- **Removing one record:** delete it. It is hidden and stays in the
  database.
- **Removing everything:** delete the workspace.
- **A real erasure request before the feature returns:** the operator
  handles it by hand in the database. This is a known gap, not a workflow.
- **Records and participants:** any email or phone can be written. The
  `409 suppressed` error and the participant reason `suppressed` no longer
  occur.
- **Events and sources:** an identity is refused only while its deleted
  event or source item still exists. `source_erased` no longer occurs once
  PR 2 has removed the leftover erased items (§10).
- **Retries of old imports:** in a workspace that used `forget`, retrying
  an import that once left out a suppressed attendee can answer
  `source_revision_conflict`, because the stored digest was made without
  that attendee. Accepted: only test data is affected.
- **Configuration:** the two suppression key variables are ignored, and no
  write fails because of them.
- **Earlier erasures:** the suppression list and tombstones are dropped, so
  a person or event forgotten before can be imported again.
- **Resetting your own memory:** remove the facts one at a time. There is
  no single button.
- **Leaving a workspace:** the person's personal memory there stays stored.
  It stays private to them, so nobody else can read it, and they see it
  again if they are added back. A stored response private to them can also
  replay then, until its key expires. Deleting the workspace, or the
  person's account, removes it.

## 6. Code changes

Paths are under `packages/server/src` unless they name another package.
Everything here lands in PR 1, except code that reads data `forget` left
behind. That code is marked "until PR 2" and goes after the migration has
cleaned the data (§10).

**Server, deleted files:** the whole `privacy/` folder (`forget.ts`,
`suppression.ts`, `extension-erasure.ts`, `personal.ts`) and
`sources/erasure.ts`. The folder also leaves the layer list in
`scripts/check-layers.mjs`.

**Server, edited:**

- `records/service.ts`, `api/routes/records.ts`: remove `forget` and both
  routes, `:id/forget` and `me/forget`.
- `memory/service.ts`: remove `clearMyMemory`.
- `workspaces/leaving.ts`: remove the personal memory deletion. Revoking
  keys and disconnecting connections stay, with the switch to the runtime
  role and the workspace scope that disconnecting needs.
- `records/write.ts`, `records/merge.ts`: remove `checkSuppressed` and
  `skipSuppressionCheck`.
- `memory/event-links.ts`: remove the suppression check and the `erased`
  participant flag.
- `memory/events.ts`: remove the tombstone check in `logEvent`.
- `sources/service.ts`, `sources/gmail.ts`, `sources/reserve.ts`,
  `sources/tasks.ts`: remove the suppression and tombstone checks and the
  `erased` task count. Remove `sourceIdentityChannel` and
  `taskIdentityChannel` (`sources/policy.ts`), which only named tombstones.
- `sources/service.ts`, `api/routes/gmail.ts`: stop writing
  `source_participants`. The prepare request and its job and fence checks
  stay, so installed runners keep working.
- Until PR 2: an `erased` source item, or one without an external ID, is
  still refused with `source_erased` in `usable()` (`sources/service.ts`)
  and in `sources/reserve.ts`, and still left out of the queue
  (`extension-runtime/queue.ts`). The account check in `usable()` stays for
  good.
- `db/tx.ts`: remove the privacy lock class, `lockPrivacyShared` and the
  `privacy` member of `WriteLocks`. `lockForWrite` takes the schema lock
  only.
- Callers of the privacy lock: `records/service.ts` (the `privacy` option),
  `records/rebuild-search.ts`, `schema-engine/engine.ts`,
  `extensions/service.ts`, `extension-runtime/queue.ts`,
  `routines/matcher.ts`, `agent-runtime/tasks.ts`, `changes/service.ts`,
  `files/service.ts`, `sources/service.ts`, `workspaces/leaving.ts`,
  `workspaces/upgrade.ts`, `workspaces/binding-migration.ts` and the
  workers `changes`, `consolidate`, `files` and `routines`.
- `routine-runtime/admission.ts`: remove `eraseRoutineContent` and the
  `run_erased` refusal.
- `files/erasure.ts`: keep `queueFileErasure`; remove the other two
  functions. `files/service.ts`, `api/routes/files.ts`: remove the erasure
  status read and route.
- `changes/collect.ts`: remove `erase()` and stop writing the `forget`
  operation. Until PR 2, `changes/service.ts` keeps `forget` among the
  operations that outlive their record, so an old change still reads.
- `config.ts`: remove both suppression key variables.
- `mcp/tools/write.ts`, `mcp/tools/changes.ts`: tool descriptions stop
  mentioning `suppressed`, erased sources and erased content.
- Comments that explain `forget`: `comments/service.ts`, `errors.ts`,
  `memory/service.ts`, `memory/facts.ts`, `scripts/check-layers.mjs`.

**Other packages:**

- `shared`: remove `ForgetResult` and "erase personal data" from the admin
  role's description. Until PR 2: the `suppressed` reason, the `erased` run
  status with `run_erased`, and the `forget` change operation.
- `sdk`: remove `forget()`, `clearMyMemory()` and `fileErasureStatus()`.
  Until PR 2: `source_erased`.
- `extension`: remove the `erased` count from the task sync result.
- `runner`: until PR 2, the `source_erased` branches in the Tamloot,
  Granola and Gmail runners. Installed bundles keep working and are rebuilt
  with each extension's next release.
- `web`: remove the erase action and `canErase` (`records/actions.tsx`),
  `ForgetDialog` and `ForgetReport` (`records/record-actions.tsx`),
  `forgetConfirmation` (`records/write-model.ts`), the "erased for privacy"
  wording on events (`events/event.tsx`, `events/event-details.tsx`), the
  "Clear all" button and its dialog, and the line "It is deleted if you
  leave this workspace" (`accounts/memory.tsx`). Until PR 2: the `erased`
  run labels (`routines/model.ts`) and the `suppressed` participant label.
- `apps/docs`: remove `forget-person`, the `me/forget` operation and the
  file erasure status operation from `lib/rest-contract.ts`, and update
  `test/export.test.mjs`.
- The OpenAPI snapshot `apps/docs/lib/api-schemas.json` is generated from
  `packages/server/test/api/openapi-schemas.ts` and `openapi-responses.ts`.
  PR 1 removes their `forget` and file erasure status entries. PR 2 removes
  `suppressed` from the reason list. Each PR regenerates the snapshot and
  runs its parity test.
- `docker/compose.yml`, `docker/compose.extensions.yml`, `.env.example` and
  the four Compose test scripts: remove the suppression key variables.

## 7. Database

Two migrations in PR 2 (§10): a custom one for data and security, then a
generated one for the schema. The generated one is never edited by hand.

**Custom migration, in this order:**

1. Rewrite the rows `forget` left behind (table below). They are leftovers
   from testing it.
2. Clear `source_item_id` on the extension jobs and files that cite an
   erased source item, because those two foreign keys do not cascade. Then
   delete the erased source items. Their receipts, revisions, tasks and
   webhook receipts cascade.
3. Drop the function `retainer_erase_private_derivatives`. Remove the
   `retainer_erasure` role's exception from the seven row-level security
   policies that carry it, and revoke its grants. The ordinary workspace
   and person policies stay as they are. The role itself stays, with no
   privileges: roles belong to the cluster, and dropping it in a migration
   races with other databases migrating at the same time. An administrator
   may drop it once every database on the cluster has upgraded.
4. Revoke the runtime role's `DELETE` on `comments`, which only `forget`
   used.
5. Replace the event record trigger so that `channel` and `external_id` can
   no longer be changed at all. Today it lets them be cleared.

| Leftover rows                                       | Become    |
| --------------------------------------------------- | --------- |
| `routine_runs.status` is `erased`                   | `stopped` |
| `record_changes.operation` is `forget`              | `delete`  |
| `extension_jobs.change_snapshot` operation `forget` | `delete`  |
| `event_links.unmatched_reason` is `suppressed`      | Deleted   |
| `source_items.state` is `erased`                    | Deleted   |

A suppressed participant link has no handle and no record, so it is deleted
rather than relabelled.

**Generated migration:**

- Drop the tables `suppressions`, `event_identity_tombstones`,
  `deletion_audit_log` and `source_participants`.
- Remove the value from each of the four check constraints: `erased` for
  routine runs and for source items, `forget` for record changes and
  `suppressed` for event links.
- Drop `source_items_erased_identity` and make `source_items.external_id`
  `NOT NULL`.

Settled while reviewing:

- The codes `privacy_erased`, `run_erased` and
  `privacy_setup_restart_required` are not listed in any constraint. Old
  rows keep them as text.
- A leftover run rewritten to `stopped` shows the description "paused or
  archived". Accepted for test leftovers.
- `event_records.channel` and `external_id` stay nullable, for events whose
  identity was already cleared.

The upgrade is tested against a database populated on the schema before it.

## 8. Docs

- **`ARCHITECTURE.md`:** rewrite §2.1 to describe the trash, event
  retraction and workspace deletion. Remove the privacy lock from the
  locking rules, the four tables from the table list, the routes from the
  API table and `forget` from the test layers. Add erasure to "not in v1"
  with the list in §12.
- **Guides:** `README.md`, `FRONTEND.md`, `docs/rest-api.md`,
  `docs/sdk.mdx`, `docs/self-hosting.md`, `docs/files.md`,
  `docs/extensions-execution.md` and
  `docs/guides/upgrades-and-backups.md`, which tells operators to keep the
  suppression key.
- **Specs:** remove or reword every statement that `forget` does something.
  Most are in `extensions.md`, `agent.md`, `extensions-implementation.md`,
  `user-and-workspace-memory.md`, `schema-events-and-history.md`,
  `routines.md`, `extensions-tamloot-implementation.md`, `modules.md`,
  `comments.md`, `accounts-and-access.md` and `routine-enrollments.md`.
  The enrollments proposal loses its `erased` state. The personal memory
  spec loses "Clear all" and rule M8's deletion on leaving.
- **Specs that promise erasure in other words:** `extensions-gmail.md`
  (suppressing a re-import), `booking-extension.md`,
  `booking-implementation.md`, `context-menu.md`,
  `extensions-configure.md` and `cli.md`. Current promises are reworded.
  Records of past reviews stay as history.
- **`CHANGELOG.md`:** a "Removed" entry. Earlier entries stay as history.
- **Tracked pages:** update and republish `artifacts/architecture` and
  `artifacts/modules`.

## 9. Tests

Paths are under `packages/server` unless they name another package.

- **Deleted:** `test/db/forget.test.ts`, the `forget` half of
  `test/api/merge-forget.test.ts` and of `e2e/merge-erase.spec.ts`. The
  merge halves stay. The "Clear all" cases in the two personal memory test
  files and in `e2e/memory.spec.ts` go too.
- **Trimmed:** `forget`, suppression and tombstone cases in the other test
  files. The largest groups are in `test/api/sources.test.ts`,
  `test/api/agent.test.ts`, `test/db/event-links.test.ts` and
  `test/api/files.test.ts`. Mixed tests are split, not deleted:
  `test/db/supersedes.test.ts` and `test/api/member-connections.test.ts`
  keep their other halves.
- **Kept whole:** `test/db/agent.test.ts` tests agent session deletion,
  which stays.
- **Moved:** the isolation tests in `test/db/security.test.ts` use the
  dropped tables as fixtures. They move to a table that stays.
- **Updated:** the record action fixtures in
  `packages/web/src/routes/records/actions.test.ts`, the menu assertion in
  `e2e/context-menu.spec.ts`, and the event test that proves an identity
  can be cleared (`test/db/events.test.ts`), which PR 2 turns around.
- **Rewritten:** `scripts/test-files-compose.mjs` proves durable file
  deletion through `forget` today. It moves to an expired upload that
  nothing references, checks the queue or the storage for completion, and
  keeps its late-upload assertion.
- **Personal memory:** the concurrent removal and write, move and replay
  tests are rewritten for memory that stays. They cover the three ways to
  lose membership, refusal while absent, keys that stay revoked,
  connections disconnected, and the same person returning to their memory.
- **Added in PR 1:**
  - The three removed routes answer `404`, tested with a REST credential.
  - A suppressed-before email can be written and matched as a participant.
  - A leftover erased source item is refused by its old ID on read, on
    enqueue and on write, while the same upstream item can be reserved as a
    new one.
  - A leftover `forget` change still reads from the feed and from a queued
    change job whose record is gone.
- **Added in PR 2:** the upgrade test on a populated database (§7).
- **Must still pass unchanged:** event deletion and retraction, source
  deletion and retraction, merges, file expiry, removing one personal fact,
  workspace purge, and every other concurrency test.

Done means `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:web` and
`pnpm test:docker` pass in each PR. After PR 2, a search of source and tests
finds none of the removed names: `forgetRecord`, `suppressedOf`,
`isEventIdentitySuppressed`, `lockPrivacyShared`, `eraseRoutineContent`,
`eraseExtensionState`, `deletePersonalMemory`, `clearMyMemory`,
`source_erased`, `run_erased` and `RETAINER_SUPPRESSION`. Migration history
and upgrade fixtures are excepted. The words "suppress" and "tombstone" are
not searched, because auth and file storage use them for other things.

## 10. Delivery

Two pull requests. PR 1 stops writing `forget`'s data. PR 2 cleans that data
and then removes the code that reads it. Each deploy then works with the
build before it and with the rows it finds. A hosted deploy that drops a
function the running code still calls breaks its workers (migration 0164 was
split from 0163 for this reason).

**Before PR 1.** Count the rows on the hosted database, read-only, in the
four tables and in the five leftover kinds of §7. The counts go in the PR
description. They do not change the plan. They cannot show which old import
receipts left out a suppressed attendee (§5); the suppression count shows
only whether any can exist.

**PR 1: code and docs.** Everything in §6, §8 and §9 that is not marked
"until PR 2". No migration, so it deploys with no pause, and `schema.ts` is
untouched. Nobody runs `forget` while it deploys: an old `forget` beside new
writers would no longer be serialized with them.

**PR 2: database and readers.** The two migrations in §7, the four tables
removed from `schema.ts`, and everything marked "until PR 2". It follows
once PR 1 is live. A deploy with a migration pauses the hosted API, for
about 10 minutes when last measured ([deploy pause](deploy-pause.md)).

**After PR 2, in `retainer-cloud`.** Remove the suppression key secret from
the functions' configuration and from the operations guide.

**Undoing it.** Reverting PR 1 before PR 2 merges brings back the `forget`
code and its lists. It does not undo what was written meanwhile: an email
on the suppression list that was stored while PR 1 was live stays stored.
After PR 2 the lists are gone, and bringing `forget` back is new work.

## 11. Risks

| Risk                                        | Size   | Handling                                           |
| ------------------------------------------- | ------ | -------------------------------------------------- |
| Source sync loses a deletion rule           | Medium | The source deletion tests pass unchanged           |
| A shared helper is removed by mistake       | Low    | The list in §4; typecheck and merge tests          |
| Removing the lock changes write order       | Low    | Shared holders never blocked each other            |
| A leftover row breaks a read                | Low    | Writers go in PR 1, readers in PR 2                |
| A retry of an old import conflicts          | Low    | Accepted: only where `forget` was used             |
| Database privileges outlive `forget`        | Low    | Revoked in PR 2 (§7)                               |
| Earlier erasures come back                  | Low    | Accepted: test data only                           |
| Published SDK callers of `forget()` get 404 | Low    | Accepted: no users; changelog entry                |
| Open work builds on `forget`                | Medium | Tell open agent tabs; rebase after PR 1            |
| An erasure request arrives                  | Medium | Manual SQL, accepted; see §12                      |
| A removed person's memory stays stored      | Low    | Accepted: private to them; goes with the workspace |

The blast radius is wide and shallow: about 25 source files edited, about 40
test files trimmed and about 20 docs reworded, nearly all of it deletion.

## 12. If erasure returns

It is designed from the request that brings it back. What the first version
taught:

- State what is guaranteed and what is not before building.
- Decide first whether "never store this person again" is required. The
  suppression list, its key and the workspace lock all follow from that one
  promise.
- Erase what cites the person. Do not clear whole features because they
  might hold a copy.
- Each feature that stores copies of record data (routine results,
  extension state, agent chats, files) needs its own answer.
