# Synced sources: TLA+ audit

Scope: `source_items.state`, `source_tasks.state`, `source_sync_state`, and
`webhook_bindings.state`. Line numbers are from the worktree at the time of the
audit. Other sessions were editing `memory/events.ts` during the audit, so
lines cited there may have moved.

Run from the repo root:

```
scripts/tlc.sh docs/tla/sources/SourceItems.tla       # items + tasks + erasure, with liveness
scripts/tlc.sh docs/tla/sources/WebhookBindings.tla   # bindings across two workspaces
scripts/tlc.sh docs/tla/sources/Mut<Guard>.tla        # mutation checks (see below)
```

## Result

**No confirmed bugs.** Both specs pass with the code's guards. Each guard the
invariants depend on was switched off in turn (the `Mut*` modules), and TLC
then found the expected counterexample every time, so the invariants are not
vacuous. The suspected issues below are edge cases or design questions that
the model did not settle.

| Model | Distinct states | Result |
|---|---|---|
| `SourceItems` (all guards on, with fairness and liveness) | 258,438 | pass |
| `WebhookBindings` (I1, I2; a1, a2; MaxGen 3; 3 rows) | 577,173 | pass |
| `MutPrivacyLock`: erasure does not wait for shared holders | – | `NoReimportAfterErasure` violated |
| `MutCheckSuppression`: reserve/usable skip the tombstone | – | `NoReimportAfterErasure` violated |
| `MutRefresh`: reconcileTasks uses its pre-lock read of `source_tasks` | – | `TaskSticky` violated (a `local_deleted` task is overwritten) |
| `MutTaskSuppression`: reconcileTasks skips the task tombstone | – | `NoTaskReimportAfterErasure` violated |
| `MutRecover`: no recovery scan | – | `ReservationNotForever` violated |
| `MutUniqueHint`: drop `webhook_bindings_account_uq` | – | `AtMostOneActivePerHint` violated |

## Serialization that the proofs rely on

- **Privacy lock** (`db/tx.ts:130-157`). Every `withWrite` takes it shared
  (`records/service.ts:125`), and so does webhook accept
  (`webhooks/service.ts:365`). `forget` takes it exclusive, then calls
  `prepareSourceErasure` (`privacy/forget.ts:122`). As a result, a reserve,
  sync, prepare, unavailable or tasks call either commits before erasure
  collects what to erase, or starts after the tombstones exist.
- **`source_items` row lock.** `sync` (`sources/service.ts:862-864`),
  `prepare` (509), `unavailable` (546) and `tasks` (798) take it
  `for update` and check the state only after they hold it. The upsert in
  `reserve.ts:38-40` row-locks the conflicting row. `markDeleted`'s retract
  UPDATE (`records/write.ts:860`) waits for the lock, then re-checks
  `state<>'erased'`.
- **Unique `(workspace, account, external_id)`** (`schema.ts`,
  `source_items_identity_uq`). Two concurrent reservations meet in the upsert,
  so they cannot create two rows. Erasure nulls `external_id`, which frees the
  slot. After that, only the identity tombstone stops a re-insert.
- **Task identity lock.** `pg_advisory_xact_lock('source-tasks', installation)`
  (`sources/service.ts:793`) is taken before the item rows, then the task
  records (`tasks.ts:113`), then `source_tasks` is read again (`tasks.ts:118`).
- **Webhook setup.** `lockQueue(installation)` is exclusive
  (`webhooks/service.ts:186`). `admitRun` holds `lockExtension` shared
  (`admission.ts:19`), and disconnect holds it exclusive
  (`sources/service.ts:206`). Two installations interact only through the
  partial unique indexes `webhook_bindings_install_route_uq` and
  `webhook_bindings_account_uq`.

## Transition tables

### `source_items.state`

| From (guard) | To | Actor | Where | Lock / transaction |
|---|---|---|---|---|
| (no row) | `reserved` | reserve / reserveBatch (extension), webhook accept | `sources/reserve.ts:38-40`; called from `sources/service.ts:410`, `:449`, `webhooks/service.ts:390` | privacy shared. The upsert row-locks. Refused first if the identity is tombstoned (`reserve.ts:24`) |
| any row whose `external_id` matches (not erased) | unchanged; returns the row | same | `reserve.ts:38-48` | `do update set external_id=excluded.external_id` only takes the lock. `deleted`/`retracted` return `source_deleted` (`service.ts:414`, `webhooks/service.ts:391`) |
| `reserved`,`live`,`unavailable` and usable | `live` | sync (ingestion job) | `sources/service.ts:1044` | `for update` at 864; `usable` at 866; refuses `deleted`/`retracted` at 867 |
| `unavailable`, and the receipt's revision is current | `live` | sync replay | `sources/service.ts:912-913` | the same row lock; guard in the WHERE |
| `reserved`,`live` (Gmail) | `live` | Gmail message import | `api/routes/gmail.ts:426` | `messageReservation` guard `state in ('reserved','live')` (`gmail.ts:146`); schema lock exclusive (`gmail.ts:429`) |
| not `deleted`/`retracted`, usable | `deleted` / `retracted` / `unavailable` | unavailable() (ingestion job) | `sources/service.ts:578` | `for update` at 546; `usable` at 548; no-op at 549 |
| `<>'erased'` and current revision's event deleted | `retracted` | a person or app deleting the event; the retract policy | `records/write.ts:860-861` (`markDeleted`) | waits for the row lock and re-checks the WHERE |
| `<>'erased'` and linked to the erased evidence | `erased` (`external_id=null`) | privacy forget | `sources/erasure.ts:42-49`, `:123` | privacy exclusive; tombstones at `:108-115` |

`erased` is absorbing. `deleted`/`retracted` can only become `retracted` or
`erased`. Every writer keeps the check `(state='erased') = (external_id is null)`
true: only erasure nulls `external_id`, and every other writer excludes
`erased`.

### `source_tasks.state`

| From (guard) | To | Actor | Where |
|---|---|---|---|
| (no row) / `synced` / `removed` (not detached, not local_deleted, not tombstoned) | `synced` (insert or upsert; restores a `removed` record) | reconcileTasks | `sources/tasks.ts:227-242` |
| `synced` and a person edited the record | `detached` | reconcileTasks (present or absent) | `tasks.ts:147-157` → `task-detach.ts:51` |
| `synced` and a person edited the record, when its source event is retracted or superseded | `detached` | `retractEventClaims` | `memory/events.ts:~511-522` → `task-detach.ts:51` |
| `synced` and the binding plan changed | `detached` | release adoption | `extensions/service.ts:1340-1346` |
| `synced` and the record is merged or deleted outside the reconciler | `local_deleted` | reconcileTasks | `tasks.ts:187-190`, `:258-260` |
| `synced` and the record is deleted (not the reconciler's own removal) | `local_deleted` | any record delete (`markDeleted`) | `records/write.ts:862` |
| `synced`, absent from a complete list, not edited | `removed` (record soft-deleted) | reconcileTasks | `tasks.ts:263-281`; refuses edited or detached tasks at `write.ts:801-808` |
| any | (row deleted) and task identity tombstoned | privacy forget | `sources/erasure.ts:61-105` |

`detached` and `local_deleted` are absorbing until erasure deletes the row
(`tasks.ts:169-172`). Every check runs after the record lock and the re-read of
`source_tasks`.

### `source_sync_state` (one row per installation and connection)

| From (guard) | To | Actor | Where |
|---|---|---|---|
| no row | active scan (`completed_at` null) | beginScan | `sources/service.ts:305-307` (`on conflict do nothing`), then `for update` at 310 |
| completed, or another generation | new active scan | beginScan | `service.ts:320-322` |
| same `scan_id`, other generation | generation adopted (resume) | beginScan | `service.ts:323-324` |
| a different `scan_id` is active in the same generation | refused `scan_conflict` | beginScan | `service.ts:314-319` |
| active, with scan_id, bounds, mode and generation all matching | completed, `last_successful_scan_at` advanced | checkpoint `scanComplete` | `extension-runtime/queue.ts:1746-1750` |
| any | row deleted | disconnect, connection disconnect, reinstall | `sources/service.ts:211`, `extension-runtime/connections.ts:30`, `extensions/connections.ts:623`, `extensions/service.ts:1475`, `:2186` |

This machine was checked by reading the code, not by a TLA+ model. The unique
scope row plus `for update` serializes concurrent starts. An incomplete scan
whose job died blocks new scan IDs in the same generation, but the runners
resume `activeScan` (`runner/src/tamloot.ts:95-101`, `runner/src/granola.ts:200-208`).
So it is not stuck forever.

### `webhook_bindings.state`

| From (guard) | To | Actor | Where |
|---|---|---|---|
| no non-retired row for (installation, route) | `pending` | setup prepare | `webhooks/service.ts:224-226` |
| `pending` | `pending` (new generation and release) | setup prepare | `webhooks/service.ts:220-221` |
| `active` with another source account | `retired` | setup bind | `webhooks/service.ts:253` |
| `pending` / `active` (same account) | `active` | setup bind | `webhooks/service.ts:254-262`; the unique account-hint index raises 23505, which becomes a 409 `ambiguous_binding` (`:202-207`) |
| `<>'retired'` | `retired` | setup retire, disconnect, uninstall, replace account, workspace deletion | `webhooks/service.ts:271`, `sources/service.ts:212`, `extensions/service.ts:1547`, `:2307`, `extension-runtime/workspace-deletion.ts:65` |
| any (no state guard) | `retired` | binding migration uninstall | `workspaces/binding-migration.ts:248` |
| `<>'retired'` | same state, new generation | privacy erasure | `privacy/extension-erasure.ts:50` |
| `retired`, older than 30 days, no receipts | (row deleted) | retention worker | `worker/changes.ts:184-187` |

`retired` is never revived, because prepare and bind only select
`state<>'retired'`.

## Models

`SourceItems.tla` models one provider identity, at most 2 `source_items` rows,
and one task bound to the item's event. The processes are:

- R1: reserve, then enqueue in a separate request; it may crash in between.
- R2: webhook accept, which reserves and enqueues in one transaction.
- S1, S2: duplicate sync jobs.
- U: an unavailable, deleted or retracted report.
- D: a person deletes the current event.
- E: privacy forget, either of a participant of the item or of the task
  record only.
- T: two task reconciliation runs, each with the task present in or absent
  from the provider list.
- The person's task edit and task delete, which take no fairness.

Each SQL statement that a competitor can interleave with is its own action.
The locks are explicit.

Invariants:

- `ErasedIffNoIdentity`
- `OneRowPerIdentity`
- `NoReimportAfterErasure`: no row is inserted after the tombstone, and no
  `external_id` row is `live` after it.
- `NoTaskReimportAfterErasure`
- `NoClobber`: the provider never writes over a person's edit.
- `NoRestoreOfUserDeletion`

Action properties: `ErasedSticky`, `DeletedSticky` and `TaskSticky`
(`detached` and `local_deleted` change only through erasure).

Liveness: `ReservationNotForever`. Under weak fairness of in-flight
transactions and of recovery, an orphaned `reserved` row (no job) eventually
gets a job.

`WebhookBindings.tla` models two installations of one registration in two
workspaces, with two provider accounts whose hints are the same in both
workspaces. It covers verify, prepare, bind, retire, disconnect (disable,
generation+1, retire), enable, and privacy generation bumps. Delivery is two
steps: locate the candidate outside a transaction, then accept, which re-checks
under the lock.

Invariants:

- `AtMostOneActivePerHint`
- `OneNonRetiredPerInstallRoute`
- `ActiveHasAccount`
- `AcceptedForRightAccount`: an accepted delivery's binding, and the current
  source binding, are the account its hint names.

Property: `RetiredSticky`.

The models leave out the following, all of which the code checks under the
same locks: revision ordering (`compareRevision`), receipts and digests,
participant suppression, Gmail thread grouping, and multi-account task
collisions (`service.ts:802-812`).

## Confirmed bugs

None. Every counterexample came from a mutant, and the guard each mutant
removes exists in the code at the cited lines.

## Suspected issues (not confirmed)

1. **A provider removal that cascades to another managed task records that
   task as a local deletion.** `tasks.ts:263-266` calls `softDeleteRecord`
   with `managedTaskRemovalIds: [A]`. If task B has a relation with
   `onDelete: cascade` pointing at A (`write.ts:741-763`), B is deleted too.
   `markDeleted` then marks B `local_deleted` because B is not in the
   exemption list (`write.ts:862`). B will never sync again, even though no
   person deleted it. The edit check at `write.ts:801-808` blocks this only
   when B has a user assertion or is detached. A link written by an agent or
   another integration gets through.
   - What would confirm it: an integration test that creates two managed
     tasks, links B to A through a cascade relation using an agent actor,
     removes A upstream, and asserts B's `source_tasks.state`.
   - Fix if confirmed: pass every reconciler-owned synced task in the cascade
     set through `managedTaskRemovalIds` and mark them `removed`, or refuse
     the cascade.
2. **A disabled (not disconnected) installation keeps its `active` webhook
   binding.** The candidate function ignores it (`drizzle/0070`, the
   `i.state IN (...)` filter), but its row still holds
   `webhook_bindings_account_uq`. While it stays disabled, another workspace
   that verifies the same provider account gets `ambiguous_binding` on bind,
   and neither workspace receives callbacks. This may be intended, since
   disable is reversible. It needs a product decision, not a race fix.
3. **A person deletes an event just as a sync supersedes it.** The item stays
   `live` under the new event, because `markDeleted` retracts only the
   *current* revision (`write.ts:860`). This is equivalent to the serial order
   "sync, then delete the old event", so it is not a race bug. Report it only
   if deleting any revision of a meeting is meant to retract the source item.
4. **Recovery depends on the runner.** A `reserved` row whose enqueue never
   happened is recovered only when a runner calls `GET source-items`
   (`sources/service.ts:249-273`), and there is no server-side sweeper. Tamloot
   does this at every connection setup (extensions-tamloot-implementation.md
   §4.3). I did not check whether the Gmail and Granola runners recover
   orphaned reservations. To confirm: read `runner/src/gmail.ts` and
   `runner/src/granola.ts` for a source-items recovery pass.
5. **Minor findings.**
   - `binding-migration.ts:248` retires with no `state<>'retired'` guard, so
     it bumps `updated_at` on already-retired rows and restarts their 30-day
     retention.
   - Two concurrent `verify()` calls that bind the same account in one
     installation both pass the `other` check at `sources/service.ts:178`. The
     unique index `source_bindings_account_scope_uq` then rejects the second
     with a raw 23505, not the 409 `source_account_in_use`. The data stays
     correct.

## Case matrix

Step 3 of the audit skill: every state against every event that can touch the
row. Line numbers are from this worktree at the time of the matrix (they
differ from the tables above, which are from an earlier commit). Legend:
**T** transition, **R** deliberate refusal or no-op, **—** impossible (why),
**?** questionable (classified below). `svc` = `sources/service.ts`,
`wh` = `webhooks/service.ts`, `ext` = `extensions/service.ts`.

### `source_items`

| Event \ state | (no row) | reserved | live | unavailable | deleted | retracted | erased |
|---|---|---|---|---|---|---|---|
| reserve / reserveBatch | T reserved (`reserve.ts:38`); R `source_erased` if tombstoned (`:24`) | R returns row | R returns row | R returns row | R batch: `source_deleted` (`svc:419`); single `reserve` returns the id (`svc:454`), but enqueue then refuses (`queue.ts:370`) unless tasks are on | same as deleted | R `source_erased` (`reserve.ts:42`; tombstone `:24`) |
| sync (new revision) | — job needs a row | T live (`svc:1049`) | T live | T live | R `source_retracted` (`svc:872`) | R `source_retracted` | R `source_erased` (`usable`, `svc:225`) |
| duplicate sync (receipt replay) | — | — no receipt yet | R unchanged (`svc:909`) | T live only if the receipt is current (`svc:917`) | R `svc:872` | R | R |
| upstream unavailable / deleted report | — | T unavailable / deleted / retracted (`svc:583`) | T same | T same | R no-op (`svc:554`) | R no-op | R `source_erased` |
| Gmail message import | — | T live (`api/routes/gmail.ts:426`) | T live | R 403 (`gmail.ts:146` guard); Gmail never reports unavailable | R 403 | R 403 | R (external_id null) |
| recovery scan (`GET source-items`) | — | listed (`svc:272`) | listed | listed | listed only with synced tasks | same | never listed |
| person deletes the current event | — no revision | — no revision | T retracted (`records/write.ts:860`) | T retracted | T retracted | R already | R `state<>'erased'` |
| person deletes a superseded event | — | — | R stays live (suspected 3) | R | R | R | R |
| record merge | — events cannot be merged (`records/merge.ts:170`) | | | | | | |
| cascade delete reaching the event | same as person delete (`softDeleteRecord` → `markDeleted`) | | | | | | |
| forget / erasure | — | T erased (`erasure.ts:123`) | T erased | T erased | T erased | T erased | R excluded (`erasure.ts:44`) |
| source disconnect, connection disconnect | rows kept; `source_bindings` deleted (`svc:215`, `extension-runtime/connections.ts:29`), so every runtime call refuses `source_connection_required` (`svc:132`) until re-verify | | | | | | |
| install disable / enable / upgrade / uninstall / reconnect | rows kept; runtime calls fenced by generation (`svc:131`); reinstall with the same account reuses them | | | | | | |
| webhook deliver | T reserved + job (`wh:390`) | R enqueue | R enqueue | R enqueue | R 410 `source_deleted` (`wh:391`) | R 410 | R 409 `source_erased` |
| workspace deletion | cascades | | | | | | |

All cells are filled. The only open cells are suspected 3 (superseded event)
and the policy switch "deleted under `keep`, admin later picks `retract`"
(`svc:554` no-op), both product questions.

### `source_tasks`

| Event \ state | (no row) | synced | detached | local_deleted | removed |
|---|---|---|---|---|---|
| task in provider list | T synced (`tasks.ts:240`); R `erased` if tombstoned (`:173`) | T update, or R unchanged (`:209`) | R unchanged (`:169`) | R unchanged (`:169`) | T synced, record undeleted (`:229-242`) |
| task absent from complete list | — | T removed (`:263-281`), or T detached if edited (`:253`), or T local_deleted if the record is gone (`:258`) | R skipped (`:250`) | R skipped | R skipped |
| task moved to another item | T synced on the new item | T, old item's revision bumped (`:238`) | R | R | T synced, record restored |
| person edits record | — | marks it edited; T detached at next reconcile or retraction (`:147`, `task-detach.ts:51`) | R | — record deleted | — record deleted |
| person deletes record / cascade | — | T local_deleted (`write.ts:862`) | R (guard `state='synced'`) | R | — already deleted |
| reconciler's own removal cascading to another managed task | — | ? T local_deleted (suspected 1) | R `source_task_delete_conflict` (`write.ts:801`) | R | R |
| record merge | — | T local_deleted at next reconcile (`tasks.ts:187`, `:258`); a merged id is never followed | R | R | — deleted records cannot merge (`merge.ts:163`) |
| event retracted or superseded | — | T detached if edited (`memory/events.ts:511`); unedited tasks move to the new event at the next reconcile | R | R | R |
| item deleted / retracted upstream (Tamloot) | — | T removed, via an empty complete list (`runner/src/tamloot.ts:288`, `:310`) | R | R | R |
| binding plan change at adoption | — | T detached (`ext:1339-1346`) | R | R | R |
| forget (task, its meeting or a merged family) | tombstone only | T row deleted + tombstone (`erasure.ts:87-105`) | T same | T same | T same |
| disconnect / reconnect / reinstall | rows kept; the spec requires this (implementation §4.7) | | | | |
| workspace deletion | cascades | | | | |

### `webhook_bindings`

| Event \ state | (no row) | pending | active | retired |
|---|---|---|---|---|
| setup prepare | T pending (`wh:225`) | T new generation/release (`wh:221`) | R returns address (`wh:220`) | — never selected (`wh:217`) |
| setup bind | T active (`wh:261`); 409 `ambiguous_binding` on a hint clash (`wh:202`) | T active (`wh:259`) | T refreshed for the same account (`wh:259`); T retired + new row for another account (`wh:253`) | — |
| setup retire | — | T retired (`wh:271`) | T retired | R no-op |
| setup prepare/bind/retire for a route the pinned release no longer declares | — | R 403 (`wh:193`) | **R 403: nothing can retire it (finding B1)** | — |
| deliver | 404 | 503 `setup_in_progress` (`wh:488`), only while installing/upgrading | T accept (`wh:357`) when installation, generation, release and source binding all match; else 404/410 | 404 |
| source disconnect | — | T retired (`svc:217`) | T retired | R |
| replace account | — | T retired (`ext:1547`) | T retired | R |
| uninstall (any path) | — | T retired (`ext:2307`, `workspace-deletion.ts:65`, `binding-migration.ts:248`) | T retired | R (binding-migration has no guard: suspected 5) |
| disable / setup failure | — | kept, undeliverable (state filter in `0070`) | ? kept, still holds `webhook_bindings_account_uq` (suspected 2) | R |
| enable / settings change / reconnect | — | kept; setup's prepare refreshes it | kept; setup's bind refreshes it | R |
| upgrade, route kept | — | kept; prepare refreshes it | kept until bind; undeliverable meanwhile (generation/release mismatch) | R |
| **upgrade, route dropped** | — | **kept forever (B1)** | **kept forever, still holds the hint index (B1)** | R |
| binding migration | — | release_digest follows (`binding-migration.ts:235`) | same | R |
| privacy erasure | — | generation follows (`privacy/extension-erasure.ts:50`) | same | R |
| retention | — | — | — | T deleted after 30 days with no receipts (`worker/changes.ts:184`) |
| workspace deletion | — | T retired, then FK cascade | same | cascade |

`source_sync_state` and `source_bindings` have no new cells beyond the tables
above. Every lifecycle event either deletes the row (disconnect, reconnect,
replace, settings) or fences it by generation (`svc:131`, `svc:320`).

### Classified findings

**B1. CONFIRMED BUG (low severity): an upgrade that drops a webhook route
leaves that route's binding non-retired forever.**
- Trace: W1 runs release v1 with route R (`serverRoute`, `accountHeader`) and
  binds it with hint H (`wh:259`). The catalog allows a later release to drop
  a route; it forbids only changing the route's locator (`extensions/catalog.ts:67-74`).
  W1 upgrades to v2 without R (`ext:1500` upsert; nothing retires bindings
  unless `replaceSourceAccount`, `ext:1545`). v2's setup cannot retire R:
  `setup` refuses any route the pinned manifest does not declare (`wh:189`, `:193`).
  The readiness check at activation looks only at the routes v2 declares
  (`extension-runtime/queue.ts:1420-1450`). R stays `active` with a stale
  generation, so it is never delivered (correct). But it keeps holding
  `webhook_bindings_account_uq (registration_id, route, account_hint_hash)`,
  which spans all workspaces (`drizzle/0069:53`), and retention never
  collects it (`worker/changes.ts:184` needs `retired`).
- Impact: W2, still on v1 with the same provider account, re-runs setup
  (enable, settings change or reconnect) and its bind gets 409
  `ambiguous_binding` (`wh:202`). Its setup then fails with
  `webhook_binding_required`, because of an address W1 no longer uses. The
  row also leaks.
- Fix: when a release is adopted (`ext` install upsert), or when setup
  activates (`queue.ts` readiness block), retire every non-retired binding of
  the installation whose route is not in the new manifest:
  `update webhook_bindings set state='retired',updated_at=clock_timestamp() where installation_id=$1 and state<>'retired' and route<>all($routes)`.
- Test (`test/api/webhooks.test.ts` style): use a catalog with v1 (route R
  with an account header) and v2 (no R). Install v1 in W1 and W2 with the same
  provider identity, run setup through the worker tick so both reach the
  verify step, bind R in W1, then retire R in W2. Then upgrade W1 to v2 via
  `POST /v1/extensions/install` with `installationId`, and tick until it is
  active. Assert W1's R row is `retired` (it is `active` today). Then re-run
  W2's setup (`POST .../enable` after disable), bind R with hint H, and assert
  it is active (409 today).

**NEEDS PRODUCT DECISION** (unchanged, with evidence):
- Suspected 1 (the cascade from the reconciler's removal marks an unedited
  managed task `local_deleted`): consistent with implementation §4.7,
  "ordinary relation cascades use the normal deletion lifecycle".
- Suspected 2 (a disabled installation keeps its active binding and the hint).
- Suspected 3 (deleting a superseded event leaves the item live).
- `deleted` under `keep` does not follow a later switch to `retract`
  (`svc:554`).
- Single `reserve` returns an id for a `deleted`/`retracted` item while
  `reserveBatch` returns `source_deleted` (`svc:454` vs `:419`). This is
  harmless because enqueue refuses (`queue.ts:370`), but the API is
  inconsistent.

**FINE**:
- Suspected 4, reclassified. Gmail (`runner/src/gmail.ts:57-75`) and Granola
  (`runner/src/granola.ts:288-320`) reserve, then publish children in the same
  page job. The cursor checkpoint that advances the page comes after the
  children, so a crash retries the page and re-reserves. An exhausted page job
  leaves the scan incomplete, and `startScan` resumes `activeScan`
  (`granola.ts:197`). Webhook accept reserves and enqueues in one transaction.
  Only Tamloot needs the recovery list, and it has one.
- Gmail items never become `unavailable`, and Gmail deletion is enforced by
  `records.deleted_at` / `gmail_deliveries` (`sources/gmail.ts:154-196`), not
  `source_items.state`.
- Member-connection webhooks are rejected by the manifest
  (`extension/src/index.ts:820`), so the unfiltered multi-row
  `source_bindings` read in `bind` (`wh:233`) cannot be ambiguous.
- Suspected 5 stays minor.
