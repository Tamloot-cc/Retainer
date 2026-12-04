import type { Tx } from '../db/tx.js';

/** Serializes inbound reservations against the deployment budget and operator line changes. */
export async function lockPhoneIngress(tx: Tx) {
  await tx`select pg_advisory_xact_lock(17236, 0)`;
}
