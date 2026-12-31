import type { Fragment } from 'postgres';
import type { Tx } from './tx.js';

export function planWaits(tx: Tx, agent: Fragment) {
  return tx`${agent}.status='paused'`;
}
