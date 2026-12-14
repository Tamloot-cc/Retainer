import { lockSchemaShared, type Tx } from '../db/tx.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';

/** Serializes inbound reservations against the deployment budget and operator line changes. */
export async function lockPhoneIngress(tx: Tx, workspace?: string) {
  // A blocked workspace must release the deployment lock before Twilio
  // times out. Apply the bound to every lock this transaction acquires.
  await tx`set local lock_timeout to '1s'`;
  // Schema edits can take a long time. Wait for this workspace before
  // reserving anything under the deployment lock.
  if (workspace) {
    await lockSchemaShared(tx, workspace);
    // An ingress path can log a missed conversation. Match the line operator's order.
    await lockJobConfiguration(tx, workspace);
  }
  await lockPhoneBudget(tx);
}

/** The deployment-wide lock under which calls in and out take their places. */
export async function lockPhoneBudget(tx: Tx) {
  await tx`select pg_advisory_xact_lock(17236, 0)`;
}
