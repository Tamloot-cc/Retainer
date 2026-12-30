import type { Tx } from '../db/tx.js';
export type ChangeOperation =
  | 'create'
  | 'update'
  | 'links'
  | 'delete'
  | 'merge'
  | 'retract'
  | 'supersede'
  | 'review'
  /** Schema-level: no record; the object type and the field keys it affected. */
  | 'schema';

export interface RecordChanges {
  capture(tx: Tx, id: string, operation?: ChangeOperation): Promise<unknown>;
  created(id: string): void;
  markMerged(id: string): void;
  review(tx: Tx, id: string, key: string): Promise<void>;
  redactCalendarParticipants(tx: Tx, id: string): Promise<void>;
  settleEventForJobs(id: string): void;
}
