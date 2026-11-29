# Review and approvals: state machine audit

Three machines, mapped from the code (paths are under `packages/server/src/`
unless they say otherwise). All transactions run at READ COMMITTED (nothing
on these paths sets another isolation level).

| Spec | Models | TLC result |
| --- | --- | --- |
| `ReviewRetraction.tla` + `.cfg` (`FIX = FALSE`) | `field_assertions.status` and `records.data` across merge, event deletion/retraction, accept, reject and an agent write | **`DataDerived` and `OneActive` violated** (confirmed bug 1) |
| `ReviewRetractionFixed.tla` + `.cfg` (`FIX = TRUE`) | the same with the suggested fix | passes: 1,617 distinct states, depth 20 |
| `CliApproval.tla` + `.cfg` | `cli_approvals.status`: approve/deny, two concurrent uses, elevation use/end, login revoke, expiry, rollback | passes: 83,396 distinct states, depth 26 (a mutation that drops the `status = 'approved'` guard is caught) |

`schema_changes` was not modeled: every transition runs under the
workspace's exclusive schema advisory lock plus `FOR UPDATE` on the row, so
there are no interleavings for TLC to find (argument below).

Run: `scripts/tlc.sh docs/tla/review-and-approvals/<Spec>.tla`.

## 1. `field_assertions.status` and `records.data`

States: `active`, `superseded`, `pending_review`, `rejected`, `retracted`
(`db/schema.ts:1089-1095`). Eligible to win: `active`, `superseded`
(`records/winner.ts:29`). `records.data[key]` = the winner's value
(`records/write.ts:417-469`).

| From (guard) | To | Actor | Where | Lock / transaction |
| --- | --- | --- | --- | --- |
| (insert) | `active` | any writer, no review reason | `records/write.ts:381-388` | record `FOR NO KEY UPDATE` (`write.ts:148-162`), same tx as the recompute and the `data` update |
| (insert) | `pending_review` (`low_confidence` / `outranked`) | agent | `write.ts:375-388`, `winner.ts:55-71` | same |
| `superseded` → winner | `active` | write path / `recomputeFields` | `write.ts:400-401`, `write.ts:537-538` | record lock |
| `active`, not the winner | `superseded` | same | `write.ts:402-404`, `write.ts:540-542` | record lock |
| `active`/`superseded` whose value another record now claims | `pending_review` (`unique_conflict`) | `recomputeFields` | `write.ts:528-530` | record lock |
| `pending_review` (checked in memory after `FOR UPDATE`, `review.ts:75-79`) | `superseded`, plus a new `user` assertion through `writeFields` | `acceptAssertion` (user) | `records/review.ts:102-110` | source `FOR KEY SHARE` → record lock → assertion `FOR UPDATE`, one tx |
| `pending_review` (checked after `FOR UPDATE`, `review.ts:125-133`) | `rejected` | `rejectAssertion` (user) | `review.ts:138-141` | assertion `FOR UPDATE` only (pending never counts, so the record need not be locked) |
| `active`/`superseded`/`pending_review` citing a deleted event | `retracted` | `retractEventClaims` (record delete, `retract`, source-item deletion) | `memory/events.ts:515-526` | event `FOR UPDATE`; affected records read **unlocked** (`events.ts:503-508`) then `FOR UPDATE` (`events.ts:509-513`) |
| same set, same actor, one field | `retracted` | last-contact projection | `memory/last-contact.ts:64` | record lock |
| same set, one installation's field | `retracted` | extension re-plan/uninstall | `extensions/service.ts:1368-1371` | exclusive schema lock (`extensions/service.ts:1254`) |
| `active`/`superseded`, verified under lock | `retracted` | Home "revert update" (user) | `retrieval/feed.ts:107` | record `FOR UPDATE` (`feed.ts:78`) |
| any, `record_id` B → A | (status kept) | `mergeRecords` | `records/merge.ts:246` | A and B `FOR UPDATE` (`merge.ts:153`) |

`merge_suggestions.status` (the review queue table with
`pending`/`accepted`/`dismissed`):

| From (guard) | To | Actor | Where |
| --- | --- | --- | --- |
| (insert) | `pending` | consolidator | `worker/consolidate.ts:228`, `:251` |
| `pending` (`FOR UPDATE`, `merge.ts:192-198`, re-checked in the `UPDATE`) | `accepted` | `mergeSuggestedRecords` (user) | `records/merge.ts:292-296` |
| `pending` (`FOR UPDATE`, `merge.ts:315-323`) | `dismissed` | `dismissMergeSuggestion` (user) | `merge.ts:324-327` |
| `pending`, a record no longer live | `dismissed` | merge / delete | `records/write.ts:609-614` |

Note: there is **no** partial unique index on pending assertions per field
(`field_assertions_review_idx`, `db/schema.ts:1162-1164`, is not unique, and
no migration adds one). Several pending assertions per field are allowed by
design (each agent write is reviewed on its own), so "one pending review per
field" is not an invariant of this code. The only unique index in the queue
is `merge_suggestions_pair_uq` (one suggestion per pair).

## 2. `schema_changes.status` and `object_types`/`fields.status`

| From (guard) | To | Actor | Where | Lock |
| --- | --- | --- | --- | --- |
| (insert) | `proposed` | non-admin or agent, destructive or template | `schema-engine/engine.ts:256-262` | exclusive schema lock (`engine.ts:223`) |
| (insert) | `applied` / `failed` | admin user, additive, or trusted path | `engine.ts:264-288` | same |
| `proposed` (checked after `FOR UPDATE`, `engine.ts:313-320`) | `rejected` | admin user | `engine.ts:323-331` | exclusive schema lock (`engine.ts:312`) + row `FOR UPDATE` |
| `proposed` | `applied` (re-planned against the schema loaded under the lock, `engine.ts:322-372`) | admin user | `engine.ts:361-371` | same |
| `proposed` | `failed` (no longer validates) | admin user | `engine.ts:345-358` | same |
| field/object `active` | `deprecated` | schema engine only | `schema-engine/apply.ts:269-274`, `:399`; written by `schema-engine/persist.ts:232-251` | inside the change above |

Why no model: a second approval waits on `lockSchemaExclusive`, then reads
the row under `FOR UPDATE` and finds it `applied` (409 `already_decided`),
so a proposal applies once. Approval plans `row.request` against
`loadSchemaState` loaded after the lock, so stale `operations` are never
applied. Field keys: `nextKey` (`apply.ts:116-124`) avoids every key of the
object including deprecated fields (`schema/load.ts:40-54` loads all
statuses), keys are created only under the exclusive lock, `fields_key_uq`
(`db/schema.ts:755`) backs it, and the only writers of `fields` are
`persist.ts:205` and `:247` (no row is ever deleted).

## 3. `cli_approvals.status`

States: `pending`, `approved`, `denied`, `used`, `ended`, `expired`
(`db/schema.ts:234-237`). `expired` is never stored: it is shown by
`present()` when `expires_at <= now` (`accounts/cli-approvals.ts:48-53`),
and every transition guards on `expires_at > clock_timestamp()`.

| From (guard) | To | Actor | Where | Lock |
| --- | --- | --- | --- | --- |
| (insert) | `pending`, expires in 10 min | CLI (`startElevation`, `confirmAction` without an approval id) | `cli-approvals.ts:76-80` | login `FOR SHARE` |
| `pending` and not expired (in the `UPDATE`) | `approved` (expires_at reset) / `denied` | person in the browser | `cli-approvals.ts:244-250` | login `FOR SHARE` (`:224`), row `FOR UPDATE` (`:227`), passkey or fresh session |
| `approved`, `kind='action'`, same login/target, same `action_hash`, not expired | `used` | CLI, in the protected write's tx | `cli-approvals.ts:321-329` | login `FOR SHARE`, row `FOR UPDATE`; undone if the protected write rolls back |
| `approved` elevation, not expired | (read only, `FOR SHARE`) | CLI elevated write | `cli-approvals.ts:269-279` | login `FOR SHARE` |
| `pending`/`approved`, not expired | `ended` | `endElevation` | `cli-approvals.ts:137-148` | row `FOR UPDATE OF a` |
| same | `ended` | `revokeCliLogin` | `accounts/cli-logins.ts:85-91` | login row `UPDATE` (waits for every `FOR SHARE`) |
| same | `ended` | leaving a target / workspace or org changes | `cli-approvals.ts:332-338`, `accounts/people.ts:740`, `:779` | caller's tx |

TLC checks: a code is used at most once; a committed use only happened when
the row was `approved`, unexpired and the login live; `denied`/`ended` rows
are never used; no elevated write commits after `endElevation` or a revoke
commits; terminal states stay terminal (a `used` that rolls back with its
protected write returns to `approved`, which is correct: the action did not
happen).

## Confirmed bugs

### 1. A merge that commits during an event deletion leaves the survivor showing a retracted value

**Trace** (TLC: `MergeLock, DelLockE, DelSelectAffected, MergeCommit,
DelLockAffected, DelRetractCommit`; the first two can be in either order):

1. Record B's `title` is `x`, from an email event E (an agent assertion
   citing E, `active`). Record A has no `title`.
2. A person merges B into A. The merge locks A and B `FOR UPDATE`
   (`records/merge.ts:153`).
3. At the same time E is deleted (`deleteRecord`, `retract`, or a source
   sync that deletes the item). The deletion locks E `FOR UPDATE`
   (`records/write.ts:787`; `sources/service.ts:566`). The merge never
   locks E, so neither waits.
4. `retractEventClaims` reads, **without a lock**, which records hold
   claims citing E (`memory/events.ts:503-508`): `{B}`.
5. The merge moves B's assertions to A (`merge.ts:246`), recomputes A
   (`merge.ts:269`), so `A.data.title = x`, marks B merged
   (`merge.ts:284-288`) and commits.
6. The deletion's `lockRecordsForUpdate([B])` (`events.ts:509-513`) was
   waiting on B; it now returns B (merged and deleted; no check of
   `merged_into_id`).
7. The retraction `UPDATE` selects by `source_record_id`, so it does
   retract the claim, now on A, and returns `record_id = A`
   (`events.ts:515-526`).
8. `releaseAndRecompute` deletes A's `record_identifiers` for the field
   (`records/write.ts:578-584`) but recomputes only records in `locked`
   (`write.ts:587-594`), which is `[B]`. A is never recomputed.

**Result:** `A.data.title` is still `x`, while every assertion for it is
`retracted` (violates rule 2.4, `DataDerived`). If another claim for the
field existed on A, it is left `superseded` with nothing `active`
(`OneActive`), so the value that should come back does not. For a unique,
`emails`, `phones` or `links` field the identifiers row is gone while
`data` still shows the value, so another record can now claim the same
email or unique key, and dedupe/lookup by that handle misses A. Search text
and label keep the retracted value. Nothing repairs it until the next write
to that field of A. The window is wide: any merge in progress when step 4
runs (the retraction then blocks on B in step 6 until the merge commits)
triggers it.

**Suggested fix:** in `retractEventClaims`, after `lockRecordsForUpdate`,
re-run the affected-records query (or follow `merged_into_id` of each
locked row) and lock any record not yet locked, looping until the set is
stable, then retract and recompute. `withWrite` already retries deadlocks
(`records/service.ts:147-149`), which covers the out-of-order lock. A
cheaper guard is to collect `retracted.record_id`s that are not in
`locked`, lock them, and recompute them too. The model with this fix
(`ReviewRetractionFixed`) passes every invariant.

**Concurrent integration test:** with real Postgres, create entity records
A < B (by ID) of one object, an event E, and write `title = x` on B citing
E. In connection X `begin; select 1 from records where id = B for update`.
Start `mergeRecord(A ← B)` (it blocks on B; wait until `pg_stat_activity`
shows it waiting on a lock). Start `deleteRecord(E)` and wait until it, too,
is waiting on a lock (its affected query has run). Commit X. Await both.
Expect `A.data.title` to be absent (and the identifiers row to match);
today it is `x`. Repeat with `title` unique or an `emails` field to show
the dropped identifier.

## Suspected (not confirmed)

- **Approval applies a diff the admin did not see.** `GET
  /schema/changes/:id` shows the proposal re-planned against the current
  schema (`engine.ts:445-459`), and approve re-plans again
  (`engine.ts:333-344`) with no expected-version precondition. If the
  schema changes between viewing and approving, a different diff applies;
  since requests name fields by name (`apply.ts:102-105`), a
  `delete_field stage` proposal approved after `stage` was deleted and a new
  `stage` created deletes the new field. This matches ARCHITECTURE.md 3
  ("re-runs the engine against the schema as it is then"), so it is a
  design gap, not a bug. To confirm it matters: decide whether approval
  should carry the `schemaVersion` the reviewer saw and fail on mismatch.
- **Other `releaseAndRecompute` callers** (`privacy/forget.ts:220`,
  `files/erasure.ts:49`, `retrieval/feed.ts:108`) were checked and are not
  affected: `forget` holds the privacy lock exclusively (merges hold it
  shared) and the feed revert locks the record it recomputes first. Not
  modeled.

Nothing else surfaced: accept/reject/retract on one pending assertion are
serialized by the assertion row lock and the source lock, accept re-checks
`record_id` after locking (`review.ts:80-82`) so it cannot land on a
merged-away record, and a stale accepted value keeps its original
`observed_at` so a later person's value still wins.

## Case matrix

States × events, from the code (paths under `packages/server/src/`). Cell
codes: **T** transition, **R** deliberate refusal, **—** no effect /
impossible (reason given), **?** finding (classified below).

### Assertions (`field_assertions.status`)

| state \ event | agent write | user write | accept | reject | retraction (event delete, source revision, uninstall, feed revert) | record delete | merge (B = source) | merge (A = survivor) | forget | field / object deprecated | field type change | unique conflict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `active` | T → `superseded` if outranked by the new winner (`records/write.ts:400-404`); a newer agent value against a user/integration winner goes to review instead (`winner.ts:62-69`) | T → `superseded` (`write.ts:402-404`) | R `not_pending` (`records/review.ts:66,77`) | R `not_pending` (`review.ts:132`) | T → `retracted`, field recomputed (`memory/events.ts:523-535`, `write.ts:571-597`) | — status kept, `data` and claims kept (`write.ts:766-772`, `845-865`) | T `record_id` → A, recomputed on A (`merge.ts:245-269`) | T recomputed, may become `superseded` (`merge.ts:269`) | deleted (own record) or deleted when citing an erased event (`privacy/forget.ts:206-225`) | — status kept, `data` key and identifiers kept (ARCHITECTURE.md 3, `schema-engine/persist.ts:256-306`) | impossible: `update_field.type` is refused (`schema-engine/operations.ts:102`) | T → `pending_review` (`unique_conflict`) when a recompute cannot reclaim the value (`write.ts:513-531`); a direct write fails 409 instead (`write.ts:630-631`) |
| `superseded` | T → `active` if it ranks first again (`write.ts:400`) | same | R `not_pending` | R `not_pending` | T → `retracted` | — | T moved | T recomputed | as above | — | impossible | T → `pending_review` (same) |
| `pending_review` | — a new pending row each time (no per-field unique index, by design) | — (pending never counts, `winner.ts:29`) | T → `superseded` + new `user` assertion (`review.ts:102-110`); R 409 when the record is deleted (`write.ts:156`), field/object deprecated (`review.ts:83-87`), value no longer valid (`review.ts:90-99`), source deleted or superseded (`events.ts:470-481`), or the unique value still held (`write.ts:631`) | T → `rejected` (`review.ts:138-141`) | T → `retracted` (`events.ts:528`) | — stays pending; hidden from the queue (`reads/review.ts:19`), accept refused 409 | T moved, still pending (reason may be stale) | — | deleted | — hidden from the queue (`reads/review.ts:19`), accept 409 `field_deleted`, reject allowed | impossible | — |
| `rejected` | — | — | R `not_pending` | R `not_pending` | — (not selected, `events.ts:528`) | — | T moved | — | deleted | — | impossible | — |
| `retracted` | — | — | R `not_pending` | R `not_pending` | — terminal | — | T moved | — | deleted | — | impossible | — |

`records.data` / `record_identifiers` follow every **T** above in the same
transaction (`applyWinners`, `write.ts:418-471`), except the two deliberate
non-recomputes: soft-deleted records keep their claims (`write.ts:769-770`),
and the extension re-plan skips recomputing deleted records
(`extensions/service.ts:1373-1379`; their `data` is never read).

### Records (`deleted_at`, `merged_into_id`)

| state \ event | write / patch / upsert | delete | restore | merge as A (survivor) | merge as B | forget | relation write targeting it | event participant / `about` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| live | T (`write.ts:148-162`, `324-411`) | T → deleted, cascades, events retracted, suggestions closed (`write.ts:773-865`, `records/service.ts:636-659`) | — | T (`merge.ts:117-306`) | T → merged (`merge.ts:284-297`) | T hard delete (`forget.ts:259`) | T `FOR KEY SHARE` (`write.ts:196-215`) | T (`memory/event-links.ts:430-445`) |
| deleted (not merged) | R 409 `record_deleted` (`write.ts:156-160`); upsert by a claim it still holds also 409 (`records/service.ts:448-457`) | R 409 already deleted (`write.ts:790-794`) | only a managed source task re-sync in state `removed` (`sources/tasks.ts:229-232`); no user restore | R 409 (`merge.ts:161-167`) | R 409 | T erased | R 422 `no live record` (`write.ts:250-251`) | R `the record is deleted` (`event-links.ts:597`) |
| merged into A | follows to A (`write.ts:155`) | **follows to A and deletes A** (`write.ts:778`) — ? (P2) | — | resolves to A; `a === b` is a no-op or 409 `record_merged` (`merge.ts:134-149`) | resolves to A | erases A and its whole chain (`forget.ts:67-78`) | follows to A (`write.ts:209-212`) | follows to A (`event-links.ts:108-127`) |

### Merge suggestions (`merge_suggestions.status`)

| state \ event | consolidator run | merge the suggestion | dismiss | merge / delete of one of its records | forget of one of its records |
| --- | --- | --- | --- | --- | --- |
| (none) | T → `pending` for live pairs (`worker/consolidate.ts:228-249`, `251-266`) | — | — | — | — |
| `pending` | — skipped (`consolidate.ts:178-180`) | T → `accepted` (`merge.ts:190-200`, `292-296`) | T → `dismissed` (`merge.ts:315-327`) | T → `dismissed` (`write.ts:603-615`), **except a row the consolidator inserts concurrently — ? (bug 2)** | row deleted by FK cascade (`db/schema.ts:70`) |
| `accepted` / `dismissed` | — never re-suggested | R 409 `not_pending` (`merge.ts:343`) | R 409 (`merge.ts:321-323`) | — | row deleted |

### `schema_changes.status`

| state \ event | propose (`runSchemaChange`) | approve | reject | requester's key revoked / requester leaves | time passes |
| --- | --- | --- | --- | --- | --- |
| (none) | T → `proposed` / `applied` / `failed` (`schema-engine/engine.ts:255-288`) | — | — | — | — |
| `proposed` | — another row | T → `applied` (re-planned under the lock) or `failed` (`engine.ts:333-371`) | T → `rejected` (`engine.ts:323-331`) | — nothing touches it; approval still applies it with `ownerFor(requested_by)` (`engine.ts:336-340`) — ? (P3) | — never expires — ? (P3) |
| `applied` / `failed` / `rejected` | — | R 409 `already_decided` (`engine.ts:318-320`) | R 409 | — | — |

### `cli_approvals.status` (stored states; `expired` is derived)

| state \ event | approve / deny (browser) | use (action) | elevated write | `endElevation` | login revoke / target left | expiry |
| --- | --- | --- | --- | --- | --- | --- |
| `pending` | T → `approved` / `denied` (`accounts/cli-approvals.ts:244-250`) | R `approval_invalid` (`:326`) | R `elevation_required` (`:273`, `drizzle/0142…sql:58-59`) | T → `ended` (elevation only, `:137-148`) | T → `ended` (`cli-logins.ts:89`, `cli-approvals.ts:332-338`, `people.ts:740,779`) | shown `expired`; every transition guards `expires_at` |
| `approved` | R 409 `approval_closed` | T → `used` (action, exact hash, `:322-329`) | T read `FOR SHARE` (elevation) | T → `ended` | T → `ended` | shown `expired`, unusable |
| `denied` / `used` / `ended` | R 409 | R | R | R 404 | — (guard `status in (pending, approved)`) | — |

A pending or approved **action** approval cannot be ended by the CLI
(`endElevation` requires `kind='elevation'`); it lapses after 10 minutes.
Fine: it is bound to one action hash and one login.

### Findings

**Bug 2 (confirmed): a merge suggestion the consolidator inserts while one of
its records is deleted or merged stays `pending` forever.**

1. The consolidator runs in one transaction that holds only the consolidator
   advisory lock and the privacy lock shared (`worker/consolidate.ts:55-63`);
   it takes no record lock. Its `insert … select` (`consolidate.ts:228-249`,
   `251-266`) checks `b.deleted_at is null` against the statement's snapshot.
2. `deleteRecord(B)` (or `mergeRecord(A ← B)`) also holds the privacy lock
   shared, so nothing serializes it with the consolidator. It marks B
   deleted and runs `closeSuggestionsFor` (`write.ts:603-615`, called at
   `write.ts:863` and `merge.ts:297`), which cannot see the consolidator's
   row: either it is still uncommitted (the consolidator goes on to the
   similar-names insert and the `consolidator_runs` upsert,
   `consolidate.ts:79-84`, before it commits), or the consolidator's snapshot
   predates the delete's commit and it inserts the pair afterwards.
3. The consolidator commits a `pending` suggestion naming a deleted or merged
   record. Nothing closes it later: `closeSuggestionsFor` runs only when a
   record is deleted or merged, and the consolidator skips any pair that has
   a row (`consolidate.ts:178-180`).

Impact: the review queue lists and counts it (`reads/review.ts:32`, `:48`,
no liveness filter) with the dead record missing from `records`
(`records/references.ts:22` filters deleted). "Merge" always fails: 409
`record_deleted` (`merge.ts:161-167`) or 409 `not_pending` "already
changed" (`merge.ts:131-132`), and the row stays `pending` because the
error rolls back. Only a manual dismiss clears it. It breaks the invariant
stated at `write.ts:599-602` ("review only ever lists live pairs"). Low
severity, no data damage.

Fix (minimal): at the end of `suggestMerges`, lock the records of the rows
just inserted `FOR KEY SHARE` in ID order and delete the rows whose records
are no longer live. Deletes and merges lock `FOR UPDATE`, so either the
deletion committed first (the re-checked row is seen deleted and the
suggestion removed), or it waits for the consolidator to commit and then
`closeSuggestionsFor` sees the row. A cheaper, read-side alternative: filter
`reviewPage` to pairs whose records are both live, and have
`mergeSuggestedRecords` dismiss the suggestion (in its own statement, not
rolled back with the merge) when a record is dead.

Test (`test/db/consolidator.test.ts`, deterministic): run
`consolidateWorkspace` once so a `consolidator_runs` row exists. Create
person records A and B sharing a phone (phones are not unique) or with
similar names. In connection X: `begin; select 1 from consolidator_runs
where workspace_id = W for update`. Start `consolidateWorkspace(sql, W)`; it
inserts the (A, B) suggestion and then blocks on the upsert (wait until
`pg_stat_activity` shows one session with `wait_event_type = 'Lock'`). Run
`deleteRecord(sql, caller, B)` (the service the `DELETE /v1/records/:id`
route calls) to completion. Commit X and await the consolidator. Expect no
pending suggestion naming B; today there is one, `reviewPage` lists it, and
`mergeSuggestion(sql, caller, id, A)` returns 409 while the row stays
`pending`. Repeat with `mergeRecord(A ← B)` in place of the delete.

**Needs a product decision**

- **P1. A deprecated field keeps its claims and identifiers.** Deleting a
  unique `emails` field (or any unique field) leaves its `record_identifiers`
  rows with `is_claim = true` (`persist.ts:256-306` does nothing for
  `deprecate_field`). Participant matching reads every email claim
  regardless of field status (`memory/event-links.ts:146-148`), and the
  consolidator compares every email/phone identifier
  (`worker/consolidate.ts:221`), so a deleted field still links events and
  suggests merges; a record holding the same email in a new field makes the
  match ambiguous. ARCHITECTURE.md 3 says deletion keeps assertions; it does
  not say whether derived identifiers stay live.
- **P2. Deleting a merged-away ID deletes the survivor.** `softDeleteRecord`
  resolves the ID through `merged_into_id` (`write.ts:778`), so a stale
  "delete duplicate B" after someone merged B into A soft-deletes A, and
  there is no user restore. Consistent with "a merged ID resolves to its
  survivor", but merge itself refuses a stale survivor ID (`merge.ts:135-141`).
  Decide whether delete should 409 on a merged ID.
- **P3. Proposed schema changes never expire and outlive their requester.**
  Nothing moves `proposed` except a decision; approval re-plans with the
  requester's owner (`engine.ts:336-340`) even if their key was revoked. Plus
  the already-listed question of approving a re-planned diff the admin did
  not see.
- **P4. A pending assertion's reason can go stale after a merge or a
  uniqueness change** (`outranked` against B's winner, `unique_conflict`
  after `isUnique` is turned off). Accepting still goes through the normal
  write rules, so the outcome is correct; only the shown reason is stale.
- **P5. A select option can be removed while pending assertions still use
  it** (`persist.ts:111-127` checks live `data` only); accepting then fails
  422 (`review.ts:90-99`) and the item can only be rejected.

**Fine (checked, deliberate)**

- Accept/reject/retract on one pending row serialize on the assertion row
  and source locks; accept re-checks status and `record_id` under the lock
  (`review.ts:72-82`). Review decisions on deprecated fields or deleted
  records are hidden from the queue and refused by accept with a 409.
- Writes to a deleted record, relation values or event links to it, and
  merges with it are refused; a merged ID follows to its survivor everywhere.
- Soft-deleted records keep unique claims so a write cannot silently recreate
  them (`write.ts:769-770`, `service.ts:448-457`).
- Self-links after merging A ↔ B relations are documented (ARCHITECTURE.md
  4.2, "Self-links").
- Field type changes are impossible (`operations.ts:102`); `isUnique`
  toggles run under the exclusive schema lock (`persist.ts:289-297`).
- `cli_approvals`: every cell is guarded on status, login, target, hash and
  `expires_at` in the `UPDATE` itself; see the TLC model above.

### Verification note (lead)

The consolidator finding is real, but not by the recipe above. Inserting a
suggestion key-share-locks both records through the foreign key, and
`deleteRecord`/`mergeRecord` lock them `FOR UPDATE`, so a delete that starts
while the consolidator's transaction is open waits for it and then closes the
row. The bug needs the delete to commit *during* the insert statement: the
foreign key only needs the soft-deleted row to exist, and the delete has
already closed what it could see. Fixed in `worker/consolidate.ts`
(share-lock the new rows' records, drop rows whose record is dead); the test
in `test/db/consolidator.test.ts` holds B for update so the insert waits on
its key, then commits B's deletion.
