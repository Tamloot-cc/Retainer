# Jobs lifecycle

This is a design model for [jobs.md](../../specs/jobs.md) §§5–10 and §16.
Each action that changes durable job state represents a transaction. Delivery
admission, claims, settlement, Stop, and the deadline sweep share a serialization
point on the job. A timer worker can read its candidate before entering the
transaction, and an external provider can answer after the job has ended.

| Operation | Guard and durable change |
| --- | --- |
| Start | Create the job and admit its start delivery together. |
| Deliver | Append a previously unseen, qualified delivery ID to a live job. Running and Stuck jobs can receive deliveries. |
| Claim | Lease the pending inbox as one batch, or reacquire the same batch under a fresh token. A person can retry a Stuck job if access is available. |
| Lose lease | Fence the old token and reserve the batch and run slot for recovery. |
| End a run | Verify the token and commit its ending, notes, log, timer, and handled rows together. A nonfinal finish with late work leaves the job Waiting. |
| Fail a run | Fence the token and leave its deliveries unhandled. Set a fallback if there is no timer. A second consecutive failure makes the job Stuck unless a limit ends it. |
| Observe or fire a timer | Remember the candidate outside the transaction. Under the job guard, recheck its identity, clear it, and admit its delivery together. |
| Deadline | Fence an active attempt. Enable a final claim with remaining run budget, or expire a Stuck job or a job that spent its budget. |
| End the final window | Expire the job and fence its attempt if the deadline-triggered final run runs out of time. |
| Stop | End the job immediately and fence its attempt. A human stop, record deletion, and a record-mode merge collision share this transition. |
| Revoke or restore access | Revocation bars new effects and makes a live job Stuck. Restoring access makes manual retry possible. |
| Admit or resolve an effect | Check the live lease and access before admitting an intent. Provider evidence may resolve its ledger row after the job or lease ends. |

Waiting and Needs you are live idle states. Running has exactly one current
lease. Stuck suppresses automatic claims while retaining inbox rows. Done,
Stopped, and Expired are absorbing and clear the timer and lease. The model
has a pre-start state so TLC can check creation with its first delivery.

## Race outcomes

| Events | Result |
| --- | --- |
| Delivery versus claim | Admission first includes it in a fresh batch. Claim first leaves it pending behind the leased batch. |
| Nonfinal finish versus delivery | Admission first commits the finish attempt's notes and log, handles its batch, and leaves the job Waiting with the late delivery. Settlement first makes the job Done, so admission is refused. |
| Final finish versus delivery | Admission first makes the job Expired and keeps the late row unhandled. Settlement first makes the job Done if the inbox is clear. |
| Lease loss versus a worker callback | Settlement first commits the current batch. Lease loss first fences the old token, including after another attempt claims the batch. Recovery leaves later deliveries pending. |
| Stop or hard expiry versus settlement | Stop or expiry first fences settlement, clears the timer, and keeps the inbox history. Settlement first can commit its result, and a terminal result stays in place. |
| Timer sweep versus an early wake | A wake can claim without cancelling the timer. A settlement that leaves the timer alone keeps it. A replacement or terminal transition invalidates an earlier sweep candidate. |
| Effect admission versus fencing | Admission first reserves the intent and permits later provider reconciliation. Fencing first makes the old token ineligible for admission. |

## Model choices

- The input is one job and a stream of already-qualified delivery IDs. Routing
  to recipients, record identity resolution, authorization of human commands,
  and question identity validation happen upstream of this model.
- An explicit failed run uses its run slot. Its unhandled batch keeps its
  identity for the next attempt so it can find the same logical intent.
  Lease loss keeps both the batch and the slot. The streak resets after a
  successful settlement or a manual retry.
- A deadline sweep fences the pre-deadline attempt. With budget remaining, the
  final run can recover the reserved batch or claim a new one, including an
  empty inbox. The final window can time out once that run has started.
  Losing access makes a job Stuck immediately, or Expired in the final window.
- Time advances through nondeterministic lease loss, timer observations, and
  deadline actions. A timer token represents its time and reason. A single
  representative action intent covers lease-fenced admission and reconciliation
  after fencing. The checked properties are bounded safety properties.

## Run TLC

```sh
scripts/tlc.sh docs/tla/jobs/Jobs.tla -workers 4
scripts/tlc.sh docs/tla/jobs/Jobs.tla -config MutUnfencedSettlement.cfg -workers 2
```

The main configuration uses three run slots, four distinct attempt tokens,
two inbound delivery IDs plus Start and timer deliveries, and one effect intent.
TLC from the repository runner's v1.8.0 release explored 2,720,979 distinct
states to depth 23 with no violations. Each of the ten `Mut*.cfg` configurations
changes one transition and produced its expected violation.

| Configuration | Expected violation | Counterexample |
| --- | --- | --- |
| `MutConsumeOnClaim.cfg` | `AtomicSettlement` | Claim marks rows handled before a run has settled. |
| `MutDiscardLateRows.cfg` | `InboxRowsPersist` | Final settlement deletes a late inbox row. |
| `MutFinishWithLateRows.cfg` | `DoneHasNoPending` | A nonfinal finish ends with a late delivery waiting. |
| `MutFinishFinalWithLateRows.cfg` | `SettlementState` | A final finish produces Done with a late delivery waiting. |
| `MutForgetBatch.cfg` | `FencingKeepsBatch` | Lease loss discards the batch and its reservation. |
| `MutReclaimLateRows.cfg` | `ClaimKeepsBatch` | A replacement attempt pulls a newer row into its old batch. |
| `MutStaleTimer.cfg` | `TimerAdmissionIsCurrent` | A sweeper fires a timer that a later settlement replaced. |
| `MutUnfencedEffect.cfg` | `EffectAdmissionIsFenced` | A replaced worker admits a new intent using its old token. |
| `MutUnfencedSettlement.cfg` | `FencedSettlement` | A replaced worker settles the current batch using its old token. |
| `MutUnfencedTerminal.cfg` | `TerminalAbsorbs` | An issued token changes the job after it ends. |
