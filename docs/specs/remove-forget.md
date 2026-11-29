# Removing `forget`

**Proposed 29 November 2026.** Remove `forget`, the hard delete for privacy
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
- **A secret that can block writes.** With `RETAINER_SUPPRESSION_KEY`
  missing or wrongly rotated, logging an event fails with `503`.
- **States that exist only for it.** A routine run can end as `erased`, an
  extension job as `privacy_erased`, a source item as `erased`, a
  participant as `suppressed`, a change as `forget`.
- **A section in every spec.** Routines, the workspace agent, extensions,
  comments, personal memory and routine enrollments each had to answer
  "what does `forget` do here". The agent spec reversed its answer during
  review.
- **Size.** About 850 lines of source that only `forget` calls, about 1,000
  lines of dedicated tests, and about 87 test cases in 39 files.

It also does not deliver its promise. `ARCHITECTURE.md` calls it "a deletion
workflow, not a guarantee": it does not reach agent chats, and mentions in
other records' facts are only listed for review. It is blunt as well: one
`forget` clears every routine's stored results in the workspace, requeues
every running extension job and deletes whole shared events.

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
  at a time, as today.
- **The rest of leaving a workspace.** The person's API keys there are
  revoked and their connections disconnected, as today.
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
  event or source item still exists. `source_erased` no longer occurs.
- **Configuration:** the two suppression key variables are ignored, and no
  write fails because of them.
- **Earlier erasures:** the suppression list and tombstones are dropped, so
  a person or event forgotten before can be imported again.
- **Resetting your own memory:** remove the facts one at a time. There is
  no single button.
- **Leaving a workspace:** the person's personal memory there stays stored.
  It stays private to them, so nobody else can read it, and they see it
  again if they are added back. Deleting the workspace removes it.

## 6. Code changes

Paths are under `packages/server/src` unless they name another package.
Everything here lands in PR 1, except the four stored values of §7: their
writers go in PR 1, and their type members and web labels go in PR 2 (§10).

**Server, deleted files:** the whole `privacy/` folder (`forget.ts`,
`suppression.ts`, `extension-erasure.ts`, `personal.ts`) and
`sources/erasure.ts`. The folder also leaves the layer list in
`scripts/check-layers.mjs`.

**Server, edited:**

- `records/service.ts`, `api/routes/records.ts`: remove `forget` and both
  routes, `:id/forget` and `me/forget`.
- `memory/service.ts`: remove `clearMyMemory`.
- `workspaces/leaving.ts`: remove the personal memory deletion. Revoking
  keys and disconnecting connections stay.
- `records/write.ts`, `records/merge.ts`: remove `checkSuppressed` and
  `skipSuppressionCheck`.
- `memory/event-links.ts`: remove the suppression check and the `erased`
  participant flag.
- `memory/events.ts`: remove the tombstone check in `logEvent`.
- `sources/service.ts`, `sources/gmail.ts`, `sources/reserve.ts`,
  `sources/tasks.ts`, `extension-runtime/queue.ts`: remove the suppression
  and tombstone checks, `source_erased`, the `erased` task count and the
  `erased` state filters.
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
- `changes/collect.ts`, `changes/service.ts`: remove `erase()` and the
  `forget` operation.
- `config.ts`: remove both suppression key variables.
- `mcp/tools/write.ts`: tool descriptions stop mentioning `suppressed` and
  erased sources.
- Comments that explain `forget`: `comments/service.ts`, `errors.ts`,
  `memory/service.ts`, `memory/facts.ts`, `scripts/check-layers.mjs`.

**Other packages:**

- `shared`: remove `ForgetResult`, the `suppressed` reason, the `erased`
  run status with `run_erased`, the `forget` change operation, and "erase
  personal data" from the admin role's description.
- `sdk`: remove `forget()`, `clearMyMemory()`, `fileErasureStatus()` and
  `source_erased`.
- `extension`: remove the `erased` count from the task sync result.
- `runner`: remove the `source_erased` branches in the Tamloot, Granola and
  Gmail runners. Installed bundles keep working and are rebuilt with each
  extension's next release.
- `web`: remove the erase action and `canErase` (`records/actions.tsx`),
  `ForgetDialog` and `ForgetReport` (`records/record-actions.tsx`),
  `forgetConfirmation` (`records/write-model.ts`), the "erased for privacy"
  wording on events (`events/event.tsx`, `events/event-details.tsx`) and
  the `erased` run labels (`routines/model.ts`). Remove the "Clear all"
  button and its dialog, and the line "It is deleted if you leave this
  workspace" (`accounts/memory.tsx`).
- `apps/docs`: remove `forget-person`, the `me/forget` operation and the
  file erasure status operation from `lib/rest-contract.ts`, regenerate `lib/api-schemas.json`, and update
  `test/export.test.mjs`.
- `docker/compose.yml`, `docker/compose.extensions.yml`, `.env.example` and
  the four Compose test scripts: remove the suppression key variables.

## 7. Database

One generated migration, in PR 2 (§10):

- Drop the tables `suppressions`, `event_identity_tombstones` and
  `deletion_audit_log`.
- Drop the function `retainer_erase_private_derivatives`.
- Remove each value below from its check constraint, after rewriting the
  rows that hold it. Such rows are leftovers from testing `forget`.

| Column                         | Value        | Existing rows become              |
| ------------------------------ | ------------ | --------------------------------- |
| `routine_runs.status`          | `erased`     | `stopped`                         |
| `record_changes.operation`     | `forget`     | `delete`                          |
| `event_links.unmatched_reason` | `suppressed` | `no_match`                        |
| `source_items.state`           | `erased`     | Deleted, with rows that cite them |

`source_items_erased_identity` then becomes `external_id is not null`.

Left alone: `event_records.channel` and `external_id` stay nullable.

To confirm while writing the migration:

1. Which foreign keys cite an erased source item (extension jobs, files,
   webhook receipts), and the order to delete them in.
2. Whether any constraint lists the codes `privacy_erased`, `run_erased` or
   `privacy_setup_restart_required`. If none does, old rows keep them as
   text.

## 8. Docs

- **`ARCHITECTURE.md`:** rewrite §2.1 to describe the trash, event
  retraction and workspace deletion. Remove the
  privacy lock from the locking rules, the three tables from the table list,
  the route from the API table and `forget` from the test layers. Add
  erasure to "not in v1" with the list in §12.
- **Guides:** `README.md`, `FRONTEND.md`, `docs/rest-api.md`,
  `docs/sdk.mdx`, `docs/self-hosting.md`, `docs/files.md`,
  `docs/extensions-execution.md`.
- **Specs:** remove or reword every statement that `forget` does something.
  Most are in `extensions.md`, `agent.md`, `extensions-implementation.md`,
  `user-and-workspace-memory.md`, `schema-events-and-history.md`,
  `routines.md`, `extensions-tamloot-implementation.md`, `modules.md`,
  `comments.md`, `accounts-and-access.md` and `routine-enrollments.md`.
  The enrollments proposal loses its `erased` state. The personal memory
  spec loses "Clear all" and rule M8's deletion on leaving.
- **`CHANGELOG.md`:** a "Removed" entry. Earlier entries stay as history.
- **Tracked pages:** update and republish `artifacts/architecture` and
  `artifacts/modules`.

## 9. Tests

- **Deleted:** `test/db/forget.test.ts`, the `forget` half of
  `test/api/merge-forget.test.ts` and of `e2e/merge-erase.spec.ts`. The
  merge halves stay. The "Clear all" cases in the two personal memory test
  files and in `e2e/memory.spec.ts` go too.
- **Trimmed:** `forget`, suppression and tombstone cases in the other test
  files. The largest groups are in `test/api/sources.test.ts`,
  `test/db/agent.test.ts`, `test/db/event-links.test.ts` and
  `test/api/files.test.ts`.
- **Rewritten:** `scripts/test-files-compose.mjs` proves durable file
  deletion through `forget` today. It moves to an expired upload.
- **Added:** the three removed routes answer `404`. A suppressed-before
  email can be written and matched as a participant. A person removed from
  a workspace and added back sees their personal memory, and nobody else
  can read it in between.
- **Must still pass unchanged:** event deletion and retraction, source
  deletion and retraction, merges, file expiry, removing one personal fact,
  key revocation on leaving, workspace purge, and every other concurrency
  test.

Done means `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:web` and
`pnpm test:docker` pass, and a search of source and tests for `forgetRecord`,
`suppress`, `tombstone`, `lockPrivacy`, `privacy_erased`, `run_erased`,
`source_erased`, `deletePersonalMemory`, `clearMyMemory` and
`RETAINER_SUPPRESSION` finds nothing.

## 10. Delivery

Two pull requests, so that each deploy works with the build before it. A
hosted deploy that drops a function the running code still calls breaks its
workers (migration 0164 was split from 0163 for this reason).

**Before PR 1.** Count the rows on the hosted database, read-only, in the
three tables and in the four states of §7. The counts go in the PR
description. They do not change the plan.

**PR 1: code and docs.** Everything in §6, §8 and §9. No migration, so it
deploys with no pause. `schema.ts` is untouched. The four values of §7 lose
their writers but stay in the shared types and the web labels, so a leftover
row still reads correctly.

**PR 2: database and values.** The migration in §7, the three tables
removed from `schema.ts`, and the four values removed from the shared types and web
labels. It follows once PR 1 is live. A deploy with a migration pauses the
hosted API for about 10 minutes.

**After PR 2, in `retainer-cloud`.** Remove the suppression key secret from
the functions' configuration and from the operations guide.

**Undoing it.** Reverting PR 1 before PR 2 merges restores `forget` whole,
with its suppressions intact. After PR 2 the list is gone, and bringing
`forget` back is new work.

## 11. Risks

| Risk                                    | Size   | Handling                                           |
| --------------------------------------- | ------ | -------------------------------------------------- |
| Source sync loses a deletion rule       | Medium | The source deletion tests pass unchanged           |
| A shared helper is removed by mistake   | Low    | The list in §4; typecheck and merge tests          |
| Removing the lock changes write order   | Low    | Shared holders never blocked each other            |
| A leftover row breaks a read            | Low    | Writers go in PR 1, values in PR 2                 |
| Earlier erasures come back              | Low    | Accepted: test data only                           |
| SDK 0.1.0 callers of `forget()` get 404 | Low    | Accepted: no users; changelog entry                |
| Open work builds on `forget`            | Medium | Tell open agent tabs; rebase after PR 1            |
| An erasure request arrives              | Medium | Manual SQL, accepted; see §12                      |
| A removed person's memory stays stored  | Low    | Accepted: private to them; goes with the workspace |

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
