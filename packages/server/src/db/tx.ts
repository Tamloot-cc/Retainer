import { AsyncLocalStorage } from 'node:async_hooks';
import type { TransactionSql } from 'postgres';
import { AppError } from '../errors.js';
import { log } from '../log.js';
import type { Sql } from './client.js';

export type Tx = TransactionSql<Record<string, never>>;
export type Committed = (sql: Sql) => void | Promise<void>;
type CommitStage = {
  publish?: () => Promise<void>;
  validate?: () => Promise<void>;
  /** Run once the transaction commits; absent when the caller owns the commit. */
  committed?: Committed[];
};
const publications = new WeakMap<Tx, CommitStage>();
const pending = new AsyncLocalStorage<Map<string, Committed>>();

/**
 * Runs `fn` once the surrounding workspace transaction commits, however often
 * it was asked for under this key, also from inside a savepoint. It never runs
 * if the transaction rolls back, or where the caller owns the commit and does
 * not collect what follows it.
 */
export function onceCommitted(key: string, fn: Committed) {
  pending.getStore()?.set(key, fn);
}

/** One terminal publication stage, after all workspace work and before COMMIT. No network I/O. */
export function publishAtCommit(tx: Tx, publish: () => Promise<void>) {
  const stage = publications.get(tx);
  if (!stage) throw new Error('publication requires an inWorkspace transaction');
  if (stage.publish) throw new Error('workspace publication already registered');
  stage.publish = publish;
}

/** A lock-free check after publication, while admission and counter locks remain held. */
export function validateAtCommit(tx: Tx, validate: () => Promise<void>) {
  const stage = publications.get(tx);
  if (!stage || stage.validate) throw new Error('invalid workspace commit validation');
  stage.validate = validate;
}

/**
 * Runs `fn` once the workspace transaction commits, and never if it rolls
 * back: for side effects such as a log line an alarm counts. In a
 * transaction whose commit the caller owns (`inWorkspaceTransaction`), it
 * runs at once.
 */
export function afterCommit(tx: Tx, fn: () => void) {
  const stage = publications.get(tx);
  if (stage?.committed) stage.committed.push(fn);
  else fn();
}

/**
 * Small bookkeeping in a transaction of its own, once the workspace
 * transaction commits and its locks are gone, so it can wait for a row
 * without a deadlock. The work is already done: a failure is only logged.
 */
export function followCommit(tx: Tx, workspaceId: string, fn: (tx: Tx) => Promise<unknown>) {
  const stage = publications.get(tx);
  if (!stage?.committed) throw new Error('requires an inWorkspace transaction');
  stage.committed.push((sql) =>
    inWorkspace(sql, workspaceId, fn).then(
      () => {},
      (error) => log.warn('follow-up after a commit failed', { error: String(error) }),
    ),
  );
}

/**
 * Runs `fn` in a savepoint and returns its result. A refusal (403, 409 or
 * 422) undoes only what `fn` wrote and returns undefined, so the caller can
 * leave the step for a person to decide. Any other error aborts as usual.
 */
export async function unlessRefused<T>(tx: Tx, fn: (tx: Tx) => Promise<T>): Promise<T | undefined> {
  try {
    return (await tx.savepoint((sp) => fn(sp as unknown as Tx))) as T;
  } catch (error) {
    if (!(error instanceof AppError) || ![403, 409, 422].includes(error.status)) throw error;
    return undefined;
  }
}

/** Hands what a nested workspace stage left for after the commit to the transaction that commits. */
export function deferToCommit(tx: Tx, callbacks: Committed[]) {
  const stage = publications.get(tx);
  if (!stage?.committed) throw new Error('requires an inWorkspace transaction');
  stage.committed.push(...callbacks);
}

/** What `sql.json` accepts. */
type JSONValue = Parameters<Tx['json']>[0];

/**
 * Runs `fn` in a transaction scoped to one workspace. `app.workspace_id` is
 * set for this transaction only, so row-level security confines every query
 * in it to that workspace (7). With `userId`, `app.user_id` is set too, and
 * that person's private rows become visible and writable (personal memory
 * spec 4.2); without it, no private row is.
 */
export async function inWorkspace<T>(
  sql: Sql,
  workspaceId: string,
  fn: (tx: Tx) => Promise<T>,
  userId?: string,
): Promise<T> {
  const committed: Committed[] = [];
  const result = await sql.begin((tx) =>
    inWorkspaceTransaction(tx as unknown as Tx, workspaceId, fn, userId, committed),
  );
  for (const run of committed) await run(sql);
  return result as T;
}

/** Terminal workspace stage for a control transaction that creates the workspace first. */
export async function inWorkspaceTransaction<T>(
  tx: Tx,
  workspaceId: string,
  fn: (tx: Tx) => Promise<T>,
  userId?: string,
  committed?: Committed[],
): Promise<T> {
  if (publications.has(tx)) throw new Error('workspace transaction is already scoped');
  const stage: CommitStage = committed ? { committed } : {};
  publications.set(tx, stage);
  const once = new Map<string, Committed>();
  try {
    await setScope(tx, workspaceId, userId);
    const result = await pending.run(once, async () => {
      const value = await fn(tx);
      await stage.publish?.();
      await stage.validate?.();
      return value;
    });
    committed?.push(...once.values());
    return result;
  } finally {
    publications.delete(tx);
  }
}

/**
 * Sets the transaction's row-level security context: the workspace, and the
 * person whose personal memory it may see (none when `userId` is absent).
 */
export async function setScope(tx: Tx, workspaceId: string, userId?: string): Promise<void> {
  await tx`
    select set_config('app.workspace_id', ${workspaceId}, true),
      set_config('app.user_id', ${userId ?? ''}, true)`;
}

/** Advisory-lock class for a person's membership of a workspace (personal memory spec 4.3). */
const MEMBER_LOCK_CLASS = 0x524d; // "RM"
/** A separate class for creating a person's profile, so it never upgrades the membership lock (4.1). */
const PROFILE_LOCK_CLASS = 0x524e; // "RN"

const memberKey = (workspaceId: string, userId: string) => `${workspaceId}:${userId}`;

/**
 * Every read or write of a person's personal memory holds their membership
 * lock in shared mode and re-checks the membership after taking it; removing
 * them takes it exclusively (4.3, 4.6). So a write either commits before the
 * removal, and is deleted with the rest, or starts after it and fails.
 */
export async function lockMemberShared(tx: Tx, workspaceId: string, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock_shared(${MEMBER_LOCK_CLASS}::int4,
    hashtext(${memberKey(workspaceId, userId)}))`;
}

export async function lockMemberExclusive(
  tx: Tx,
  workspaceId: string,
  userId: string,
): Promise<void> {
  await tx`select pg_advisory_xact_lock(${MEMBER_LOCK_CLASS}::int4,
    hashtext(${memberKey(workspaceId, userId)}))`;
}

/** Fence role-sensitive work (WhatsApp, Jobs and CLI writes) against workspace role changes. */
export async function lockWhatsAppAuthorization(
  tx: Tx,
  workspaceId: string,
  userId: string,
  shared = true,
) {
  if (shared)
    await tx`select pg_advisory_xact_lock_shared(21421, hashtext(${memberKey(workspaceId, userId)}))`;
  else await tx`select pg_advisory_xact_lock(21421, hashtext(${memberKey(workspaceId, userId)}))`;
}

/** Serializes creating one person's profile in one workspace (4.1). */
export async function lockProfileCreation(
  tx: Tx,
  workspaceId: string,
  userId: string | null,
): Promise<void> {
  await tx`select pg_advisory_xact_lock(${PROFILE_LOCK_CLASS}::int4,
    hashtext(${memberKey(workspaceId, userId ?? 'workspace')}))`;
}

/** Advisory-lock class for workspace schema locks (3). */
const SCHEMA_LOCK_CLASS = 0x5254; // "RT"

/**
 * Record writers hold the workspace schema lock in shared mode for the rest
 * of the transaction, so a schema change (exclusive mode) cannot race a
 * write's validation or commit against a stale schema.
 */
export async function lockSchemaShared(tx: Tx, workspaceId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock_shared(${SCHEMA_LOCK_CLASS}::int4, hashtext(${workspaceId}))`;
}

/** Schema changes hold the workspace schema lock exclusively. */
export async function lockSchemaExclusive(tx: Tx, workspaceId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(${SCHEMA_LOCK_CLASS}::int4, hashtext(${workspaceId}))`;
}

/**
 * An extension's lock: shared by admitted runs and by an agent task's answer
 * to an extension job, exclusive for control transitions. Always after schema.
 */
export async function lockExtension(
  tx: Tx,
  workspace: string,
  registration: string,
  shared = false,
) {
  const key = `${workspace}:${registration}`;
  if (shared) await tx`select pg_advisory_xact_lock_shared(21061::int4, hashtext(${key}))`;
  else await tx`select pg_advisory_xact_lock(21061::int4, hashtext(${key}))`;
}

/** Advisory-lock class for one consolidator run per workspace at a time (4.2). */
const CONSOLIDATOR_LOCK_CLASS = 0x5243; // "RC"

/** Takes the workspace's consolidator lock if it is free; false when another worker holds it. */
export async function tryLockConsolidator(tx: Tx, workspaceId: string): Promise<boolean> {
  const [row] = await tx<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock(${CONSOLIDATOR_LOCK_CLASS}::int4, hashtext(${workspaceId}))
      as locked`;
  return row?.locked === true;
}

/**
 * Values headed for jsonb columns. They come from validated input or from
 * jsonb itself, so they are JSON; postgres.js types `sql.json` narrowly.
 */
export function jsonValue(value: unknown): JSONValue {
  return value as JSONValue;
}

/** Serializes observations and connection lifecycle changes for a meeting. */
export async function lockCalendarMeetings(tx: Tx, workspace: string, keys: readonly string[]) {
  for (const key of [...new Set(keys)].sort()) {
    await tx`select pg_advisory_xact_lock(21059::int, hashtext(${`${workspace}:${key}`}))`;
  }
}

/** Orders shared email claims and managed calendar participant replacement. */
export async function lockCalendarParticipants(tx: Tx, workspace: string) {
  await tx`select pg_advisory_xact_lock(21060::int, hashtext(${workspace}))`;
}
