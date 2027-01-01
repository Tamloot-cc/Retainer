import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionManifest } from '@retainer/extension';
import type { SourceEventImport, SourceScan } from '@retainer/shared';
import { generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ClaimedJob, ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { createFileServer, LocalFileStorage } from '../../src/file-storage/local.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { bindingStamp, extensionFixture, testCompanyBinding } from '../helpers/extensions.js';
import { setupGmailEvidence } from '../helpers/gmail-evidence.js';
import { sourceTestBindings, sourceTestChoices } from '../helpers/source-bindings.js';

const db = useTestDatabase({ perTestPools: true });
let storage: LocalFileStorage,
  server: ReturnType<typeof createFileServer>,
  directory: string,
  tokens: RunTokens;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'retainer-sources-'));
  const key = randomBytes(32);
  server = createFileServer({ directory, key });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing storage address');
  storage = new LocalFileStorage(`http://127.0.0.1:${address.port}`, key);
  const pair = await generateKeyPair('EdDSA');
  tokens = new RunTokens({
    issuer: 'https://retainer.test',
    keyId: 'sources',
    signingKey: pair.privateKey,
    verificationKey: pair.publicKey,
  });
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(directory, { recursive: true, force: true });
});
async function setup(
  policy: 'never' | 'contacted_first' | 'everyone' = 'never',
  verify = true,
  onSourceDelete: 'keep' | 'retract' = 'keep',
  {
    extra,
    withTasks = false,
    deleteChoice,
  }: {
    /** Another release in the same catalog. */
    extra?: ExtensionManifest;
    withTasks?: boolean;
    /** Offer the deletion policy as an installation setting, and choose this. */
    deleteChoice?: 'keep' | 'retract';
  } = {},
) {
  const verifyId = randomUUID(),
    syncId = randomUUID(),
    backfillId = randomUUID();
  const fn = (
    id: string,
    name: string,
    trigger: { kind: 'job' } | { kind: 'install' },
    inputSchema: Record<string, unknown>,
  ) => ({
    universalId: id,
    name,
    description: 'Source fixture',
    handlerDigest: 'b'.repeat(64),
    trigger,
    inputSchema,
    timeoutSeconds: 120,
  });
  const manifest = extensionFixture({
    scopes: ['read', 'write'],
    createPeople: policy,
    onSourceDelete,
    ...(deleteChoice
      ? {
          settings: {
            onSourceDelete: {
              type: 'string' as const,
              label: 'Deleted in the source',
              required: true,
              default: onSourceDelete,
              options: ['retract', 'keep'],
              secret: false,
              reconnect: false,
            },
          },
        }
      : {}),
    bindings: [
      ...sourceTestBindings,
      ...(withTasks
        ? [
            {
              key: 'task',
              label: 'Tasks',
              description: 'Source tasks in the creation audit.',
              class: 'entity' as const,
              access: 'write' as const,
              required: true,
              creates: true as const,
              fields: [
                {
                  key: 'title',
                  label: 'Title',
                  description: 'Fixture description.',
                  types: ['text' as const],
                  required: true,
                },
                {
                  key: 'status',
                  label: 'Status',
                  description: 'Fixture description.',
                  types: ['select' as const],
                  values: ['open', 'done'],
                  required: true,
                },
              ],
            },
          ]
        : []),
    ],
    source: {
      provider: 'fixture',
      identity: 'account',
      verifyFunctionId: verifyId,
      syncFunctionIds: [syncId],
      scanFunctionIds: [backfillId],
      event: 'conversation',
      ...(withTasks ? { tasks: 'task' } : {}),
      people: 'person',
      revisionOrder: 'integer',
    },
    functions: [
      fn(verifyId, 'verify', { kind: 'install' }, { type: 'object', additionalProperties: false }),
      fn(
        syncId,
        'sync',
        { kind: 'job' },
        {
          type: 'object',
          properties: { sourceItemId: { type: 'string', maxLength: 36 } },
          required: ['sourceItemId'],
          additionalProperties: false,
        },
      ),
      fn(
        backfillId,
        'backfill',
        { kind: 'job' },
        {
          type: 'object',
          properties: {
            scanId: { type: 'string' },
            from: { type: 'string' },
            through: { type: 'string' },
            mode: { type: 'string' },
          },
          additionalProperties: false,
        },
      ),
    ] as ExtensionManifest['functions'],
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
    ...(extra
      ? [{ manifest: extra, actorCeiling: 'integration' as const, runtimeEnabled: true }]
      : []),
  ]);
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.list().map((r) => r.digest)),
    runTokens: tokens,
    fileStorage: storage,
  });
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Sources ${randomUUID()}` },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
      agent: { actor: { type: 'agent', id: 'research' }, scopes: ['read', 'write'] },
    },
  );
  const input = {
    registrationId: manifest.universalId,
    version: manifest.version,
    settings: deleteChoice ? { onSourceDelete: deleteChoice } : {},
    ...(withTasks
      ? {
          bindings: {
            ...sourceTestChoices,
            task: {
              action: 'existing',
              objects: ['task'],
              fields: {
                title: { action: 'existing', field: 'title' },
                status: {
                  action: 'existing',
                  field: 'status',
                  values: { open: 'todo', done: 'done' },
                },
              },
            },
          },
        }
      : {}),
  };
  const preview = await app.request('/v1/extensions/preview', { key: keys.admin, body: input });
  const installed = await app.request('/v1/extensions', {
    key: keys.admin,
    body: { ...input, planDigest: preview.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(installed.status).toBe(201);
  const id = installed.body.id as string,
    base = `/v1/extensions/${id}`;
  const queue = new ExtensionQueue(app.sql, catalog.runtime);
  const [pending] =
    await db.owner`select id from extension_jobs where installation_id=${id} and trigger_kind='install'`;
  const setupRun = await queue.claim(workspace.id, pending?.id, 'setup');
  if (!setupRun) throw new Error('setup run missing');
  const token = (run: ClaimedJob) => tokens.issue(app.sql, run, manifest.universalId, run.scopes);
  const setupToken = await token(setupRun);
  let accountId = '';
  if (verify) {
    const verified = await app.request(`${base}/source/verify`, {
      key: setupToken,
      body: { accountId: 'provider-workspace-1', sharing: 'workspace' },
    });
    expect(verified.status).toBe(200);
    accountId = verified.body.sourceAccountId;
    await queue.complete(setupRun, { status: 'succeeded' });
  }
  async function start(item?: string, scan?: SourceScan) {
    const job = await queue.enqueue(workspace.id, id, {
      functionId: item ? syncId : backfillId,
      input: item ? { sourceItemId: item } : (scan ?? {}),
      dedupeKey: randomUUID(),
    });
    const run = await queue.claim(workspace.id, job.id, 'source-worker');
    if (!run) throw new Error('source run missing');
    return { run, key: await token(run) };
  }
  async function reserve(key: string, externalId = `note-${randomUUID()}`) {
    const response = await app.request(`${base}/source-items`, {
      key,
      body: { sourceAccountId: accountId, externalId },
    });
    expect(response.status).toBe(201);
    return response.body.sourceItemId as string;
  }
  async function item(externalId?: string) {
    const scan = await start(),
      itemId = await reserve(scan.key, externalId);
    await queue.complete(scan.run, { status: 'succeeded' });
    return { itemId, ...(await start(itemId)) };
  }
  const event = (title = 'First', participants: { email: string; contacted?: boolean }[] = []) => ({
    binding: 'conversation',
    occurredAt: '2026-11-10T10:00:00Z',
    title,
    participants,
  });
  const sync = (
    key: string,
    itemId: string,
    revision: string,
    expected: string | null,
    eventBody: SourceEventImport['event'] = event(),
  ) =>
    app.request(`${base}/source-events`, {
      key,
      body: {
        sourceItemId: itemId,
        providerRevision: revision,
        expectedRevisionId: expected,
        event: eventBody,
      },
    });
  return {
    app,
    workspace,
    keys,
    manifest,
    id,
    base,
    queue,
    setupRun,
    setupToken,
    accountId,
    start,
    reserve,
    item,
    event,
    sync,
    syncId,
    backfillId,
    token,
  };
}

describe('managed source evidence with real RLS Postgres', () => {
  const scanInput = (): SourceScan => ({
    scanId: randomUUID(),
    mode: 'created',
    from: new Date(Date.now() - 86400000).toISOString(),
    through: new Date().toISOString(),
  });
  it('serializes competing scan starts and atomically completes enumeration with durable import children', async () => {
    const h = await setup(),
      scan = scanInput(),
      run = await h.start(undefined, scan);
    const starts = await Promise.all(
      [scan, { ...scan, scanId: randomUUID() }].map((body) =>
        h.app.request(`${h.base}/source-sync`, { key: run.key, body }),
      ),
    );
    expect(starts.map((r) => r.status).sort()).toEqual([200, 409]);
    // Either contender can win. Bind the final-page job to the actual winning bounds.
    const status = await h.app.request(`${h.base}/source-sync`, { key: h.keys.admin });
    expect(status.status).toBe(200);
    const winning = status.body.activeScan;
    expect(winning).toMatchObject({ mode: scan.mode, from: scan.from, through: scan.through });
    await h.queue.complete(run.run, { status: 'succeeded' });
    const final = await h.start(undefined, {
      scanId: winning.scanId,
      mode: winning.mode,
      from: winning.from,
      through: winning.through,
    });
    const item = await h.reserve(final.key);
    const complete = { scanId: winning.scanId, through: winning.through };
    // A failed child admission cannot leave a false successful scan or KV checkpoint.
    const rejected = await h.app.request(`${h.base}/runtime/checkpoint`, {
      key: final.key,
      body: {
        children: [{ functionId: randomUUID(), input: {}, dedupeKey: 'invalid' }],
        kv: { key: 'page', expectedRevision: null, value: { done: true } },
        scanComplete: complete,
      },
    });
    expect(rejected.status).toBe(422);
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: final.key })).body.lastSuccessfulScanAt,
    ).toBeNull();
    const checkpoint = await h.app.request(`${h.base}/runtime/checkpoint`, {
      key: final.key,
      body: {
        children: [
          { functionId: h.syncId, input: { sourceItemId: item }, dedupeKey: 'final-import' },
        ],
        kv: { key: 'page', expectedRevision: null, value: { done: true } },
        scanComplete: complete,
      },
    });
    expect(checkpoint.status).toBe(200);
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: h.keys.admin })).body,
    ).toMatchObject({
      lastSuccessfulScanAt: winning.through,
      activeScan: null,
      pendingItems: 1,
      failedItems: 0,
    });
    await h.queue.complete(final.run, { status: 'succeeded' });
    const child = await h.queue.claim(h.workspace.id, checkpoint.body.ids[0], 'import');
    if (!child) throw new Error('missing import child');
    await h.queue.complete(child, { status: 'failed', code: 'provider_unavailable' });
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: h.keys.admin })).body,
    ).toMatchObject({
      lastSuccessfulScanAt: winning.through,
      pendingItems: 0,
      failedItems: 1,
    });
    expect(
      (await h.app.request(`${h.base}/source/disconnect`, { key: h.keys.admin, body: {} })).status,
    ).toBe(200);
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: h.keys.admin })).body,
    ).toMatchObject({
      lastSuccessfulScanAt: null,
      activeScan: null,
      pendingItems: 0,
      failedItems: 0,
    });
  });
  it('refuses to disconnect the source of an extension being uninstalled', async () => {
    // Found by the TLA+ model in docs/tla/extension-installs: disconnect used
    // to set disabled from any state, cancelling the uninstall's cleanup job.
    const h = await setup();
    await h.app.request(`${h.base}/uninstall`, { key: h.keys.admin, method: 'POST' });
    const disconnect = await h.app.request(`${h.base}/source/disconnect`, {
      key: h.keys.admin,
      body: {},
    });
    expect(disconnect.status).toBe(409);
    expect(
      (await db.owner`select state from extension_installations where id=${h.id}`)[0],
    ).toMatchObject({ state: 'uninstalling' });
    expect(
      await db.owner`select id from extension_jobs where installation_id=${h.id} and trigger_kind='uninstall' and status='queued'`,
    ).toHaveLength(1);
  });
  it('rejects forged scan completion, bounds changes, unrelated installation credentials and stale leases', async () => {
    const h = await setup(),
      scan = scanInput(),
      run = await h.start(undefined, scan);
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: h.keys.admin, body: scan })).status,
    ).toBe(404);
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: run.key, body: scan })).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`${h.base}/source-sync`, {
          key: run.key,
          body: { ...scan, from: new Date(Date.now() - 172800000).toISOString() },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await h.app.request(`${h.base}/runtime/checkpoint`, {
          key: run.key,
          body: {
            children: [],
            kv: { key: 'page', expectedRevision: null, value: 'must rollback' },
            scanComplete: { scanId: randomUUID(), through: scan.through },
          },
        })
      ).status,
    ).toBe(403);
    expect(await h.queue.getKv(run.run, 'page')).toBeNull();
    const other = await setup(),
      otherRun = await other.start();
    expect((await h.app.request(`${h.base}/source-sync`, { key: otherRun.key })).status).toBe(404);
    await h.queue.complete(run.run, { status: 'succeeded' });
    const itemRun = await h.item();
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: itemRun.key, body: scan })).status,
    ).toBe(403);
    expect(
      (
        await h.app.request(`${h.base}/runtime/checkpoint`, {
          key: itemRun.key,
          body: { children: [], scanComplete: { scanId: scan.scanId, through: scan.through } },
        })
      ).status,
    ).toBe(403);
    expect((await h.app.request(`${h.base}/disable`, { key: h.keys.admin, body: {} })).status).toBe(
      200,
    );
    expect(
      (await h.app.request(`${h.base}/source-sync`, { key: itemRun.key, body: scan })).status,
    ).toBe(409);
  });
  it('reserves provider pages concurrently with no cross-account authority', async () => {
    const h = await setup();
    const scan = await h.start();
    const connection = await h.app.request(`${h.base}/source`, { key: scan.key });
    expect(connection.body).toEqual({
      sourceAccountId: h.accountId,
      provider: 'fixture',
      identity: 'account',
    });
    expect((await h.app.request(`${h.base}/source`, { key: h.keys.admin })).status).toBe(404);
    const reserve = () =>
      h.app.request(`${h.base}/source-items/batch`, {
        key: scan.key,
        body: { sourceAccountId: h.accountId, externalIds: ['first-note', 'second-note'] },
      });
    const results = await Promise.all([reserve(), reserve()]);
    expect(results.map((result) => result.status)).toEqual([201, 201]);
    expect(results[0]?.body).toEqual(results[1]?.body);
    for (const item of results[0]?.body.items ?? [])
      expect(item.sourceItemId).toMatch(/^[a-f0-9-]{36}$/);
    expect(
      await db.owner`select id from source_items where workspace_id=${h.workspace.id} and external_id in ('first-note','second-note')`,
    ).toHaveLength(2);
    const rejected = await h.app.request(`${h.base}/source-items/batch`, {
      key: scan.key,
      body: { sourceAccountId: randomUUID(), externalIds: ['must-not-reserve'] },
    });
    expect(rejected.status).toBe(404);
    expect(
      await db.owner`select id from source_items where workspace_id=${h.workspace.id} and external_id='must-not-reserve'`,
    ).toHaveLength(0);
    expect(
      (
        await h.app.request(`${h.base}/source-items/batch`, {
          key: scan.key,
          body: { sourceAccountId: h.accountId, externalIds: ['duplicate', 'duplicate'] },
        })
      ).status,
    ).toBe(400);
  });
  it('repairs transient unavailability by replaying the same current immutable receipt', async () => {
    const h = await setup(),
      source = await h.item();
    const first = await h.sync(source.key, source.itemId, '1', null);
    expect(first.status).toBe(200);
    expect(
      (
        await h.app.request(`${h.base}/source-items/${source.itemId}/unavailable`, {
          key: source.key,
          body: { status: 'unavailable' },
        })
      ).status,
    ).toBe(200);
    expect((await h.sync(source.key, source.itemId, '1', null)).body).toMatchObject({
      ...first.body,
      created: false,
      unchanged: true,
    });
    const [item] = await db.owner`select state from source_items where id=${source.itemId}`;
    expect(item?.state).toBe('live');
    const second = await h.sync(
      source.key,
      source.itemId,
      '2',
      first.body.revisionId,
      h.event('Edited'),
    );
    expect(second.status).toBe(200);
    await h.app.request(`${h.base}/source-items/${source.itemId}/unavailable`, {
      key: source.key,
      body: { status: 'unavailable' },
    });
    expect((await h.sync(source.key, source.itemId, '1', null)).body).toMatchObject({
      ...first.body,
      created: false,
      unchanged: true,
    });
    const [stillUnavailable] =
      await db.owner`select state from source_items where id=${source.itemId}`;
    expect(stillUnavailable?.state).toBe('unavailable');
    expect(
      (await h.sync(source.key, source.itemId, '2', first.body.revisionId, h.event('Edited'))).body,
    ).toMatchObject({ ...second.body, created: false, unchanged: true });
    const [recovered] = await db.owner`select state from source_items where id=${source.itemId}`;
    expect(recovered?.state).toBe('live');
  });

  it('takes links from agents and carries them to the next version, which a late link is sent to', async () => {
    const h = await setup(),
      source = await h.item();
    const create = async (first: string) =>
      (
        await h.app.request('/v1/objects/person/records', {
          key: h.keys.admin,
          body: { values: { name: { first, last: 'Stone' } } },
        })
      ).body.id as string;
    const [guest, host, subject, gone, colleague] = await Promise.all(
      ['Robin', 'Kim', 'Alex', 'Sam', 'Noa'].map(create),
    );
    const both = [{ email: 'guest@example.test' }, { email: 'left@example.test' }];
    const first = (await h.sync(source.key, source.itemId, '1', null, h.event('First', both))).body;
    const link = (event: string, body: unknown) =>
      h.app.request(`/v1/events/${event}/links`, { key: h.keys.admin, body });
    const added = await link(first.eventId, {
      participants: [
        { handle: 'guest@example.test', recordId: guest },
        { handle: 'left@example.test', recordId: gone },
        { recordId: host, role: 'host' },
        // Like the source's own, but the source never sent them.
        { handle: 'colleague@example.test', recordId: colleague },
        { handle: 'nobody@example.test' },
      ],
      about: [subject],
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);

    const edited = await h.sync(
      source.key,
      source.itemId,
      '2',
      first.revisionId,
      h.event('Edited', [{ email: 'guest@example.test' }]),
    );
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const links = (event: string) => db.owner`select link,handle,role,record_id from event_links
      where event_id=${event} order by position`;
    // The source dropped one of its own, so that one is not carried.
    const kept = [
      { link: 'participant', handle: 'guest@example.test', role: null, record_id: guest },
      { link: 'participant', handle: null, role: 'host', record_id: host },
      { link: 'participant', handle: 'colleague@example.test', role: null, record_id: colleague },
      { link: 'participant', handle: 'nobody@example.test', role: null, record_id: null },
      { link: 'about', handle: null, role: null, record_id: subject },
    ];
    expect(await links(edited.body.eventId)).toEqual(kept);
    // The same from the second version to the third, which drops everyone it had.
    const third = await h.sync(
      source.key,
      source.itemId,
      '3',
      edited.body.revisionId,
      h.event('Again', []),
    );
    expect(await links(third.body.eventId)).toEqual(kept.slice(1));
    expect((await link(first.eventId, { about: [gone] })).body.error).toMatchObject({
      code: 'source_superseded',
      details: { currentEventId: third.body.eventId },
    });
  });

  it('keeps an about record the source had too, and the record named for a participant', async () => {
    const h = await setup(),
      source = await h.item();
    const person = async (first: string, emails?: string) => {
      const made = await h.app.request('/v1/objects/person/records', {
        key: h.keys.admin,
        body: { values: { name: { first, last: 'Stone' }, ...(emails && { emails }) } },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.id as string;
    };
    const guest = await person('Robin', 'robin@example.test');
    const assistant = await person('Kim');
    await person('Alex', 'office@example.test');
    let current = (
      await h.sync(source.key, source.itemId, '1', null, {
        ...h.event('First', [{ email: 'robin@example.test' }]),
      })
    ).body;
    const response = await h.app.request(`/v1/events/${current.eventId}/links`, {
      key: h.keys.admin,
      body: {
        about: [guest],
        participants: [{ handle: 'office@example.test', recordId: assistant }],
      },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // The source invites the same address, which is Alex's, and drops the guest.
    for (const [revision, event] of [
      ['2', h.event('Office', [{ email: 'office@example.test' }])],
      ['3', h.event('Nobody')],
    ] as const) {
      const next = await h.sync(source.key, source.itemId, revision, current.revisionId, event);
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      current = next.body;
      expect(
        await db.owner`select link,handle,record_id from event_links
          where event_id=${current.eventId} order by link`,
      ).toEqual([
        { link: 'about', handle: null, record_id: guest },
        { link: 'participant', handle: 'office@example.test', record_id: assistant },
      ]);
    }
  });

  it('keeps a record named for the source’s own participant, and follows an address nobody named one for', async () => {
    const h = await setup(),
      source = await h.item();
    const person = async (first: string, emails?: string) => {
      const made = await h.app.request('/v1/objects/person/records', {
        key: h.keys.admin,
        body: { values: { name: { first, last: 'Stone' }, ...(emails && { emails }) } },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.id as string;
    };
    const office = { email: 'office@example.test' };
    const named = await person('Kim');
    const before = await person('Robin', 'shared@example.test');
    const first = (await h.sync(source.key, source.itemId, '1', null, h.event('First', [office])))
      .body;
    const response = await h.app.request(`/v1/events/${first.eventId}/links`, {
      key: h.keys.admin,
      body: {
        participants: [
          { handle: 'office@example.test', recordId: named },
          { handle: 'shared@example.test' },
        ],
      },
    });
    expect(response.body.added.participants.unmatched).toEqual([]);
    // Each address now belongs to someone else.
    await person('Alex', 'office@example.test');
    const moved = await h.app.request(`/v1/records/${before}`, {
      method: 'PATCH',
      key: h.keys.admin,
      body: { values: { emails: 'robin@example.test' } },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const after = await person('Sam', 'shared@example.test');

    let current = first;
    for (const revision of ['2', '3']) {
      const next = await h.sync(
        source.key,
        source.itemId,
        revision,
        current.revisionId,
        h.event(`Version ${revision}`, [office, { email: 'shared@example.test' }]),
      );
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      current = next.body;
      expect(
        await db.owner`select handle,record_id,added_as,record_named from event_links
          where event_id=${current.eventId} order by handle`,
      ).toEqual([
        { handle: 'office@example.test', record_id: named, added_as: null, record_named: true },
        {
          handle: 'shared@example.test',
          record_id: after,
          added_as: 'participant',
          record_named: false,
        },
      ]);
    }
  });

  it('keeps an about record added here through an attendance, a merge and their end', async () => {
    const h = await setup(),
      source = await h.item();
    const create = async (object: string, values: unknown) => {
      const made = await h.app.request(`/v1/objects/${object}/records`, {
        key: h.keys.admin,
        body: { values },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.id as string;
    };
    const guest = await create('person', {
      name: { first: 'Robin', last: 'Stone' },
      emails: 'robin@example.test',
    });
    const [sent, added] = [
      await create('company', { name: 'Acme' }),
      await create('company', { name: 'Acme Ltd' }),
    ];
    let current = (
      await h.sync(source.key, source.itemId, '1', null, { ...h.event(), about: [sent] })
    ).body;
    const sync = async (revision: string, event: ReturnType<typeof h.event>) => {
      const next = await h.sync(source.key, source.itemId, revision, current.revisionId, event);
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      current = next.body;
    };
    const links = () => db.owner`select link,record_id from event_links
      where event_id=${current.eventId} order by link,record_id`;
    const response = await h.app.request(`/v1/events/${current.eventId}/links`, {
      key: h.keys.admin,
      body: { about: [guest, added] },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const merged = await h.app.request(`/v1/records/${sent}/merge`, {
      key: h.keys.admin,
      body: { recordId: added },
    });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);

    // The source invites the guest, so they take part instead.
    await sync('2', h.event('Invited', [{ email: 'robin@example.test' }]));
    expect(await links()).toEqual([
      { link: 'about', record_id: sent },
      { link: 'participant', record_id: guest },
    ]);
    await sync('3', h.event('Uninvited'));
    expect(await links()).toEqual(
      [guest, sent].sort().map((record_id) => ({ link: 'about', record_id })),
    );
  });

  it('keeps a link added here that the source sends later and then drops', async () => {
    const h = await setup(),
      source = await h.item();
    const company = (
      await h.app.request('/v1/objects/company/records', {
        key: h.keys.admin,
        body: { values: { name: 'Acme' } },
      })
    ).body.id as string;
    let current = (await h.sync(source.key, source.itemId, '1', null)).body;
    const added = await h.app.request(`/v1/events/${current.eventId}/links`, {
      key: h.keys.admin,
      body: { participants: [{ handle: 'colleague@example.test' }], about: [company] },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const both = {
      ...h.event('Both', [{ email: 'colleague@example.test' }, { email: 'left@example.test' }]),
      about: [company],
    };
    for (const [revision, event] of [
      ['2', both],
      ['3', h.event('Neither')],
    ] as const) {
      const next = await h.sync(source.key, source.itemId, revision, current.revisionId, event);
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      current = next.body;
    }
    expect(
      await db.owner`select link,handle,record_id from event_links
        where event_id=${current.eventId} order by link`,
    ).toEqual([
      { link: 'about', handle: null, record_id: company },
      { link: 'participant', handle: 'colleague@example.test', record_id: null },
    ]);
  });

  it('keeps why a carried participant is unmatched, and knows the source’s own record after a merge', async () => {
    const h = await setup(),
      source = await h.item();
    const create = async (object: string, values: unknown) => {
      const made = await h.app.request(`/v1/objects/${object}/records`, {
        key: h.keys.admin,
        body: { values },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.id as string;
    };
    const [from, into] = [
      await create('company', { name: 'Acme' }),
      await create('company', { name: 'Acme Ltd' }),
    ];
    const deleted = await create('person', {
      name: { first: 'Sam', last: 'Stone' },
      emails: 'deleted@example.test',
    });
    const first = (
      await h.sync(source.key, source.itemId, '1', null, { ...h.event(), about: [from] })
    ).body;
    await db.owner`update records set deleted_at=now() where id=${deleted}`;
    const added = await h.app.request(`/v1/events/${first.eventId}/links`, {
      key: h.keys.admin,
      body: { participants: [{ handle: 'deleted@example.test' }] },
    });
    expect(added.body.added.participants.unmatched).toMatchObject([{ reason: 'deleted_record' }]);
    // What a merge does to the record and its links.
    await db.owner`update records set merged_into_id=${into},deleted_at=now() where id=${from}`;
    await db.owner`update event_links set record_id=${into} where record_id=${from}`;

    const edited = await h.sync(
      source.key,
      source.itemId,
      '2',
      first.revisionId,
      h.event('Edited'),
    );
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(
      await db.owner`select link,handle,record_id,unmatched_reason from event_links
        where event_id=${edited.body.eventId}`,
    ).toEqual([
      {
        link: 'participant',
        handle: 'deleted@example.test',
        record_id: null,
        unmatched_reason: 'deleted_record',
      },
    ]);
  });

  it('never loses a link made while the source sends a new version', async () => {
    const h = await setup(),
      source = await h.item();
    const person = (
      await h.app.request('/v1/objects/person/records', {
        key: h.keys.admin,
        body: { values: { name: { first: 'Robin', last: 'Stone' } } },
      })
    ).body.id as string;
    let current = (await h.sync(source.key, source.itemId, '1', null)).body;
    for (let revision = 2; revision < 8; revision++) {
      const [edited, linked] = await Promise.all([
        h.sync(
          source.key,
          source.itemId,
          String(revision),
          current.revisionId,
          h.event(`Edit ${revision}`),
        ),
        h.app.request(`/v1/events/${current.eventId}/links`, {
          key: h.keys.admin,
          body: { participants: [{ recordId: person, role: `round ${revision}` }] },
        }),
      ]);
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      const carried = await db.owner`select 1 from event_links
        where event_id=${edited.body.eventId} and role=${`round ${revision}`}`;
      if (linked.status === 200) expect(carried).toHaveLength(1);
      else {
        expect(linked.body.error.code).toBe('source_superseded');
        expect(carried).toHaveLength(0);
      }
      current = edited.body;
    }
  });

  it('requires a pinned setup attestation and refuses ordinary credentials', async () => {
    const h = await setup('never', false);
    expect(
      (
        await h.app.request(`${h.base}/source/verify`, {
          key: h.keys.admin,
          body: { accountId: 'spoof', sharing: 'workspace' },
        })
      ).status,
    ).toBe(404);
    await h.queue.complete(h.setupRun, { status: 'succeeded' });
    const [i] =
      await db.owner`select state,last_error from extension_installations where id=${h.id}`;
    expect(i).toEqual({ state: 'setup_failed', last_error: 'source_verification_required' });
  });
  it('creates immutable revisions, retracts old derivatives and preserves explicit historical citations', async () => {
    const h = await setup(),
      source = await h.item();
    const person = await h.app.request('/v1/objects/person/records', {
      key: h.keys.admin,
      body: { values: { name: 'Dana', emails: 'dana@source.test', jobTitle: 'Human title' } },
    });
    const personId = person.body.id as string;
    const initial = await h.sync(
      source.key,
      source.itemId,
      '1',
      null,
      h.event('Original', [{ email: 'dana@source.test' }]),
    );
    expect(initial.status).toBe(200);
    const first = initial.body;
    const duplicate = await h.sync(
      source.key,
      source.itemId,
      '1',
      null,
      h.event('Original', [{ email: 'dana@source.test' }]),
    );
    expect(duplicate.body).toMatchObject({ ...first, created: false, unchanged: true });
    expect(
      (
        await h.app.request(`/v1/records/${personId}`, {
          key: h.keys.agent,
          method: 'PATCH',
          body: { values: { jobTitle: 'Derived title' }, source: first.eventId },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`/v1/records/${personId}/facts`, {
          key: h.keys.agent,
          body: { text: 'Original note claim', source: first.eventId },
        })
      ).status,
    ).toBe(201);
    const edited = await h.sync(
      source.key,
      source.itemId,
      '2',
      first.revisionId,
      h.event('Edited', [{ email: 'dana@source.test' }]),
    );
    expect(edited.status).toBe(200);
    expect(edited.body.eventId).not.toBe(first.eventId);
    expect(edited.body.previousEventId).toBe(first.eventId);
    expect(edited.body.invalidated.retractedAssertions).toBe(1);
    expect(edited.body.invalidated.hiddenFactIds).toHaveLength(1);
    expect(
      (await h.app.request(`/v1/records/${personId}`, { key: h.keys.admin })).body.fields.jobTitle,
    ).toBe('Human title');
    expect(
      (await h.app.request(`/v1/records/${personId}/facts`, { key: h.keys.admin })).body.facts,
    ).toEqual([]);
    const history = await h.app.request(`/v1/events/${first.eventId}`, { key: h.keys.admin });
    expect(history.body.event.title).toBe('Original');
    expect(history.body.event.source.current).toBe(false);
    const activity = await h.app.request('/v1/events/query', { key: h.keys.admin, body: {} });
    expect(activity.status).toBe(200);
    expect(activity.body.records.map((i: { id: string }) => i.id)).toEqual([edited.body.eventId]);
    expect(
      (
        await h.app.request(`/v1/records/${personId}`, {
          key: h.keys.agent,
          method: 'PATCH',
          body: { values: { jobTitle: 'Stale' }, source: first.eventId },
        })
      ).body.error.code,
    ).toBe('source_superseded');
    expect(
      (
        await h.app.request(`/v1/records/${first.eventId}`, {
          key: h.keys.admin,
          method: 'PATCH',
          body: { values: { title: 'Mutated' } },
        })
      ).body.error.code,
    ).toBe('immutable_source_revision');
    expect(
      (
        await h.app.request('/v1/schema/changes', {
          key: h.keys.admin,
          body: {
            operations: [
              {
                op: 'create_object',
                object: {
                  nameSingular: 'sourceArchive',
                  namePlural: 'sourceArchives',
                  labelSingular: 'Archive',
                  labelPlural: 'Archives',
                  description: 'Fixture description.',
                  class: 'event',
                  fields: [],
                },
              },
            ],
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request('/v1/events/move', {
          key: h.keys.admin,
          body: {
            from: 'conversation',
            to: 'sourceArchive',
            events: [first.eventId],
            dryRun: true,
          },
        })
      ).body.error.code,
    ).toBe('immutable_source_revision');
    await h.queue.complete(source.run, { status: 'succeeded' });
  });
  it('applies auditable admin corrections and carries them through re-sync', async () => {
    const h = await setup(),
      source = await h.item();
    const notes = 'Imported notes. '.repeat(1500);
    const correctedNotes = notes.replace('Imported', 'Corrected');
    const initial = { ...h.event('Imported title'), summary: notes };
    const imported = await h.sync(source.key, source.itemId, '1', null, initial);
    expect(imported.status).toBe(200);
    const first = imported.body;
    const path = (id: string) => `/v1/events/${id}/correction`;
    const read = async (id: string) =>
      (await h.app.request(`/v1/events/${id}`, { key: h.keys.agent })).body.event;
    const patch = (id: string, body: unknown) =>
      h.app.request(path(id), { key: h.keys.admin, body });

    expect(
      (
        await h.app.request(path(first.eventId), {
          key: h.keys.agent,
          body: { title: 'Forbidden' },
        })
      ).status,
    ).toBe(403);
    expect((await patch(first.eventId, { occurredAt: '2026-11-11T10:00:00Z' })).status).toBe(400);
    expect((await patch(first.eventId, {})).status).toBe(400);

    expect((await patch(first.eventId, { summary: notes })).status).toBe(200);
    expect(
      await db.owner`select id from field_assertions
      where record_id = ${first.eventId} and not is_initial`,
    ).toHaveLength(0);

    const mcp = await h.app.mcpClient(h.keys.admin);
    try {
      const corrected = await mcp.call('correct_synced_event', {
        event: first.eventId,
        title: 'TeamEight planning',
        summary: correctedNotes,
      });
      expect(corrected.isError).toBe(false);
      expect(corrected.body).toMatchObject({
        eventId: first.eventId,
        sourceItemId: source.itemId,
        title: 'TeamEight planning',
        summary: correctedNotes,
      });
    } finally {
      await mcp.close();
    }
    expect((await patch(first.eventId, { title: 'TeamEight planning' })).status).toBe(200);
    const claims = (event: string) => db.owner`
      select value, is_initial, actor->>'id' as author, status
      from field_assertions where record_id = ${event} order by value`;
    expect(await claims(first.eventId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: 'Imported title',
          is_initial: true,
          status: 'superseded',
        }),
        { value: 'TeamEight planning', is_initial: false, author: 'admin', status: 'active' },
      ]),
    );
    expect(
      (await claims(first.eventId)).filter((c) => c.value === 'TeamEight planning'),
    ).toHaveLength(1);
    expect((await h.sync(source.key, source.itemId, '1', null, initial)).body.unchanged).toBe(true);

    const synced = await h.sync(source.key, source.itemId, '2', first.revisionId, {
      ...h.event('Updated provider title'),
      summary: 'Updated provider notes',
    });
    expect(synced.status).toBe(200);
    const next = synced.body;
    expect(next.eventId).not.toBe(first.eventId);
    expect(await read(next.eventId)).toMatchObject({
      title: 'TeamEight planning',
      summary: correctedNotes,
    });
    expect((await patch(first.eventId, { title: 'Stale correction' })).body.error).toMatchObject({
      code: 'source_superseded',
      details: { currentEventId: next.eventId },
    });
    const search = await h.app.request('/v1/search', {
      key: h.keys.agent,
      body: { query: 'TeamEight' },
    });
    expect(search.body.events).toEqual([
      expect.objectContaining({ id: next.eventId, title: 'TeamEight planning' }),
    ]);

    const cleared = await patch(next.eventId, { title: null });
    expect(cleared.body).toMatchObject({
      title: 'Updated provider title',
      summary: correctedNotes,
    });
    expect(await claims(next.eventId)).toEqual(
      expect.arrayContaining([
        {
          value: 'Updated provider title',
          is_initial: true,
          author: expect.any(String),
          status: 'active',
        },
        { value: 'TeamEight planning', is_initial: false, author: 'admin', status: 'retracted' },
      ]),
    );
    const third = await h.sync(
      source.key,
      source.itemId,
      '3',
      next.revisionId,
      h.event('Provider v3'),
    );
    expect(third.status).toBe(200);
    expect(await read(third.body.eventId)).toMatchObject({
      title: 'Provider v3',
      summary: correctedNotes,
    });
    expect((await patch(third.body.eventId, { summary: null })).body.summary).toBeNull();
    await h.queue.complete(source.run, { status: 'succeeded' });
  });

  it('checks a correction credential again after waiting on the source item', async () => {
    const h = await setup(),
      source = await h.item();
    const first = (await h.sync(source.key, source.itemId, '1', null)).body;
    const hash = createHash('sha256').update(h.keys.admin).digest('hex');
    const held = await holdLock(
      db,
      (tx) => tx`select id from source_items where id = ${source.itemId} for update`,
      (tx) => tx`update api_keys set scopes = array['write']::text[] where hash = ${hash}`,
    );
    const pending = h.app.request(`/v1/events/${first.eventId}/correction`, {
      key: h.keys.admin,
      body: { title: 'Forbidden correction' },
    });
    try {
      await lockWaiters(db, 1);
    } finally {
      await held.release();
    }
    const result = await pending;
    expect(result.status).toBe(403);
    expect(result.body.error.message).toBe('This action needs current workspace admin access');
    expect(
      await db.owner`select id from field_assertions
      where record_id = ${first.eventId} and not is_initial`,
    ).toHaveLength(0);
    await h.queue.complete(source.run, { status: 'succeeded' });
  });

  it('serializes a correction with a provider revision arriving at the same time', async () => {
    const h = await setup(),
      source = await h.item();
    const first = (await h.sync(source.key, source.itemId, '1', null)).body;
    const correct = (eventId: string) =>
      h.app.request(`/v1/events/${eventId}/correction`, {
        key: h.keys.admin,
        body: { title: 'Corrected concurrently' },
      });
    const [correction, sync] = await Promise.all([
      correct(first.eventId),
      h.sync(source.key, source.itemId, '2', first.revisionId, h.event('New provider title')),
    ]);
    expect(sync.status).toBe(200);
    const current = sync.body.eventId;
    if (correction.status === 409) {
      expect(correction.body.error).toMatchObject({
        code: 'source_superseded',
        details: { currentEventId: current },
      });
      expect((await correct(current)).status).toBe(200);
    } else {
      expect(correction.status).toBe(200);
    }
    const latest = await h.app.request(`/v1/events/${current}`, { key: h.keys.agent });
    expect(latest.body.event.title).toBe('Corrected concurrently');
    await h.queue.complete(source.run, { status: 'succeeded' });
  });

  it('serializes competing edits and explicitly ignores older comparable provider versions', async () => {
    const h = await setup(),
      s = await h.item();
    const first = (await h.sync(s.key, s.itemId, '9', null)).body;
    const results = await Promise.all(
      ['10', '11'].map((revision) =>
        h.sync(s.key, s.itemId, revision, first.revisionId, h.event(`Edited ${revision}`)),
      ),
    );
    expect(results.filter((r) => r.status === 200 && r.body.created)).toHaveLength(1);
    expect(
      results.every(
        (r) => r.status === 409 || (r.status === 200 && (r.body.created || r.body.stale)),
      ),
    ).toBe(true);
    const winner = results.find((r) => r.status === 200 && r.body.created)?.body;
    expect(winner).toBeTruthy();
    const stale = await h.sync(s.key, s.itemId, '2', null, h.event('Old delivery'));
    expect(stale.status).toBe(200);
    expect(stale.body.stale).toBe(true);
    expect(stale.body.eventId).toBe(winner.eventId);
    const [count] =
      await db.owner`select count(*)::int as n from source_revisions where item_id=${s.itemId}`;
    expect(count?.n).toBe(2);
  });
  it('replays under the accepted projection and sends changed revisions to the new location', async () => {
    const h = await setup();
    const source = await h.item();
    const first = await h.sync(source.key, source.itemId, '1', null);
    expect(first.status).toBe(200);
    const change = await h.app.request('/v1/schema/changes', {
      key: h.keys.admin,
      body: {
        operations: [
          {
            op: 'create_object',
            object: {
              class: 'event',
              nameSingular: 'call',
              namePlural: 'calls',
              labelSingular: 'Call',
              labelPlural: 'Calls',
              description: 'Fixture description.',
              fields: [{ name: 'tag', label: 'Tag', type: 'text' }],
            },
          },
        ],
      },
    });
    expect(change.status).toBe(200);
    const details = (await h.app.request(h.base, { key: h.keys.admin })).body;
    const target = details.bindingTargets.find((obj: { name: string }) => obj.name === 'call');
    const adopted = await h.app.request(`${h.base}/bindings`, {
      key: h.keys.admin,
      body: {
        releaseDigest: details.releaseDigest,
        revision: details.bindingsRevision,
        changes: [
          { binding: 'conversation', action: 'existing', id: target.id },
          {
            binding: 'conversation',
            field: 'tag',
            action: 'existing',
            id: target.fields.find((f: { name: string }) => f.name === 'tag').id,
          },
        ],
      },
    });
    expect(adopted.status).toBe(200);
    expect((await h.sync(source.key, source.itemId, '1', null)).status).toBe(409);
    const [pending] = await db.owner`select id from extension_jobs where installation_id=${h.id}
      and trigger_kind='install' and status='queued'`;
    const verification = await h.queue.claim(h.workspace.id, pending?.id, 're-plan verification');
    if (!verification) throw new Error('re-plan verification did not run');
    const verified = await h.app.request(`${h.base}/source/verify`, {
      key: await h.token(verification),
      body: { accountId: 'provider-workspace-1', sharing: 'workspace' },
    });
    expect(verified.body.sourceAccountId).toBe(h.accountId);
    await h.queue.complete(verification, { status: 'succeeded' });
    const run = await h.start(source.itemId);
    const replay = await h.sync(run.key, source.itemId, '1', null, {
      ...h.event(),
      fields: { tag: 'Enabled later' },
    });
    expect(replay.body).toMatchObject({
      eventId: first.body.eventId,
      unchanged: true,
      created: false,
    });
    expect(
      (await h.sync(run.key, source.itemId, '1', null, h.event('Changed title'))).body.error.code,
    ).toBe('source_revision_conflict');
    const unchanged = await h.sync(run.key, source.itemId, '2', first.body.revisionId);
    expect(unchanged.body).toMatchObject({ eventId: first.body.eventId, unchanged: true });
    const revised = await h.sync(run.key, source.itemId, '3', first.body.revisionId, {
      ...h.event('Changed title'),
      fields: { tag: 'New' },
    });
    expect(revised.body).toMatchObject({ previousEventId: first.body.eventId, created: true });
    const revisions = await db.owner`select o.name_singular, s.is_current from source_revisions s
      join records r on r.id=s.event_id join object_types o on o.id=r.object_type_id
      where s.item_id=${source.itemId} order by s.is_current`;
    expect(revisions).toEqual([
      { name_singular: 'conversation', is_current: false },
      { name_singular: 'call', is_current: true },
    ]);
  });

  it('deduplicates simultaneous deliveries durably and checks canonical content rather than trusting a digest', async () => {
    const h = await setup(),
      s = await h.item();
    const responses = await Promise.all([
      h.sync(s.key, s.itemId, '1', null),
      h.sync(s.key, s.itemId, '1', null),
    ]);
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(responses.map((response) => response.body.created).sort()).toEqual([false, true]);
    expect(responses[0]?.body.revisionId).toBe(responses[1]?.body.revisionId);
    expect(
      (await h.sync(s.key, s.itemId, '1', null, h.event('Conflicting replay'))).body.error.code,
    ).toBe('source_revision_conflict');
    const bad = await h.app.request(`${h.base}/source-events`, {
      key: s.key,
      body: {
        sourceItemId: s.itemId,
        providerRevision: '2',
        expectedRevisionId: responses[0]?.body.revisionId,
        contentDigest: 'a'.repeat(64),
        event: h.event('Wrong hash'),
      },
    });
    expect(bad.body.error.code).toBe('invalid_content_digest');
  });
  it('binds item access and ingestion authority to the installation and its current item job', async () => {
    const h = await setup(),
      scan = await h.start(),
      item = await h.reserve(scan.key);
    expect((await h.sync(scan.key, item, '1', null)).status).toBe(403);
    expect(
      (
        await h.app.request(`${h.base}/source/verify`, {
          key: scan.key,
          body: { accountId: 'spoof', sharing: 'workspace' },
        })
      ).status,
    ).toBe(403);
    await h.queue.complete(scan.run, { status: 'succeeded' });
    const s = await h.start(item);
    expect((await h.sync(s.key, randomUUID(), '1', null)).status).toBe(403);
    const other = await setup(),
      otherRun = await other.start();
    expect(
      (await h.app.request(`${h.base}/source-items/${item}`, { key: otherRun.key })).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`${h.base}/source-items`, {
          key: otherRun.key,
          body: { sourceAccountId: h.accountId, externalId: 'cross-workspace' },
        })
      ).status,
    ).toBe(404);
  });
  it('enforces never/everyone/contacted-first policies on the server', async () => {
    for (const policy of ['never', 'everyone', 'contacted_first'] as const) {
      const h = await setup(policy),
        s = await h.item();
      expect(
        (
          await h.sync(
            s.key,
            s.itemId,
            '1',
            null,
            h.event(policy, [
              { email: 'attendee@fixture.test' },
              { email: 'outbound@fixture.test', contacted: true },
            ]),
          )
        ).status,
      ).toBe(200);
      const [count] =
        await db.owner`select count(*)::int as n from record_identifiers where workspace_id=${h.workspace.id} and kind='email'`;
      expect(count?.n).toBe(policy === 'never' ? 0 : policy === 'everyone' ? 2 : 1);
    }
  });
  it('stages source-owned uploads only after the item is prepared', async () => {
    const h = await setup(),
      s = await h.item('not-yet-imported');
    const bytes = Buffer.from('pending source transcript'),
      metadata = {
        name: 'staged.txt',
        mediaType: 'text/plain',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sourceItemId: s.itemId,
      };
    expect(
      (
        await h.app.request('/v1/files/intents', {
          key: s.key,
          headers: { 'Idempotency-Key': 'unstaged' },
          body: metadata,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.app.request(`${h.base}/source-items/${s.itemId}/prepare`, {
          key: s.key,
          body: { participants: ['staged@fixture.test'] },
        })
      ).status,
    ).toBe(200);
    const intent = await h.app.request('/v1/files/intents', {
      key: s.key,
      headers: { 'Idempotency-Key': 'staged' },
      body: metadata,
    });
    expect(intent.status).toBe(201);
    expect(
      (
        await fetch(intent.body.upload.url, {
          method: 'PUT',
          headers: intent.body.upload.headers,
          body: bytes,
        })
      ).status,
    ).toBe(201);
  });
  it('stores the full text a source event carries, serves it and finds it by search', async () => {
    const h = await setup(),
      source = await h.item();
    const content = 'Dana: the budget for the zebrafinch rollout is approved.';
    const meeting = { ...h.event('Weekly sync'), content };
    const synced = await h.sync(source.key, source.itemId, '1', null, meeting);
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    const eventId = synced.body.eventId as string;
    // The content is part of the canonical event: a replay is the same import, a change is not.
    expect((await h.sync(source.key, source.itemId, '1', null, meeting)).body).toMatchObject({
      ...synced.body,
      created: false,
      unchanged: true,
    });
    const changed = await h.sync(source.key, source.itemId, '1', null, {
      ...meeting,
      content: 'Something else.',
    });
    expect(changed.status).toBe(409);

    const read = await h.app.request(`/v1/events/${eventId}`, { key: h.keys.agent });
    expect(read.body.event.content).toBe(true);
    const page = await h.app.request(`/v1/events/${eventId}/content`, { key: h.keys.agent });
    expect(page.status).toBe(200);
    expect(page.body).toEqual({
      parts: [
        { id: eventId, occurredAt: '2026-11-10T10:00:00.000Z', originalDate: null, text: content },
      ],
      nextAfter: null,
    });

    const byContent = await h.app.request('/v1/search', {
      key: h.keys.agent,
      body: { query: 'zebrafinch' },
    });
    expect(byContent.body.events).toEqual([
      expect.objectContaining({ id: eventId, title: 'Weekly sync', match: 'content' }),
    ]);
    const byTitle = await h.app.request('/v1/search', {
      key: h.keys.agent,
      body: { query: 'weekly' },
    });
    expect(byTitle.body.events).toHaveLength(1);
    expect(byTitle.body.events[0]).not.toHaveProperty('match');

    // An event without content has nothing more to read, and says so.
    await h.queue.complete(source.run, { status: 'succeeded' });
    const other = await h.item();
    const plain = await h.sync(other.key, other.itemId, '1', null, h.event('No transcript'));
    const plainId = plain.body.eventId as string;
    expect(
      (await h.app.request(`/v1/events/${plainId}`, { key: h.keys.agent })).body.event,
    ).not.toHaveProperty('content');
    const missing = await h.app.request(`/v1/events/${plainId}/content`, { key: h.keys.agent });
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toContain('has no stored content');
  });

  it('imports a finalized transcript by permanent field key and distinguishes a transient miss from verified deletion', async () => {
    const h = await setup(),
      s = await h.item();
    expect(
      (
        await h.app.request(`${h.base}/source-items/${s.itemId}/prepare`, {
          key: s.key,
          body: { participants: [] },
        })
      ).status,
    ).toBe(200);
    const bytes = Buffer.from('immutable evidence'),
      metadata = {
        name: 'meeting.txt',
        mediaType: 'text/plain',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sourceItemId: s.itemId,
      };
    const intent = await h.app.request('/v1/files/intents', {
      key: s.key,
      headers: { 'Idempotency-Key': 'source-file' },
      body: metadata,
    });
    expect(intent.status).toBe(201);
    await fetch(intent.body.upload.url, {
      method: 'PUT',
      headers: intent.body.upload.headers,
      body: bytes,
    });
    expect(
      (await h.app.request(`/v1/files/${intent.body.id}/finalize`, { key: s.key, method: 'POST' }))
        .status,
    ).toBe(200);
    const [field] =
      await db.owner`select key,universal_id from fields where workspace_id=${h.workspace.id} and type='files'`;
    const imported = await h.sync(s.key, s.itemId, '1', null, {
      ...h.event('Transcript'),
      fields: { transcript: [intent.body.id] },
    } as ReturnType<typeof h.event>);
    expect(imported.status).toBe(200);
    expect(
      (
        await h.sync(s.key, s.itemId, '2', imported.body.revisionId, {
          ...h.event('Transcript'),
          fields: { transcript: [intent.body.id], [field?.universal_id]: [intent.body.id] },
        })
      ).body.error.code,
    ).toBe('invalid_source_field');
    const download = await h.app.request(`/v1/files/${intent.body.id}/download`, {
      key: h.keys.admin,
      method: 'POST',
    });
    expect(download.status).toBe(200);
    expect(await (await fetch(download.body.url)).text()).toBe(bytes.toString());
    const retryIntent = await h.app.request('/v1/files/intents', {
      key: s.key,
      headers: { 'Idempotency-Key': 'same-source-bytes' },
      body: metadata,
    });
    expect(retryIntent.status).toBe(201);
    await fetch(retryIntent.body.upload.url, {
      method: 'PUT',
      headers: retryIntent.body.upload.headers,
      body: bytes,
    });
    await h.app.request(`/v1/files/${retryIntent.body.id}/finalize`, {
      key: s.key,
      method: 'POST',
    });
    const unchanged = await h.sync(s.key, s.itemId, '2', imported.body.revisionId, {
      ...h.event('Transcript'),
      fields: { transcript: [retryIntent.body.id] },
    } as ReturnType<typeof h.event>);
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.unchanged).toBe(true);
    expect(unchanged.body.eventId).toBe(imported.body.eventId);
    const path = `${h.base}/source-items/${s.itemId}/unavailable`;
    expect(
      (await h.app.request(path, { key: s.key, body: { status: 'unavailable' } })).body.state,
    ).toBe('unavailable');
    expect((await h.app.request(path, { key: s.key, body: { status: 'deleted' } })).status).toBe(
      400,
    );
    expect(
      (
        await h.app.request(path, {
          key: s.key,
          body: { status: 'deleted', evidence: 'provider_event' },
        })
      ).body.state,
    ).toBe('deleted');
    expect(
      (await h.sync(s.key, s.itemId, '2', imported.body.revisionId, h.event('Recreate'))).body.error
        .code,
    ).toBe('source_retracted');
    expect(
      (await h.app.request(`/v1/events/${imported.body.eventId}`, { key: h.keys.admin })).status,
    ).toBe(200);
  });
  it('refuses run tokens at /mcp: runs use only the REST runtime and API', async () => {
    const h = await setup(),
      s = await h.item();
    // The same token works over REST.
    expect((await h.app.request(`${h.base}/source-items/${s.itemId}`, { key: s.key })).status).toBe(
      200,
    );
    const res = await h.app.request('/mcp', {
      key: s.key,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });
  it('applies the reviewed retract policy only after definitive provider deletion', async () => {
    const h = await setup('never', true, 'retract'),
      s = await h.item();
    const imported = await h.sync(s.key, s.itemId, '1', null);
    expect(imported.status).toBe(200);
    const path = `${h.base}/source-items/${s.itemId}/unavailable`;
    expect(
      (await h.app.request(path, { key: s.key, body: { status: 'unavailable' } })).body.state,
    ).toBe('unavailable');
    expect(
      (await h.app.request(`/v1/events/${imported.body.eventId}`, { key: h.keys.admin })).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(path, {
          key: s.key,
          body: { status: 'deleted', evidence: 'definitive_lookup' },
        })
      ).body.state,
    ).toBe('retracted');
    expect(
      (await h.app.request(`/v1/events/${imported.body.eventId}`, { key: h.keys.admin })).status,
    ).toBe(404);
    expect(
      (await h.sync(s.key, s.itemId, '2', imported.body.revisionId, h.event('Recreate'))).body.error
        .code,
    ).toBe('source_retracted');
  });
  it("keeps imported content after a definitive deletion when the admin chose keep over the release's retract", async () => {
    const h = await setup('never', true, 'retract', { deleteChoice: 'keep' }),
      s = await h.item();
    const imported = await h.sync(s.key, s.itemId, '1', null);
    expect(imported.status).toBe(200);
    const deleted = await h.app.request(`${h.base}/source-items/${s.itemId}/unavailable`, {
      key: s.key,
      body: { status: 'deleted', evidence: 'definitive_lookup' },
    });
    expect(deleted.body.state).toBe('deleted');
    expect(
      (await h.app.request(`/v1/events/${imported.body.eventId}`, { key: h.keys.admin })).status,
    ).toBe(200);
  });
  it('leaves the source item and event intact when another installation owns a unique field', async () => {
    const publisher = extensionFixture({
      execution: 'standalone',
      scopes: ['read', 'write'],
      bindings: [
        {
          key: 'conversation',
          creates: true,
          label: 'Conversations',
          description: 'A unique app reference.',
          class: 'event',
          access: 'write',
          required: true,
          fields: [
            {
              key: 'reference',
              label: 'App reference',
              description: 'Fixture description.',
              types: ['text'],
              required: true,
              owned: true,
              installationOwned: true,
              create: {
                universalId: randomUUID(),
                name: 'reference',
                label: 'App reference',
                type: 'text',
                description: 'Fixture description.',
                isUnique: true,
              },
            },
          ],
        },
      ],
    });
    const h = await setup('never', true, 'retract', { extra: publisher });
    const item = await h.item();
    const imported = await h.sync(item.key, item.itemId, '1', null);
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    const input = {
      registrationId: publisher.universalId,
      version: publisher.version,
      settings: {},
    };
    const reviewed = await h.app.request('/v1/extensions/preview', {
      key: h.keys.admin,
      body: input,
    });
    expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
    const installed = await h.app.request('/v1/extensions', {
      key: h.keys.admin,
      body: { ...input, planDigest: reviewed.body.planDigest },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    const ownerPath = `/v1/extensions/${installed.body.id}`;
    const credential = await h.app.request(`${ownerPath}/keys`, {
      key: h.keys.admin,
      body: { expectedGeneration: installed.body.generation, scopes: ['read', 'write'] },
    });
    expect(credential.status).toBe(201);
    const key = credential.body.key;
    const plan = await h.app.request(`${ownerPath}/bindings`, { key });
    const ownedEvent = await h.app.request('/v1/events', {
      key,
      body: {
        type: 'conversation',
        channel: 'ownership-fixture',
        occurredAt: '2026-11-10T10:00:00Z',
        fields: { reference: 'external-reference' },
        bindings: bindingStamp(plan.body, 'conversation'),
      },
    });
    expect(ownedEvent.status, JSON.stringify(ownedEvent.body)).toBe(201);
    const eventId = ownedEvent.body.id;
    // Model an existing owned event that is also a managed source revision.
    // Public writes keep a managed revision immutable once it is linked.
    await db.owner`update source_revisions set event_id=${eventId} where id=${imported.body.revisionId}`;
    const state = () => db.owner`
      select s.state, r.deleted_at from source_items s join source_revisions v on v.item_id=s.id
      join records r on r.id=v.event_id where s.id=${item.itemId} and v.is_current`;
    const before = await state();
    const retract = () =>
      h.app.request(`${h.base}/source-items/${item.itemId}/unavailable`, {
        key: item.key,
        body: { status: 'deleted', evidence: 'definitive_lookup' },
      });
    const refused = await retract();
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error.code).toBe('installation_owned');
    expect(await state()).toEqual(before);
    expect(
      (await h.app.request(`/v1/events/${eventId}`, { key: h.keys.admin })).body.fields.reference,
    ).toBe('external-reference');
    expect(
      (
        await h.app.request(`${ownerPath}/uninstall`, {
          key: h.keys.admin,
          method: 'POST',
        })
      ).body.state,
    ).toBe('uninstalled');
    const retried = await retract();
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body.state).toBe('retracted');
  });

  it('purges all managed-source stores with a workspace while preserving pending byte erasure', async () => {
    const h = await setup(),
      s = await h.item();
    expect(
      (
        await h.app.request(`${h.base}/source-items/${s.itemId}/prepare`, {
          key: s.key,
          body: { participants: ['purge@fixture.test'] },
        })
      ).status,
    ).toBe(200);
    expect((await h.sync(s.key, s.itemId, '1', null, h.event('Purge'))).status).toBe(200);
    expect(
      (
        await h.app.request('/v1/files/intents', {
          key: s.key,
          headers: { 'Idempotency-Key': 'purge' },
          body: {
            name: 'purge.txt',
            mediaType: 'text/plain',
            bytes: 5,
            sha256: 'a'.repeat(64),
            sourceItemId: s.itemId,
          },
        })
      ).status,
    ).toBe(201);
    await db.owner`delete from workspaces where id=${h.workspace.id}`;
    for (const table of [
      'source_accounts',
      'source_bindings',
      'source_items',
      'source_revisions',
      'source_receipts',
      'files',
      'extension_jobs',
    ])
      expect(
        await db.owner.unsafe(`select 1 from ${table} where workspace_id=$1`, [h.workspace.id]),
      ).toHaveLength(0);
    expect(
      await db.owner`select id from file_deletions where workspace_id=${h.workspace.id}`,
    ).toHaveLength(1);
  });
});

const updateOnlyCreationFixture = extensionFixture({
  name: 'creation-audit',
  execution: 'standalone',
  scopes: ['read', 'write'],
  bindings: [
    {
      ...testCompanyBinding,
      creates: undefined,
      fields: testCompanyBinding.fields
        .filter((field) => field.key !== 'attachments')
        .map((field) => ({ ...field, lookup: undefined })),
    },
    {
      key: 'conversation',
      label: 'Conversations',
      description: 'Replay existing events.',
      class: 'event',
      access: 'write',
      required: true,
      fields: [],
    },
  ],
});

async function standaloneCreationAudit() {
  const manifest = updateOnlyCreationFixture;
  const h = await setup('never', true, 'keep', { extra: manifest });
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const preview = await h.app.request('/v1/extensions/preview', { key: h.keys.admin, body: input });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const installed = await h.app.request('/v1/extensions', {
    key: h.keys.admin,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { ...input, planDigest: preview.body.planDigest },
  });
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const base = `/v1/extensions/${installed.body.id}`;
  const issued = await h.app.request(`${base}/keys`, {
    key: h.keys.admin,
    body: { expectedGeneration: installed.body.generation, scopes: ['read', 'write'] },
  });
  expect(issued.status).toBe(201);
  const key = issued.body.key;
  const plan = await h.app.request(`${base}/bindings`, { key });
  expect(plan.status).toBe(200);
  return { ...h, key, stamp: (binding: string) => bindingStamp(plan.body, binding) };
}

// Model a stored plan that no longer authorizes a managed insert. A valid manifest
// cannot normally produce it, but the runtime still checks the approved plan.
async function removeCreation(id: string, key: string) {
  await db.owner`update extension_installations i set bindings = jsonb_set(bindings, '{declarations}', (
    select jsonb_agg(case when declaration->>'key' = ${key} then declaration - 'creates' else declaration end)
    from jsonb_array_elements(i.bindings->'declarations') declaration
  )) where i.id = ${id}`;
}

async function expectCreationRefused(response: {
  status: number;
  body: { error?: { code: string } };
}) {
  expect(response.status, JSON.stringify(response.body)).toBe(409);
  expect(response.body.error?.code).toBe('binding_unavailable');
}

it.each([
  [
    'standalone record creation',
    async () => {
      const h = await standaloneCreationAudit();
      expect(
        (
          await h.app.request('/v1/objects/company/records', {
            key: h.key,
            body: { bindings: h.stamp('company'), values: { name: 'New company' } },
          })
        ).status,
      ).toBe(201);
    },
  ],
  [
    'standalone upsert',
    async () => {
      const h = await standaloneCreationAudit();
      const record = await h.app.request('/v1/objects/company/records', {
        key: h.keys.admin,
        body: { values: { externalKey: 'existing-company' } },
      });
      expect(record.status).toBe(201);
      const upsert = (externalKey: string) =>
        h.app.request('/v1/objects/company/upsert', {
          key: h.key,
          body: {
            bindings: h.stamp('company'),
            match: { externalKey },
            values: { name: 'Upserted' },
            ifMissing: 'create',
          },
        });
      expect((await upsert('missing-company')).body.created).toBe(true);
      expect((await upsert('existing-company')).body).toMatchObject({
        id: record.body.id,
        created: false,
      });
    },
  ],
  [
    'standalone event logging',
    async () => {
      const h = await standaloneCreationAudit();
      const event = {
        type: 'conversation',
        channel: 'creation-audit',
        externalId: randomUUID(),
        occurredAt: '2026-01-01T12:00:00Z',
        title: 'Creation audit',
      };
      const log = (eventInput: typeof event | Omit<typeof event, 'externalId'>) =>
        h.app.request('/v1/events', {
          key: h.key,
          body: { ...eventInput, bindings: h.stamp('conversation') },
        });
      const saved = await log(event);
      expect(saved.status).toBe(201);
      const { externalId: _externalId, ...unidentified } = event;
      expect((await log(unidentified)).status).toBe(201);
      const about = await h.app.request('/v1/objects/company/records', {
        key: h.keys.admin,
        body: { values: { name: 'Linked company' } },
      });
      const replay = await h.app.request('/v1/events', {
        key: h.key,
        body: { ...event, bindings: h.stamp('conversation'), about: [about.body.id] },
      });
      expect(replay.status).toBe(200);
      expect(replay.body).toMatchObject({
        id: saved.body.id,
        created: false,
        added: { about: [about.body.id] },
      });
    },
  ],
  [
    'ordinary hosted writes with bindings',
    async () => {
      const h = await setup();
      const { key } = await h.start();
      expect(
        (
          await h.app.request('/v1/objects/person/records', {
            key,
            body: { values: { name: { first: 'New', last: 'contact' } } },
          })
        ).status,
      ).toBe(201);
      const logged = await h.app.request('/v1/events', {
        key,
        body: { type: 'conversation', channel: 'audit-run', occurredAt: '2026-01-01T12:00:00Z' },
      });
      expect(logged.status, JSON.stringify(logged.body)).toBe(201);
    },
  ],
  [
    'managed source revisions',
    async () => {
      const h = await setup();
      const item = await h.item();
      const first = await h.sync(item.key, item.itemId, '1', null);
      expect(first.status).toBe(200);
      await removeCreation(h.id, 'conversation');
      const replay = await h.sync(item.key, item.itemId, '1', null);
      expect(replay.body).toMatchObject({ eventId: first.body.eventId, unchanged: true });
      await expectCreationRefused(
        await h.sync(item.key, item.itemId, '2', first.body.revisionId, h.event('Updated')),
      );
    },
  ],
  [
    'managed source tasks',
    async () => {
      const h = await setup('never', true, 'keep', { withTasks: true });
      const item = await h.item();
      const first = await h.sync(item.key, item.itemId, '1', null);
      expect(first.status).toBe(200);
      const tasks = async (externalId: string) => {
        const current = await h.app.request(`${h.base}/source-items/${item.itemId}`, {
          key: item.key,
        });
        return h.app.request(`${h.base}/source-items/${item.itemId}/tasks`, {
          key: item.key,
          body: {
            expectedRevisionId: first.body.revisionId,
            expectedTaskRevision: current.body.taskWriteRevision,
            complete: false,
            tasks: [{ externalId, status: 'open', title: 'Task', contactEmails: [] }],
          },
        });
      };
      const authorized = await tasks('allowed');
      expect(authorized.status, JSON.stringify(authorized.body)).toBe(200);
      expect(authorized.body.applied).toBe(1);
      await removeCreation(h.id, 'task');
      await expectCreationRefused(await tasks('refused'));
    },
  ],
  [
    'managed participant creation',
    async () => {
      for (const policy of ['never', 'everyone'] as const) {
        const h = await setup(policy);
        const item = await h.item();
        const email = `${randomUUID()}@example.test`;
        const synced = await h.sync(
          item.key,
          item.itemId,
          '1',
          null,
          h.event('Meeting', [{ email }]),
        );
        expect(synced.status).toBe(200);
        const matches =
          await db.owner`select record_id from record_identifiers where workspace_id=${h.workspace.id} and value=${email}`;
        expect(matches).toHaveLength(policy === 'everyone' ? 1 : 0);
      }
    },
  ],
  [
    'Gmail message insertion and replay',
    async () => {
      const h = await setupGmailEvidence(db);
      await h.person('dana@example.com');
      const mailbox = await h.mailbox('creation-audit');
      const original = await h.save(mailbox);
      expect(original).toMatchObject({ kind: 'imported', created: true });
      const updateOnly = {
        ...mailbox,
        plan: {
          ...mailbox.plan,
          declarations: mailbox.plan.declarations.map((declaration) =>
            declaration.key === 'email' ? { ...declaration, creates: undefined } : declaration,
          ),
        },
      };
      expect(await h.save(updateOnly)).toMatchObject({ kind: 'imported', created: false });
      await expect(
        h.save(updateOnly, {
          messageId: 'new-message',
          rfcMessageId: '<new-message@example.test>',
        }),
      ).rejects.toMatchObject({ code: 'binding_unavailable' });
    },
  ],
  [
    'a fact write, which creates no record',
    async () => {
      const h = await standaloneCreationAudit();
      const seed = await h.app.request('/v1/objects/company/records', {
        key: h.keys.admin,
        body: { values: { name: 'Fact subject' } },
      });
      const remembered = await h.app.request(`/v1/records/${seed.body.id}/facts`, {
        key: h.key,
        body: { text: 'An update under the ordinary facts scope.' },
      });
      expect(remembered.status, JSON.stringify(remembered.body)).toBe(201);
      expect(remembered.body.fact.sources).toEqual([]);
    },
  ],
] as const)('audits creation authorization on %s', async (_path, test) => test());
