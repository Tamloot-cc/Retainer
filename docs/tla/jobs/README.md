# Jobs lifecycle

This is a design model for [jobs.md](../../specs/jobs.md) §§5–10 and §16,
with the two claim-time rules of
[jobs-upgrade.md](../../specs/jobs-upgrade.md) §10.1 and §11.1.
It also covers the [first-lease window](../../specs/automations.md#5-once-at-a-particular-time).
Each action that changes durable job state represents a transaction. Delivery
admission, claims, settlement, Stop, and the deadline sweep share a serialization
point on the job. A timer worker can read its candidate before entering the
transaction, and an external provider can answer after the job has ended.

| Operation | Guard and durable change |
| --- | --- |
| Start | Create the job and admit its start delivery together. |
| Deliver | Append a previously unseen, qualified delivery ID to a live job, running or not, with an error or without. |
| Claim | Lease the pending inbox as one batch, or reacquire the same batch under a fresh token. An error does not bar a claim. Lost access does. |
| First scheduled lease | Check the current window after validation. Opening permits a first lease. Closing makes a live zero-run job eligible for missed-start expiry without a final run. |
| Move to the active version | At a claim that starts a new run, the job first takes the plan's active version. A recovered attempt of an open run keeps its run's version. |
| Stop by rule at claim | At any claim, after the version move, a focus record that matches `stopWhen` ends the job as Stopped with `stop_rule`. No run starts. |
| Refuse a send by rule | A send asked for while the record matches is refused and admits no intent. The run goes on. Its settlement ends the job as Stopped unless it finishes or is final. |
| Approve a version | An admin moves the shared plan's active version forward. Approval and claim share a lock. |
| Change the record | A person or an agent makes the focus record match `stopWhen` or stop matching. Nothing watches it, so a waiting job is not changed. |
| Lose lease | Fence the old token and reserve the batch and run slot for recovery. |
| End a run | Verify the token and commit its ending, notes, log, timer, and handled rows together. A nonfinal finish with late work leaves the job Waiting. |
| Fail a run | Fence the token and hand its deliveries back. The job stays live with an error and keeps its timer and question. The run spends nothing from the run budget. In the final window the job expires. |
| Observe or fire a timer | Remember the candidate outside the transaction. Under the job guard, recheck its identity, clear it, and admit its delivery together. |
| Deadline | Fence an active attempt and hand its deliveries back. Enable a final claim with remaining run budget, or expire a job that spent its budget. |
| End the final window | Expire the job and fence its attempt if the deadline-triggered final run runs out of time. |
| Stop | End the job immediately and fence its attempt. A human stop, record deletion, and a record-mode merge collision share this transition. |
| Revoke or restore access | Revocation bars new effects and claims, hands the deliveries back and puts an error on the live job. Restoring access makes claims possible again. With nothing to run, it clears the error. |
| Admit or resolve an effect | Check the live lease and access before admitting an intent. Provider evidence may resolve its ledger row after the job or lease ends. |

Waiting and Needs you are live idle states. Running has exactly one current
lease. An error is a flag on a live job, and only a run that succeeds,
restored access or the end of the job clears it. Done, Stopped, and Expired
are absorbing and clear the timer and lease. The model
has a pre-start state so TLC can check creation with its first delivery.

## Race outcomes

| Events | Result |
| --- | --- |
| Delivery versus claim | Admission first includes it in a fresh batch. Claim first leaves it pending behind the leased batch. |
| Delivery, Stop and first scheduled claim | Delivery changes the inbox without opening the window. Stop first fences the job, whichever side of the boundary the claim sees. Once a lease wins inside the window, closing the window leaves its normal fencing and recovery rules in force. |
| Nonfinal finish versus delivery | Admission first commits the finish attempt's notes and log, handles its batch, and leaves the job Waiting with the late delivery. Settlement first makes the job Done, so admission is refused. |
| Final finish versus delivery | Admission first makes the job Expired and keeps the late row unhandled. Settlement first makes the job Done if the inbox is clear. |
| Lease loss versus a worker callback | Settlement first commits the current batch. Lease loss first fences the old token, including after another attempt claims the batch. Recovery leaves later deliveries pending. |
| Stop or hard expiry versus settlement | Stop or expiry first fences settlement, clears the timer, and keeps the inbox history. Settlement first can commit its result, and a terminal result stays in place. |
| Timer sweep versus an early wake | A wake can claim without cancelling the timer. A settlement that leaves the timer alone keeps it. A replacement or terminal transition invalidates an earlier sweep candidate. |
| Effect admission versus fencing | Admission first reserves the intent and permits later provider reconciliation. Fencing first makes the old token ineligible for admission. |
| Approval versus claim | Approval first: a new run starts on the new version. Claim first: the run starts on the old version and finishes on it, including recovered attempts. The next new run moves. |
| Stop-rule change versus claim | Change first: the claim stops the job and starts no run. Claim first: the run starts, and the rule applies at its sends and at the next claim. |
| Stop-rule change versus send admission | Change first: the send is refused and the run's settlement stops the job. Admission first: the send goes, and the job stops at its next claim if the record still matches. |

## Model choices

- The input is one job and a stream of already-qualified delivery IDs. Routing
  to recipients, record identity resolution, authorization of human commands,
  and question identity validation happen upstream of this model.
- A failed run gives its slot and its rows back, and the next claim is a new
  run with a new batch. Lease loss keeps both the batch and the slot. When the
  next try comes is time, which is not modeled: the growing delay, a delivery,
  a new version and a person's Retry all end in the same claim.
- A deadline sweep fences the pre-deadline attempt and returns its slot and
  rows. With budget remaining, the final run claims a new batch, including an
  empty inbox. The final window can time out once that run has started.
  Losing access in the final window makes a job Expired.
- A run is new when no run holds the slot, so a claim after a failed run is
  new and a claim after lease loss is a recovery. The job
  holds its version and its open run's version (`job_runs.version_id`). The
  grant and limits that come with a version are not modeled. Two versions
  and one approval are enough to reach every ordering.
- The stop rule is one boolean on the focus record that the environment flips
  at any time before the job ends. The stop at claim uses the claim's guards,
  needs no token, and does not check the run budget, because the budget check
  is part of leasing. A refused send is remembered for the open run across a
  lost lease. An explicit failed run forgets it, and the next claim checks the
  rule again. The check at a start happens before a job exists, so it is
  upstream of this model.
- Time advances through nondeterministic lease loss, timer observations, and
  deadline actions. A timer token represents its time and reason. A single
  representative action intent covers lease-fenced admission and reconciliation
  after fencing. The checked properties are bounded safety properties.
- In the scheduled configuration, time advances from before opening to
  inside the window and then to closed. The claim action represents the
  clock sample at insertion, after any candidate read or validation.
  The missed-start sweep is independent of the closing transition, so
  delayed expiry and an in-flight claim can both be checked.

## Run TLC

```sh
scripts/tlc.sh docs/tla/jobs/Jobs.tla -workers 4
scripts/tlc.sh docs/tla/jobs/Jobs.tla -config Scheduled.cfg -workers 3
scripts/tlc.sh docs/tla/jobs/Jobs.tla -config MutUnfencedSettlement.cfg -workers 2
```

The main configuration uses three run slots, four distinct attempt tokens,
two inbound delivery IDs plus Start and timer deliveries, one effect intent,
two plan versions, and a stop rule that can change at any time. TLC from the
repository runner's v1.8.0 release explored 12,643,748 distinct states to
depth 25 with no violations, in 5 minutes 12 seconds with four workers. Each
of the nineteen `Mut*.cfg` configurations changes one transition and
produced its expected violation. The older ten run with one plan version.
The scheduled configuration uses one private plan version and found 604,904
distinct states to depth 22 with no violations. Its two mutations exercise
an early lease and a lease at or after closing.

| Configuration                    | Expected violation         | Counterexample                                                                |
| -------------------------------- | -------------------------- | ----------------------------------------------------------------------------- |
| `MutChargeFailedRun.cfg`         | `FencingKeepsBatch`        | A failed run spends a slot of the run budget.                                 |
| `MutConsumeOnClaim.cfg`          | `AtomicSettlement`         | Claim marks rows handled before a run has settled.                            |
| `MutDiscardLateRows.cfg`         | `InboxRowsPersist`         | Final settlement deletes a late inbox row.                                    |
| `MutFinishFinalWithLateRows.cfg` | `SettlementState`          | A final finish produces Done with a late delivery waiting.                    |
| `MutFinishWithLateRows.cfg`      | `DoneHasNoPending`         | A nonfinal finish ends with a late delivery waiting.                          |
| `MutForgetBatch.cfg`             | `FencingKeepsBatch`        | Lease loss discards the batch and its reservation.                            |
| `MutFreezeFailed.cfg`            | `FailingIsClaimable`       | A job whose run failed can no longer be claimed.                              |
| `MutIgnoreStopRule.cfg`          | `ClaimRespectsStopRule`    | A claim starts a run while the record matches the stop rule.                  |
| `MutEarlyScheduledClaim.cfg`      | `FirstLeaseInStartWindow`  | A first lease starts before the window opens.                                |
| `MutLateScheduledClaim.cfg`       | `FirstLeaseInStartWindow`  | A first lease starts after the window closes and before the sweep.           |
| `MutKeepOldVersion.cfg`          | `NewRunUsesActiveVersion`  | A new run starts on the job's old version after an approval.                  |
| `MutMoveInFlight.cfg`            | `RecoveryKeepsRunVersion`  | A recovered attempt of an open run moves to the newly approved version.       |
| `MutReclaimLateRows.cfg`         | `ClaimKeepsBatch`          | A replacement attempt pulls a newer row into its old batch.                   |
| `MutSendWhileMatching.cfg`       | `SendRespectsStopRule`     | A send is admitted while the record matches the stop rule.                    |
| `MutSettleIgnoresRefusal.cfg`    | `RefusalStopsAtSettlement` | A run whose send was refused by the rule settles and leaves the job Waiting.  |
| `MutStaleActiveVersion.cfg`      | `VersionNeverGoesBack`     | A claim reads the active version outside the lock and moves the job back.     |
| `MutStaleTimer.cfg`              | `TimerAdmissionIsCurrent`  | A sweeper fires a timer that a later settlement replaced.                     |
| `MutStopRuleKeepsTimer.cfg`      | `StopRuleEndsCleanly`      | A stop at claim ends the job without the terminal cleanup, keeping its timer. |
| `MutUnfencedEffect.cfg`          | `EffectAdmissionIsFenced`  | A replaced worker admits a new intent using its old token.                    |
| `MutUnfencedSettlement.cfg`      | `FencedSettlement`         | A replaced worker settles the current batch using its old token.              |
| `MutUnfencedTerminal.cfg`        | `TerminalAbsorbs`          | An issued token changes the job after it ends.                                |

## Inbound follow-up

Run `scripts/tlc.sh docs/tla/jobs/InboundFollowUp.tla -workers 2`.
This upstream model covers two calls to one contact across repeated
enablement, delayed logging, callback settlement, participant loss, line
detachment and pause. A receipt and a capture share one transition.
Dispatch rechecks the current rule and participant. The model reached
4,950 distinct states to depth 16 with no violations. Postgres tests
exercise the corresponding worker transactions and the call logger.
