# Recall intake audit

This models the desktop recording and its cleanup obligations. The existing
web parts, speech attempts and event logging continue to use the recording
row, its lease and fence, and their existing transaction boundaries.

| State | Finish or signed delivery | Provider recheck | Copy result | Discard | Existing processing |
| --- | --- | --- | --- | --- | --- |
| Open, reserved (no upload ID) | Wake or no-op | Wait, discard at deadline | — | Discard | — |
| Open, upload allocated | Wake | Pending: release and schedule. Ready: seal. Failed: fail. No audio by deadline: discard | — | Discard and queue provider cleanup | — |
| Sealed | Wake on delivery only | Read authoritative media for copy | Joined and queue provider cleanup, retry, or fail | Discard and queue local/provider cleanup | — |
| Joined | No-op | — | Stale worker queues only its own target | Discard and erase audio and speech | Transcribe and log under the existing fence |
| Failed | No-op | — | Stale worker queues only its own target | Discard and erase | Existing retry, subject to audio availability |
| Done | No-op | — | Stale worker queues only its own target | Refuse (edit the event) | Existing event erasure |
| Discarded | No-op | — | Stale worker queues only its own target | Return existing result | — |

Reservation and budget checks serialize with existing starts. Allocation then
locks the reserved row before calling Recall. A replay reads the same upload
ID from the row. The first token can only be returned after the row commits.
If Recall created an upload but the network or database failed before that
ID was recorded, nobody received its token. The provider's one-day media
retention is a backstop for deletion.

The existing worker claim increments the fence. Provider observations and
copy completion require a matching fence and status under the row lock.
A signal updates the open row's activity and due time. Releasing a claim
preserves a wake-up newer than that claim. At eight hours, an unsignalled
open recording waits until the 24-hour check. At 24 hours the worker still
asks the provider before discarding. Temporary API errors retry instead of
asserting that no audio exists.

Each copy reserves a fresh object key under the row lock before writing.
An old key becomes an erasure obligation in the same transaction. Discard
uses the existing file deletion queue, whose tombstone prevents a late
signed upload from recreating erased bytes. A stale copier queues its own
key after completion. Only a fenced commit can attach bytes and queue the
provider copy for deletion. Provider deletion uses an independent durable
obligation, including when the workspace is purged. DELETE is idempotent
and can retry while the upload is still processing.

The model bounds fences and attempts to two, models one recording, and
separates worker claim, provider observation, storage write and DB commit.
Event insertion and the status change are one transaction. Cleanup liveness
depends on workers and providers recovering. The model checks safety,
including rejected stale writes, no resurrection after discard or erasure,
a single event, and preservation of a signal across a worker release.

## Implementation audit

| Writer and lock order | Guard and updates |
| --- | --- |
| Start reservation: schema shared, workspace audio budget, recorder membership shared | Insert by workspace, owner and client ID. A second statement locks that row to allocate an upload; its ID commits before an upload token can be returned. |
| Finish and detail changes: schema shared, recording row, recorder membership shared | Finish wakes only an open Recall row and is a no-op in every later status. Details and notes take the same row lock as logging, and may change until done or discarded. |
| Signed delivery: recording row, then any independent Recall deletion row | Only the matched upload's open recording is made due. A pending erasure can also be woken. The delivery never writes status, metadata or recording ID. |
| Recheck: worker claims with SKIP LOCKED and increments fence, calls Recall, locks recording row | Matches both open and current fence before moving, discarding or releasing. An allocation obtained after the claim causes a new check. An intervening signal survives release. |
| Copy reserve: workspace audio budget, then recording row | Current fence and sealed status required. Save a new random target and charge its bytes to the quota. Queue an older target for erasure. |
| Copy commit: recording row | Fence, sealed status, and target must still match. Update metadata and join in one transaction with the Recall deletion obligation. Failed or stale copies erase only their own target. |
| Discard: schema shared, recording row, recorder membership shared | Done refuses. Discarded is idempotent. Everything under the existing local and speech erasure paths is queued, and the transition queues Recall cleanup. |
| Log: schema shared and recording row | Checks joined and the current fence, then materializes the existing event identity and its notes and transcript before setting done. The failure path rechecks the fence too. |
| Recall cleanup: independent deletion row | An atomic claim advances its retry time. Pending uploads, unavailable provider and refused deletes retain their obligation. Repeat DELETE and a confirmed missing recording are safe. |
| Workspace purge: deleting the recording | Database triggers preserve the local object and Recall deletion obligations without holding the workspace open. |

TLC reached 12,255 distinct states with depth 20. Removing the fence or
discard guard allowed a stale copy to attach. Removing the tombstone guard
allowed storage to reappear after erasure. Removing wake preservation lost a
delivery that arrived between observation and release. Each mutant is
checked with its own configuration.

The Postgres tests drive the REST API and actual worker. They hold a
provider poll across a delivery and a storage write across discard or lease
reclaim. They also cover two concurrent starts, two workers competing for a
copy, one resulting event, a discarded upload completing later, a transient
provider delete refusal, and invalid or old delivery signatures. The model
does not prove provider behavior, scratch or object-store semantics,
parameter validation, or liveness when a provider remains down. The Recall
API does not document an idempotent create key. If its create response is
lost before Retainer stores the provider ID, the unissued upload can be
orphaned without audio. An ambiguous response after Retainer committed
replays the same recording and pending upload.

A second model, `CleanupWake.tla`, checks the cleanup worker's old pending
case. A discarded placeholder that is still `pending` after two days
parks at `due_at = infinity`. Parking compares the claim's due time, so
a signed completion that arrives between the status read and the UPDATE
wins. Webhooks can also wake an already parked row. TLC checked all 12
states and found the lost wake when that guard was removed. Postgres tests
cover both interleavings and the provider allocating a placeholder before
an upstream 502. Each allocation sends the same opaque recording ID in
`retainer_recording_id` metadata. Retainer logs failures to confirm the
allocation with that ID and the region, without logging the token. A
placeholder whose provider ID was lost has no automatic reconciliation and
receives no audio. If a parked upload receives audio and its completion
delivery is missed, Recall's timed media retention is the fallback.
