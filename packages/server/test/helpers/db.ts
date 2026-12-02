import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, inject, onTestFinished } from 'vitest';
import { createSql, type Sql, type SqlOptions } from '../../src/db/client.js';
import type { Tx } from '../../src/db/tx.js';

declare module 'vitest' {
  interface ProvidedContext {
    /** Server URL whose database is used to create and drop test databases. */
    adminDatabaseUrl: string;
    /** Migrated database that every test database is cloned from. */
    templateDatabase: string;
  }
}

export type TestDatabase = {
  name: string;
  url: string;
  /** Connects as the migration role, which owns the tables (no RLS). */
  owner: Sql;
  /** Opens another pool on this database; closed by `drop`. */
  connect: (options?: SqlOptions) => Sql;
  /**
   * Opens a one-connection pool on another URL, such as another role's
   * login; closed by `drop`. Each call connects afresh, so it picks up the
   * role's current password and defaults.
   */
  connectUrl: (url: string) => Sql;
  drop: () => Promise<void>;
};

export function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Clones the migrated template into a database of its own. */
export async function createTestDatabase(
  templateOverride?: string,
  getTestPools?: () => Sql[] | undefined,
): Promise<TestDatabase> {
  const adminUrl = inject('adminDatabaseUrl');
  const template = templateOverride ?? inject('templateDatabase');
  const name = `retainer_test_${randomBytes(8).toString('hex')}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  try {
    // CREATE DATABASE … TEMPLATE fails while another session is copying the
    // same template; parallel test files retry briefly.
    for (let attempt = 0; ; attempt++) {
      try {
        await admin.unsafe(`create database "${name}" template "${template}"`);
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== '55006' || attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100));
      }
    }
  } finally {
    await admin.end();
  }

  const url = databaseUrl(adminUrl, name);
  const owner = createSql(url, { max: 5 });
  const pools: Sql[] = [owner];
  function track(sql: Sql) {
    (getTestPools?.() ?? pools).push(sql);
    return sql;
  }

  return {
    name,
    url,
    owner,
    connect: (options) => track(createSql(url, options)),
    connectUrl: (other) => track(createSql(other, { max: 1 })),
    drop: async () => {
      await Promise.all(pools.map((sql) => sql.end()));
      const dropper = postgres(adminUrl, { max: 1, onnotice: false });
      try {
        await dropper.unsafe(`drop database if exists "${name}" with (force)`);
      } finally {
        await dropper.end();
      }
    },
  };
}

/**
 * Gives the test file a fresh database, created before its tests and dropped
 * after them. The returned object is filled in by `beforeAll`.
 * Files that build an app for each case can close those pools as each test
 * finishes. The owner and any pools opened in suite setup remain file-scoped.
 */
export function useTestDatabase({ perTestPools = false } = {}): TestDatabase {
  const db = {} as TestDatabase;
  let testPools: Sql[] | undefined;
  beforeAll(async () => {
    Object.assign(db, await createTestDatabase(undefined, () => testPools));
  });
  if (perTestPools) {
    beforeEach(() => {
      const pools: Sql[] = [];
      testPools = pools;
      onTestFinished(async () => {
        testPools = undefined;
        await Promise.all(pools.map((sql) => sql.end()));
      });
    });
  }
  afterAll(async () => {
    await db.drop?.();
  });
  return db;
}

/**
 * A copy of the migrations folder whose journal ends at `tag`, for upgrade
 * tests that populate a database on an older schema. The caller removes it.
 */
export async function migrationsFolderBefore(tag: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'retainer-migrations-'));
  await cp(fileURLToPath(new URL('../../drizzle', import.meta.url)), dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  const last = journal.entries.findIndex((entry) => entry.tag === tag);
  if (last < 0) throw new Error(`no migration tagged ${tag}`);
  journal.entries = journal.entries.slice(0, last + 1);
  await writeFile(journalPath, JSON.stringify(journal));
  return dir;
}

/**
 * Runs a migration again when Postgres picks it as a deadlock victim. Roles
 * belong to the cluster, and two databases granting them from scratch at the
 * same time can deadlock (0027 grants the control and runtime roles in
 * opposite orders). Each migration run is one transaction, so a retry starts
 * clean.
 */
export async function retryingDeadlocks<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      // Drizzle wraps the driver's error in its own, with the original as `cause`.
      const { code, cause } = error as { code?: string; cause?: { code?: string } };
      if (attempt >= 5 || (code ?? cause?.code) !== '40P01') throw error;
    }
  }
}

/**
 * Waits until at least `count` sessions on this database wait on a lock: the
 * point a concurrency test lines the next operation up behind.
 */
export async function lockWaiters(db: TestDatabase, count: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [row] = await db.owner<{ count: number }[]>`
      select count(*)::int as count from pg_stat_activity
      where datname = ${db.name} and wait_event_type = 'Lock'`;
    if ((row?.count ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`fewer than ${count} transactions are waiting on a lock`);
}

/**
 * Takes row locks in a transaction of its own and holds them until
 * `release`, which runs `then` (if any) before the commit and waits for it.
 */
export async function holdLock(
  db: TestDatabase,
  lock: (tx: Tx) => Promise<unknown>,
  then?: (tx: Tx) => Promise<unknown>,
): Promise<{ release: () => Promise<void> }> {
  let locked!: () => void;
  let release!: () => void;
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = db.owner.begin(async (tx) => {
    await lock(tx);
    locked();
    await released;
    await then?.(tx);
  });
  await Promise.race([isLocked, holder]);
  return {
    release: async () => {
      release();
      await holder;
    },
  };
}
