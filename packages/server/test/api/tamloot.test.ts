import { randomBytes, randomUUID } from 'node:crypto';
import { type Invocation, isRetryLater, retryLaterResult } from '@retainer/extension';
import { executeTamloot } from '@retainer/runner/tamloot';
import { TAMLOOT, tamlootManifest } from '@retainer/runner/tamloot-contract';
import { generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { type ClaimedJob, ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { SecretBroker, SecretCipher } from '../../src/extension-runtime/secrets.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { installReviewed } from '../helpers/extensions.js';

const db = useTestDatabase();
let tokens: RunTokens, broker: SecretBroker;
beforeAll(async () => {
  const keys = await generateKeyPair('EdDSA');
  tokens = new RunTokens({
    issuer: 'https://retainer.test',
    keyId: 'tamloot',
    signingKey: keys.privateKey,
    verificationKey: keys.publicKey,
  });
  broker = new SecretBroker(
    db.connect({ role: 'retainer_secret_broker' }),
    new SecretCipher('test', new Map([['test', randomBytes(32)]])),
  );
});
async function fixture(
  createPeople: 'known_only' | 'never' | 'everyone' = 'everyone',
  custom = false,
  settings: { backfillDays?: number } = {},
) {
  const manifest = tamlootManifest({
      packageDigest: 'a'.repeat(64),
      handlerDigest: 'b'.repeat(64),
      runtimeContract: 1,
    }),
    catalog = new ExtensionCatalog([
      { manifest, actorCeiling: 'integration', runtimeEnabled: true },
    ]);
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.list().map((r) => r.digest)),
    runTokens: tokens,
    extensionSecrets: broker,
  });
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Tamloot ${randomUUID()}`, template: custom ? null : 'starter' },
    {
      admin: {
        actor: { type: 'user', id: 'admin', name: 'Admin' },
        scopes: ['admin', 'read', 'write'],
      },
      member: { actor: { type: 'user', id: 'member', name: 'Dana' }, scopes: ['read', 'write'] },
      second: { actor: { type: 'user', id: 'second', name: 'Noa' }, scopes: ['read', 'write'] },
      agent: { actor: { type: 'agent', id: 'schema-designer' }, scopes: ['read', 'schema:write'] },
    },
  );
  if (custom) {
    const schema = await app.request('/v1/schema/changes', {
      key: keys.agent,
      body: {
        workspaceBindings: {
          contact: { object: 'customer', emails: 'emails', phones: 'phones' },
          conversation: { object: 'clientCall', notes: 'notes' },
        },
        operations: [
          {
            op: 'create_object',
            object: {
              nameSingular: 'customer',
              namePlural: 'customers',
              labelSingular: 'Customer',
              labelPlural: 'Customers',
              labelField: 'name',
              fields: [
                { name: 'name', label: 'Name', type: 'text' },
                { name: 'emails', label: 'Emails', type: 'emails', isUnique: true },
                { name: 'phones', label: 'Phones', type: 'phones' },
              ],
            },
          },
          {
            op: 'create_object',
            object: {
              nameSingular: 'clientCall',
              namePlural: 'clientCalls',
              labelSingular: 'Interaction',
              labelPlural: 'Interactions',
              class: 'event',
              fields: [{ name: 'notes', label: 'Notes', type: 'text' }],
            },
          },
          {
            op: 'create_object',
            object: {
              nameSingular: 'client',
              namePlural: 'clients',
              labelSingular: 'Client',
              labelPlural: 'Clients',
              labelField: 'name',
              fields: [{ name: 'name', label: 'Name', type: 'text' }],
            },
          },
          {
            op: 'create_object',
            object: {
              nameSingular: 'contact',
              namePlural: 'contacts',
              labelSingular: 'Contact',
              labelPlural: 'Contacts',
              labelField: 'name',
              fields: [
                { name: 'name', label: 'Name', type: 'text' },
                { name: 'emailAddresses', label: 'Email addresses', type: 'emails' },
                {
                  name: 'client',
                  label: 'Client',
                  type: 'relation',
                  isNullable: false,
                  settings: { targetObject: 'client' },
                },
              ],
            },
          },
          {
            op: 'create_object',
            object: {
              nameSingular: 'action',
              namePlural: 'actions',
              labelSingular: 'Action',
              labelPlural: 'Actions',
              labelField: 'subject',
              fields: [
                { name: 'subject', label: 'Subject', type: 'text' },
                {
                  name: 'state',
                  label: 'State',
                  type: 'select',
                  settings: { options: [{ value: 'idea', label: 'Idea' }] },
                },
                {
                  name: 'contact',
                  label: 'Contact',
                  type: 'relation',
                  settings: { targetObject: 'contact' },
                },
              ],
            },
          },
        ],
      },
    });
    expect(schema.body.status).toBe('proposed');
    const approval = await app.request(`/v1/schema/changes/${schema.body.change.id}/approve`, {
      key: keys.admin,
      method: 'POST',
    });
    expect(approval.body.status).toBe('applied');
  }
  const input = {
    registrationId: manifest.universalId,
    version: manifest.version,
    settings: { shareMeetings: true, createPeople },
    bindings: custom
      ? {
          person: {
            action: 'existing',
            objects: ['contact'],
            fields: {
              emails: { action: 'existing', field: 'emailAddresses' },
            },
          },
          task: {
            action: 'existing',
            objects: ['action'],
            fields: {
              title: { action: 'existing', field: 'subject' },
              status: {
                action: 'existing',
                field: 'state',
                values: {
                  open: 'idea',
                  done: { value: 'completed', label: 'Completed' },
                },
              },
              person: { action: 'existing', field: 'contact' },
            },
          },
        }
      : {
          task: {
            action: 'existing',
            objects: ['task'],
            fields: {
              status: {
                action: 'existing',
                field: 'status',
                values: { open: 'todo', done: 'done' },
              },
            },
          },
        },
  };
  const installed = await installReviewed(app, keys.admin, input);
  const id = installed.id,
    base = `/v1/extensions/${id}`,
    queue = new ExtensionQueue(app.sql, catalog.runtime);
  const [installJob] =
    await db.owner`select id from extension_jobs where installation_id=${id} and trigger_kind='install'`;
  const install = await queue.claim(workspace.id, installJob!.id, 'install');
  expect(install).not.toBeNull();
  await queue.complete(install!, { status: 'succeeded' });
  const sessionId = randomUUID(),
    accountId = randomUUID(),
    secondAccountId = randomUUID(),
    task1 = randomUUID(),
    task2 = randomUUID();
  let participants: { name: string; emails: string[]; phones?: string[] }[] = [
    { name: 'Participant', emails: ['participant@tamloot.test'] },
  ];
  let sessionDate = new Date(Date.now() - 86400000).toISOString();
  let version = 1,
    status = 200,
    expire = false,
    quiet = false,
    taskRows: {
      id: string;
      content: string;
      status: string;
      contact_emails: string[];
      contact_phones?: string[];
    }[] = [
      {
        id: task1,
        content: 'First action',
        status: 'open',
        contact_emails: ['participant@tamloot.test'],
      },
      { id: task2, content: 'Second action', status: 'done', contact_emails: [] },
    ];
  let cursor = 1;
  let checkpointFailures = 0,
    checkpointCommitsBeforeFailure = false;
  const requests: string[] = [],
    bodies: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    if (target.origin === 'https://retainer.test') {
      if (target.pathname.endsWith('/runtime/checkpoint') && checkpointFailures > 0) {
        checkpointFailures--;
        if (checkpointCommitsBeforeFailure) await app.inProcessFetch(url, init);
        return Response.json(
          { error: { code: 'unavailable', message: 'fixture checkpoint outage' } },
          { status: 503 },
        );
      }
      if (init?.body) bodies.push(String(init.body));
      return app.inProcessFetch(url, init);
    }
    expect(target.origin).toBe('https://api.tamloot.cc');
    const credential = new Headers(init?.headers).get('authorization');
    expect(['Bearer fixture-tamloot-member', 'Bearer fixture-tamloot-second']).toContain(
      credential,
    );
    // Each member has their own Tamloot account, with a copy of the same meeting.
    const second = credential === 'Bearer fixture-tamloot-second';
    expect(init?.redirect).toBe('error');
    requests.push(target.pathname);
    if (status === 401 || status === 429)
      return Response.json(
        { private: 'NEVER STORE THIS' },
        { status, headers: { 'retry-after': '90' } },
      );
    if (target.pathname === '/v1/me')
      return Response.json({
        data: { user_id: second ? secondAccountId : accountId, email: 'owner@tamloot.test' },
      });
    if (target.pathname === '/v1/changes/head')
      return Response.json({ data: { cursor: `head-${cursor}` } });
    if (target.pathname === '/v1/sessions') {
      expect(target.searchParams.get('limit')).toBe('25');
      return Response.json({
        data: [{ id: sessionId, recording_status: 'completed' }],
        pagination: { has_more: false, next_offset: null },
      });
    }
    if (target.pathname === '/v1/changes') {
      if (expire) {
        expire = false;
        return Response.json({ code: 'cursor_expired' }, { status: 410 });
      }
      cursor++;
      return Response.json({
        data: (quiet ? [] : [true]).map(() => ({
          entity: 'task',
          entity_id: task1,
          session_id: sessionId,
          op: 'delete',
          revision: version,
        })),
        has_more: false,
        next_cursor: `head-${cursor}`,
      });
    }
    if (target.pathname === `/v1/sessions/${sessionId}`) {
      if (status !== 200) return Response.json({ private: 'NEVER STORE THIS' }, { status });
      return Response.json({
        data: {
          id: sessionId,
          revision: version,
          session_date: sessionDate,
          title: `Meeting ${version}`,
          recording_status: 'completed',
          participants,
          notes: [{ title: 'Notes', content: 'a'.repeat(22000) }],
          transcript: 'NEVER IMPORT TRANSCRIPT',
          google_doc_link: 'NEVER IMPORT LINK',
        },
      });
    }
    expect(target.pathname).toBe('/v1/tasks');
    expect(target.searchParams.get('session_id')).toBe(sessionId);
    return Response.json({ data: second ? [] : taskRows });
  };
  async function execute(job: ClaimedJob) {
    if (job.system) {
      const result = { status: 'succeeded' } as const;
      await queue.complete(job, result);
      return result;
    }
    const token = await tokens.issue(app.sql, job, manifest.universalId, job.scopes);
    const result = await executeTamloot(
      {
        protocolVersion: 1,
        runId: job.jobId,
        attempt: job.attempt,
        installationId: id,
        releaseDigest: job.releaseDigest,
        functionId: job.functionId,
        input: job.input as Invocation['input'],
        apiOrigin: 'https://retainer.test',
        runToken: token,
        deadline: job.deadline.toISOString(),
      },
      new AbortController().signal,
      transport,
      { pacingMs: 0 },
    ).catch((error) => {
      if (isRetryLater(error)) return retryLaterResult(error);
      throw error;
    });
    await queue.complete(job, result);
    return result;
  }
  async function drain() {
    const results = [];
    for (let n = 0; n < 25; n++) {
      const [next] =
        await db.owner`select id from extension_jobs where installation_id=${id} and status='queued' and available_at<=clock_timestamp() order by created_at,id limit 1`;
      if (!next) return results;
      const run = await queue.claim(workspace.id, next.id, 'tamloot-fixture');
      if (!run) throw new Error('missing fixture claim');
      results.push(await execute(run));
      if (results.at(-1)?.status === 'retry') return results;
    }
    throw new Error('fixture queue did not drain');
  }
  /** Runs every ready job of every connection, one from each at the same time. */
  async function drainTogether() {
    const results: { status: string }[] = [];
    for (let n = 0; n < 25; n++) {
      const ready = await db.owner`
        select distinct on (connection_id) id from extension_jobs
        where installation_id=${id} and status='queued' and available_at<=clock_timestamp()
        order by connection_id, created_at, id`;
      if (!ready.length) return results;
      const runs = [];
      for (const next of ready) {
        const run = await queue.claim(workspace.id, next.id, 'tamloot-together');
        if (!run) throw new Error('missing fixture claim');
        runs.push(run);
      }
      results.push(...(await Promise.all(runs.map(execute))));
    }
    throw new Error('fixture queue did not drain');
  }
  async function connect(member: 'member' | 'second' = 'member') {
    const stage = await app.request(`${base}/connections/secrets`, {
      key: keys[member],
      body: { name: 'apiKey', value: `fixture-tamloot-${member}` },
    });
    expect(stage.status).toBe(201);
    const connected = await app.request(`${base}/connections`, {
      key: keys[member],
      body: {
        settings: { backfillDays: settings.backfillDays ?? 31 },
        secretRefs: { apiKey: stage.body.pendingSecretId },
      },
    });
    expect(connected.status).toBe(201);
    return connected.body.id as string;
  }
  async function duePolls() {
    await queue.scheduleTick(workspace.id, id);
    await db.owner`update extension_schedules set next_due_at=clock_timestamp()-interval '5 minutes' where installation_id=${id} and connection_id is not null`;
    await queue.scheduleTick(workspace.id, id);
  }
  async function poll() {
    await duePolls();
    return drain();
  }
  async function pollTogether() {
    await duePolls();
    return drainTogether();
  }
  return {
    app,
    keys,
    workspace: workspace.id,
    id,
    base,
    connect,
    poll,
    duePolls,
    pollTogether,
    drain,
    requests,
    bodies,
    task1,
    task2,
    failNextCheckpoint: (afterCommit = false) => {
      checkpointFailures++;
      checkpointCommitsBeforeFailure = afterCommit;
    },
    retryNow: async () => {
      await db.owner`update extension_jobs set available_at=clock_timestamp() where installation_id=${id} and status='queued'`;
    },
    runNext: async () => {
      const [next] =
        await db.owner`select id from extension_jobs where installation_id=${id} and status='queued' and available_at<=clock_timestamp() order by source_item_id is not null,created_at,id limit 1`;
      if (!next) throw new Error('missing next fixture job');
      const run = await queue.claim(workspace.id, next.id, 'tamloot-step');
      if (!run) throw new Error('missing next fixture claim');
      return { functionId: run.functionId, result: await execute(run) };
    },
    setParticipants: (v: typeof participants) => {
      participants = v;
    },
    setSessionDate: (v: string) => {
      sessionDate = v;
    },
    setVersion: (v: number) => {
      version = v;
    },
    setStatus: (v: number) => {
      status = v;
    },
    /** Nothing changes in Tamloot from here on. */
    quietFeed: () => {
      quiet = true;
    },
    expire: () => {
      expire = true;
    },
    setTasks: (v: typeof taskRows) => {
      taskRows = v;
    },
  };
}
describe('Tamloot bundle through real API and Postgres with provider HTTP fixtures', () => {
  it('syncs meetings and linked actions in a workspace an agent designed from scratch', async () => {
    const h = await fixture('everyone', true);
    h.setTasks([
      {
        id: h.task1,
        content: 'Follow up',
        status: 'open',
        contact_emails: ['participant@tamloot.test'],
      },
      {
        id: h.task2,
        content: 'Send notes',
        status: 'done',
        contact_emails: ['participant@tamloot.test'],
      },
    ]);
    const schema = await h.app.request('/v1/schema', { key: h.keys.admin });
    const contact = schema.body.objects.find(
      (object: { nameSingular: string }) => object.nameSingular === 'contact',
    );
    expect(contact.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'emailAddresses', isUnique: true }),
        expect.objectContaining({ name: 'client', isNullable: false }),
      ]),
    );
    const customer = await h.app.request('/v1/objects/client/records', {
      key: h.keys.admin,
      body: { values: { name: 'Customer' } },
    });
    const existing = await h.app.request('/v1/objects/contact/records', {
      key: h.keys.admin,
      body: {
        values: {
          name: 'Participant',
          emailAddresses: 'participant@tamloot.test',
          client: customer.body.id,
        },
      },
    });
    expect(existing.status, JSON.stringify(existing.body)).toBe(201);
    await h.connect();
    const results = await h.drain();
    expect(results.every((result) => result.status === 'succeeded')).toBe(true);
    const found = await h.app.request('/v1/objects/contact/query', { key: h.keys.admin, body: {} });
    expect(found.body.records).toHaveLength(1);
    const context = await h.app.request(`/v1/records/${found.body.records[0].id}/context`, {
      key: h.keys.admin,
    });
    expect(context.body.linkedRecords).toMatchObject([
      {
        object: 'action',
        items: expect.arrayContaining([
          expect.objectContaining({ selects: { state: 'idea' } }),
          expect.objectContaining({ selects: { state: 'completed' } }),
        ]),
      },
      { object: 'client', items: [{ id: customer.body.id }] },
    ]);
    const meetings = await h.app.request('/v1/events/query', {
      key: h.keys.admin,
      body: { filter: { type: { eq: 'meeting' } } },
    });
    expect(meetings.body.records).toHaveLength(1);
  }, 60000);
  it('backfills, matches people, retains full notes and reconciles task-only changes and provider deletion', async () => {
    const h = await fixture(),
      cid = await h.connect();
    const results = await h.drain();
    expect(results.every((r) => r.status === 'succeeded')).toBe(true);
    expect(h.requests.indexOf('/v1/changes/head')).toBeLessThan(h.requests.indexOf('/v1/sessions'));
    const tasks =
      await db.owner`select t.*,r.created_by from source_tasks t join records r on r.id=t.record_id where t.installation_id=${h.id} order by external_id`;
    expect(tasks).toHaveLength(2);
    expect(tasks.map((task) => task.external_id)).toEqual([h.task1, h.task2].sort());
    expect(
      await db.owner`
      select id from fields where workspace_id = ${h.workspace} and name = 'tamlootTaskId'
    `,
    ).toHaveLength(0);
    expect(tasks[0]!.created_by).toMatchObject({
      type: 'integration',
      id: h.id,
      name: "Tamloot (Dana's account)",
    });
    expect(
      await db.owner`select 1 from record_identifiers where workspace_id=${h.workspace} and kind='email' and value='participant@tamloot.test' and is_claim`,
    ).toHaveLength(1);
    const before =
      await db.owner`select id from source_revisions where item_id in(select id from source_items where account_id in(select account_id from source_bindings where installation_id=${h.id}))`;
    h.setTasks([
      {
        id: h.task1,
        content: 'Task changed without session revision',
        status: 'done',
        contact_emails: [],
      },
    ]);
    expect((await h.poll()).every((r) => r.status === 'succeeded')).toBe(true);
    expect(
      await db.owner`select id from source_revisions where item_id in(select id from source_items where account_id in(select account_id from source_bindings where installation_id=${h.id}))`,
    ).toHaveLength(before.length);
    const [kept] =
      await db.owner`select r.data,t.state from source_tasks t join records r on r.id=t.record_id where t.installation_id=${h.id} and t.external_id=${h.task1}`;
    expect(JSON.stringify(kept!.data)).toContain('Task changed without session revision');
    const [removed] =
      await db.owner`select state from source_tasks where installation_id=${h.id} and external_id=${h.task2}`;
    expect(removed!.state).toBe('removed');
    h.setStatus(410);
    expect((await h.poll()).every((r) => r.status === 'succeeded')).toBe(true);
    expect(
      await db.owner`select r.id from source_tasks t join records r on r.id=t.record_id where t.installation_id=${h.id} and r.deleted_at is null`,
    ).toHaveLength(0);
    expect(
      (await h.app.request(`${h.base}/connections`, { key: h.keys.member })).body.connections.find(
        (c: { id: string }) => c.id === cid,
      ).health,
    ).toBe('ok');
    expect(h.bodies.join(' ')).not.toContain('NEVER IMPORT');
    expect(h.bodies.join(' ')).toContain('a'.repeat(22000));
  }, 60000);
  it('detaches tasks before a new meeting revision uses a different status field', async () => {
    const h = await fixture();
    await h.connect();
    expect((await h.drain()).every((run) => run.status === 'succeeded')).toBe(true);
    const tasks = () => db.owner`
      select record_id, state from source_tasks where installation_id=${h.id} order by record_id`;
    const original = await tasks();
    expect(original).toHaveLength(2);
    const changed = await h.app.request('/v1/schema/changes', {
      key: h.keys.admin,
      body: {
        operations: [
          {
            op: 'create_field',
            object: 'task',
            field: {
              name: 'stage',
              label: 'Stage',
              type: 'select',
              settings: {
                options: [
                  { value: 'todo', label: 'To do' },
                  { value: 'done', label: 'Done' },
                ],
              },
            },
          },
        ],
      },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const detail = (await h.app.request(h.base, { key: h.keys.admin })).body;
    const stage = detail.bindingTargets
      .find((o: { name: string }) => o.name === 'task')
      .fields.find((f: { name: string }) => f.name === 'stage');
    const adopted = await h.app.request(`${h.base}/bindings`, {
      key: h.keys.admin,
      body: {
        releaseDigest: detail.releaseDigest,
        revision: detail.bindingsRevision,
        changes: [{ binding: 'task', field: 'status', action: 'existing', id: stage.id }],
      },
    });
    expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);
    expect(await tasks()).toEqual(original.map((task) => ({ ...task, state: 'detached' })));
    h.setVersion(2);
    expect((await h.drain()).every((run) => run.status === 'succeeded')).toBe(true);
    expect((await h.poll()).every((run) => run.status === 'succeeded')).toBe(true);
    expect(await tasks()).toEqual(original.map((task) => ({ ...task, state: 'detached' })));
    for (const task of original) {
      const read = await h.app.request(`/v1/records/${task.record_id}`, { key: h.keys.admin });
      expect(read.status).toBe(200);
      expect(read.body.fields.status).toBeDefined();
      expect(read.body.fields.stage).toBeUndefined();
    }
  }, 60000);

  it('preserves edited tasks across a new meeting revision and recovers an expired cursor', async () => {
    const h = await fixture();
    await h.connect();
    await h.drain();
    const [task] =
      await db.owner`select record_id from source_tasks where installation_id=${h.id} and external_id=${h.task1}`;
    expect(
      (
        await h.app.request(`/v1/records/${task!.record_id}`, {
          key: h.keys.member,
          method: 'PATCH',
          body: { values: { title: 'My action' } },
        })
      ).status,
    ).toBe(200);
    h.setVersion(2);
    h.setTasks([]);
    h.expire();
    expect((await h.poll()).every((r) => r.status === 'succeeded')).toBe(true);
    const read = await h.app.request(`/v1/records/${task!.record_id}`, { key: h.keys.admin });
    expect(read.body.fields.title).toBe('My action');
  }, 60000);
  it('backs off on 429 and marks revoked member credentials as needing reconnect', async () => {
    const h = await fixture(),
      cid = await h.connect();
    h.setStatus(429);
    expect(await h.drain()).toContainEqual({
      status: 'retry',
      code: 'provider_rate_limited',
      retryAfterSeconds: 90,
    });
    await db.owner`update extension_jobs set available_at=clock_timestamp() where connection_id=${cid} and status='queued'`;
    h.setStatus(401);
    expect(await h.drain()).toContainEqual({ status: 'failed', code: 'provider_unauthorized' });
    const [connection] = await db.owner`select health from extension_connections where id=${cid}`;
    expect(connection!.health).toBe('needs_reconnect');
  }, 60000);
});

describe('Tamloot connect checkpoint recovery', () => {
  it.each(['before', 'after'] as const)(
    'recovers a checkpoint failure %s commit without losing backfill',
    async (when) => {
      const h = await fixture(),
        cid = await h.connect();
      h.failNextCheckpoint(when === 'after');
      expect(await h.drain()).toContainEqual({ status: 'retry', code: 'api_unavailable' });
      expect(
        await db.owner`select scan_id from source_sync_state where connection_id=${cid}`,
      ).toHaveLength(0);
      expect(
        await db.owner`select key from extension_kv where connection_id=${cid} and key='tamloot-feed'`,
      ).toHaveLength(when === 'after' ? 1 : 0);
      await h.retryNow();
      const results = await h.drain();
      expect(results.every((result) => result.status === 'succeeded')).toBe(true);
      const [connection] = await db.owner`select state from extension_connections where id=${cid}`;
      expect(connection?.state).toBe('active');
      expect(
        await db.owner`select id from source_tasks where installation_id=${h.id}`,
      ).toHaveLength(2);
    },
    60000,
  );
});

describe('Tamloot backfill ownership before polling', () => {
  it('publishes the backfill before activating a connection so polling resumes a delayed first page', async () => {
    const h = await fixture();
    await h.drain();
    const cid = await h.connect();
    expect(await h.runNext()).toEqual({
      functionId: TAMLOOT.connect,
      result: { status: 'succeeded' },
    });
    const [active] =
      await db.owner`select scan_id,mode from source_sync_state where connection_id=${cid} and completed_at is null`;
    expect(active?.mode).toBe('created');
    await db.owner`update extension_jobs set available_at=clock_timestamp()+interval '10 minutes' where connection_id=${cid} and function_id=${TAMLOOT.scan} and status='queued'`;
    expect((await h.poll()).every((result) => result.status === 'succeeded')).toBe(true);
    expect(h.requests).toContain('/v1/sessions');
    const [completed] =
      await db.owner`select scan_id,completed_at from source_sync_state where connection_id=${cid}`;
    expect(completed?.scan_id).toBe(active?.scan_id);
    expect(completed?.completed_at).not.toBeNull();
    expect(await db.owner`select id from source_tasks where installation_id=${h.id}`).toHaveLength(
      2,
    );
  }, 60000);
});

describe('Tamloot supported contact creation policies', () => {
  it('keeps an unbound email unresolved and validates a change to contact creation', async () => {
    const h = await fixture('never', true);
    const vendor = await h.app.request('/v1/schema/changes', {
      key: h.keys.admin,
      body: {
        operations: [
          {
            op: 'create_object',
            object: {
              nameSingular: 'vendor',
              namePlural: 'vendors',
              labelSingular: 'Vendor',
              labelPlural: 'Vendors',
              labelField: 'name',
              fields: [
                { name: 'name', label: 'Name', type: 'text' },
                { name: 'emails', label: 'Emails', type: 'emails' },
              ],
            },
          },
        ],
      },
    });
    expect(vendor.status).toBe(200);
    expect(
      (
        await h.app.request('/v1/objects/vendor/records', {
          key: h.keys.admin,
          body: { values: { name: 'Vendor', emails: 'participant@tamloot.test' } },
        })
      ).status,
    ).toBe(201);
    await h.connect();
    expect((await h.drain()).every((result) => result.status === 'succeeded')).toBe(true);
    const [link] = await db.owner`
      select record_id,unmatched_reason from event_links
      where workspace_id=${h.workspace} and handle='participant@tamloot.test' and link='participant'`;
    expect(link).toMatchObject({ record_id: null, unmatched_reason: 'no_match' });
    const shape = async () => {
      const schema = await h.app.request('/v1/schema', { key: h.keys.admin });
      return schema.body.objects.find(
        (object: { nameSingular: string }) => object.nameSingular === 'contact',
      ).fields;
    };
    expect(await shape()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'emailAddresses', isUnique: false }),
        expect.objectContaining({ name: 'client', isNullable: false }),
      ]),
    );
    const input = {
      installationId: h.id,
      registrationId: TAMLOOT.registration,
      version: '1.0.0',
      settings: { shareMeetings: true, createPeople: 'everyone' },
    };
    const preview = await h.app.request('/v1/extensions/preview', {
      key: h.keys.admin,
      body: input,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.operations).not.toContainEqual(
      expect.objectContaining({ op: 'update_field', isNullable: true }),
    );
    expect(await shape()).toContainEqual(
      expect.objectContaining({ name: 'client', isNullable: false }),
    );
  }, 60000);

  it('offers everyone or never and rejects contacted_first without outbound evidence', async () => {
    const h = await fixture('never');
    const unsupported = await h.app.request('/v1/extensions/preview', {
      key: h.keys.admin,
      body: {
        installationId: h.id,
        registrationId: TAMLOOT.registration,
        version: '1.0.0',
        settings: { shareMeetings: true, createPeople: 'contacted_first' },
      },
    });
    expect(unsupported.status).toBe(422);
    await h.connect();
    expect((await h.drain()).every((result) => result.status === 'succeeded')).toBe(true);
    expect(
      await db.owner`select record_id from record_identifiers where workspace_id=${h.workspace} and kind='email' and is_claim`,
    ).toHaveLength(0);
    expect(await db.owner`select id from source_tasks where installation_id=${h.id}`).toHaveLength(
      2,
    );
  }, 60000);
});

describe('Tamloot people matching', () => {
  type Harness = Awaited<ReturnType<typeof fixture>>;
  const person = async (h: Harness, values: Record<string, unknown>) => {
    const created = await h.app.request('/v1/objects/person/records', {
      key: h.keys.admin,
      body: { values },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.id as string;
  };
  const people = async (h: Harness) =>
    (await h.app.request('/v1/objects/person/query', { key: h.keys.admin, body: {} })).body
      .records as { id: string; data?: unknown }[];
  const meetings = async (h: Harness) =>
    (
      await h.app.request('/v1/events/query', {
        key: h.keys.admin,
        body: { filter: { type: { eq: 'meeting' } } },
      })
    ).body.records as { id: string }[];
  const links = (h: Harness) => db.owner<{ handle: string; record_id: string | null }[]>`
    select l.handle, l.record_id from event_links l
    join source_revisions r on r.event_id = l.event_id and r.is_current
    where l.workspace_id = ${h.workspace} and l.link = 'participant' order by l.handle`;
  const allSucceeded = (results: { status: string }[]) =>
    expect(results.filter((r) => r.status !== 'succeeded')).toEqual([]);

  it('falls back to the phone, saved with or without a country code, for meetings and tasks', async () => {
    const h = await fixture();
    const id = await person(h, { name: 'Dana', phones: '+972 50-123-4567' });
    const local = await person(h, { name: 'Noa', phones: '050-7654321' });
    h.setParticipants([
      { name: 'Dana', emails: ['new@tamloot.test'], phones: ['050-1234567'] },
      { name: 'Noa', emails: [], phones: ['972507654321'] },
    ]);
    h.setTasks([
      {
        id: h.task1,
        content: 'Call Noa',
        status: 'open',
        contact_emails: [],
        contact_phones: ['+972507654321'],
      },
    ]);
    await h.connect();
    allSucceeded(await h.drain());
    expect(new Set((await links(h)).map((l) => l.record_id))).toEqual(new Set([id, local]));
    expect(await people(h)).toHaveLength(2);
    const context = await h.app.request(`/v1/records/${local}/context`, { key: h.keys.admin });
    expect(context.body.linkedRecords).toMatchObject([
      { object: 'task', items: [expect.objectContaining({ title: 'Call Noa' })] },
    ]);
  }, 60000);

  it('prefers the email, and does not guess between people who share a number', async () => {
    const h = await fixture('never');
    const byEmail = await person(h, { name: 'Dana', emails: 'dana@tamloot.test' });
    await person(h, { name: 'Parent', phones: '0501234567' });
    await person(h, { name: 'Child', phones: '+972501234567' });
    h.setParticipants([
      { name: 'Dana', emails: ['dana@tamloot.test'], phones: ['0501234567'] },
      { name: 'Unclear', emails: [], phones: ['972501234567'] },
    ]);
    await h.connect();
    allSucceeded(await h.drain());
    expect(await links(h)).toEqual([
      { handle: '972501234567', record_id: null },
      { handle: 'dana@tamloot.test', record_id: byEmail },
    ]);
    expect(await people(h)).toHaveLength(3);
  }, 60000);

  it('creates one person for a contact with two emails and a phone, and finds them again', async () => {
    const h = await fixture();
    h.setParticipants([
      { name: 'Dana', emails: ['dana@tamloot.test', 'dana@home.test'], phones: ['0501234567'] },
      { name: 'Noa', emails: [], phones: ['0507654321'] },
    ]);
    await h.connect();
    allSucceeded(await h.drain());
    expect(await people(h)).toHaveLength(2);
    h.setParticipants([
      { name: 'Dana', emails: ['dana@home.test'] },
      { name: 'Noa', emails: [], phones: ['+972507654321'] },
    ]);
    h.setVersion(2);
    allSucceeded(await h.poll());
    expect(await people(h)).toHaveLength(2);
    expect((await links(h)).every((l) => l.record_id)).toBe(true);
  }, 60000);

  it('adds someone once when a meeting lists them again by phone alone', async () => {
    const h = await fixture();
    h.setParticipants([
      { name: 'Dana', emails: [], phones: ['+972501234567'] },
      { name: 'Dana', emails: ['dana@tamloot.test'], phones: ['050-1234567'] },
    ]);
    await h.connect();
    allSucceeded(await h.drain());
    const [dana, ...others] = await people(h);
    expect(others).toEqual([]);
    expect((await links(h)).map((l) => l.record_id)).toEqual([dana?.id, dana?.id]);
    expect(await awaited(h)).toHaveLength(0);
  }, 60000);

  it('imports only meetings with someone already in the workspace when asked to', async () => {
    const h = await fixture('known_only');
    await h.connect();
    allSucceeded(await h.drain());
    expect(await meetings(h)).toHaveLength(0);
    expect(await people(h)).toHaveLength(0);
    expect(await db.owner`select 1 from source_tasks where installation_id = ${h.id}`).toHaveLength(
      0,
    );
    await person(h, { name: 'Participant', emails: 'participant@tamloot.test' });
    h.setVersion(2);
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(1);
  }, 60000);

  it('adds nobody from a meeting with someone known, so other meetings stay out', async () => {
    const h = await fixture('known_only');
    h.setParticipants([
      { name: 'Dana', emails: ['dana@tamloot.test'], phones: [] },
      { name: 'Noa', emails: ['noa@tamloot.test'], phones: [] },
    ]);
    const id = await person(h, { name: 'Dana', emails: 'dana@tamloot.test' });
    await h.connect();
    allSucceeded(await h.drain());
    expect(await meetings(h)).toHaveLength(1);
    expect((await people(h)).map((row) => row.id)).toEqual([id]);
    expect(await awaited(h)).toEqual([{ handle: 'noa@tamloot.test' }]);
  }, 60000);

  it('imports what was skipped after an admin asks for all meetings', async () => {
    const h = await fixture('known_only');
    await h.connect();
    allSucceeded(await h.drain());
    expect(await meetings(h)).toHaveLength(0);
    h.quietFeed();
    const before = (await h.app.request(h.base, { key: h.keys.admin })).body;
    const save = (settings: Record<string, unknown>, expectedRevision = before.settingsRevision) =>
      h.app.request(`${h.base}/settings`, {
        key: h.keys.admin,
        method: 'PATCH',
        body: { settings, expectedRevision },
      });
    const all = { shareMeetings: true, createPeople: 'never', onSourceDelete: 'keep' };
    // Two admins saving at once: one wins, the other is told to look again.
    const results = await Promise.all([save(all), save(all)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const saved = (await h.app.request(h.base, { key: h.keys.admin })).body;
    expect(saved.settings).toEqual(all);
    allSucceeded(await h.drain());
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(1);
    expect(await people(h)).toHaveLength(0);
  }, 60000);

  it('imports no history with 0 days, even when an old meeting is edited', async () => {
    const h = await fixture('everyone', false, { backfillDays: 0 });
    await h.connect();
    allSucceeded(await h.drain());
    expect(h.requests).not.toContain('/v1/sessions');
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(0);
    h.setSessionDate(new Date(Date.now() + 60000).toISOString());
    h.setVersion(2);
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(1);
  }, 60000);

  const awaited = (h: Harness) =>
    db.owner`select handle from source_awaited_people where workspace_id = ${h.workspace}`;

  it('imports a skipped meeting once someone in it is added, by phone, and forgets the details', async () => {
    const h = await fixture('known_only');
    h.setParticipants([{ name: 'Dana', emails: ['dana@tamloot.test'], phones: ['050-1234567'] }]);
    await h.connect();
    allSucceeded(await h.drain());
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(0);
    expect(await awaited(h)).toHaveLength(1);
    const found = await h.app.request('/v1/search?q=dana', { key: h.keys.admin });
    expect(JSON.stringify(found.body)).not.toContain('dana@tamloot.test');
    h.quietFeed();
    const id = await person(h, { name: 'Dana', phones: '+972501234567' });
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(1);
    expect(await links(h)).toEqual([{ handle: 'dana@tamloot.test', record_id: id }]);
    expect(await awaited(h)).toHaveLength(0);
    expect(await people(h)).toHaveLength(1);
  }, 60000);

  it('links an imported meeting and its task to a person added later', async () => {
    const h = await fixture('never');
    await h.connect();
    allSucceeded(await h.drain());
    expect(await links(h)).toEqual([{ handle: 'participant@tamloot.test', record_id: null }]);
    h.quietFeed();
    const id = await person(h, { name: 'Participant', emails: 'participant@tamloot.test' });
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(1);
    expect(await links(h)).toEqual([{ handle: 'participant@tamloot.test', record_id: id }]);
    expect(await awaited(h)).toHaveLength(0);
    const context = await h.app.request(`/v1/records/${id}/context`, { key: h.keys.admin });
    expect(context.body.linkedRecords).toMatchObject([
      { object: 'task', items: [expect.objectContaining({ title: 'First action' })] },
    ]);
  }, 60000);

  it('forgets who a meeting waited for when it is deleted in Tamloot or in Retainer', async () => {
    const h = await fixture('never');
    await h.connect();
    allSucceeded(await h.drain());
    expect(await awaited(h)).toHaveLength(1);
    h.setStatus(410);
    allSucceeded(await h.poll());
    expect(await awaited(h)).toHaveLength(0);
    const other = await fixture('never');
    await other.connect();
    allSucceeded(await other.drain());
    expect(await awaited(other)).toHaveLength(1);
    const [meeting] = await meetings(other);
    const deleted = await other.app.request(`/v1/events/${meeting?.id}`, {
      key: other.keys.admin,
      method: 'DELETE',
    });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(await awaited(other)).toHaveLength(0);
    other.quietFeed();
    await person(other, { name: 'Participant', emails: 'participant@tamloot.test' });
    allSucceeded(await other.poll());
    expect(await meetings(other)).toHaveLength(0);
  }, 60000);

  it('forgets who meetings waited for on disconnect and on uninstall', async () => {
    const h = await fixture('never');
    const connection = await h.connect();
    await h.connect('second');
    allSucceeded(await h.drain());
    expect(await awaited(h)).toHaveLength(2);
    const disconnected = await h.app.request(`${h.base}/connections/${connection}`, {
      key: h.keys.member,
      method: 'DELETE',
    });
    expect(disconnected.status, JSON.stringify(disconnected.body)).toBe(200);
    expect(await awaited(h)).toHaveLength(1);
    const removed = await h.app.request(`${h.base}/uninstall`, {
      key: h.keys.admin,
      method: 'POST',
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(await awaited(h)).toHaveLength(0);
  }, 60000);

  it('imports a meeting when its person is added while it is being skipped', async () => {
    const h = await fixture('known_only');
    await h.connect();
    allSucceeded(await h.drain());
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Holds the import after it matched nobody and before it remembers who it waits for.
    const hold = db.owner.begin(async (tx) => {
      await tx`lock table source_awaited_people in exclusive mode`;
      locked();
      await held;
    });
    await ready;
    const importing = h.poll();
    await expect
      .poll(
        async () =>
          (
            await db.owner`select 1 from pg_locks where not granted
              and relation = 'source_awaited_people'::regclass`
          ).length,
        { timeout: 20000 },
      )
      .toBe(1);
    const id = await person(h, { name: 'Participant', emails: 'participant@tamloot.test' });
    release();
    await hold;
    allSucceeded(await importing);
    expect(await meetings(h)).toHaveLength(0);
    h.quietFeed();
    allSucceeded(await h.poll());
    expect(await meetings(h)).toHaveLength(1);
    expect(await links(h)).toEqual([{ handle: 'participant@tamloot.test', record_id: id }]);
    expect(await awaited(h)).toHaveLength(0);
  }, 60000);

  it('reaches every waiting meeting when the first ones keep failing', async () => {
    const h = await fixture('never');
    await h.connect();
    allSucceeded(await h.drain());
    h.quietFeed();
    await db.owner`
      with item as (
        insert into source_items (workspace_id, account_id, external_id)
        select workspace_id, account_id, gen_random_uuid()::text
        from source_bindings, generate_series(1, 40) where installation_id = ${h.id}
        returning id)
      insert into source_awaited_people
        (workspace_id, installation_id, account_id, item_id, handle, emails, phones)
      select w.workspace_id, w.installation_id, w.account_id, item.id, w.handle, w.emails, w.phones
      from item, source_awaited_people w where w.workspace_id = ${h.workspace}`;
    await person(h, { name: 'Participant', emails: 'participant@tamloot.test' });
    const tried = new Set<string>();
    // Their imports never succeed, so all of them keep waiting.
    for (let poll = 0; poll < 12 && tried.size < 41; poll++) {
      await h.duePolls();
      while (
        (
          await db.owner`select 1 from extension_jobs where installation_id = ${h.id}
            and status = 'queued' and source_item_id is null`
        ).length
      )
        allSucceeded([(await h.runNext()).result]);
      for (const job of await db.owner`update extension_jobs set status = 'failed'
        where installation_id = ${h.id} and status = 'queued' and source_item_id is not null
        returning source_item_id`)
        tried.add(job.source_item_id);
    }
    expect(tried.size).toBe(41);
  }, 60000);

  it('links one person in two members’ meetings when both polls run at once', async () => {
    const h = await fixture('never');
    await h.connect();
    await h.connect('second');
    allSucceeded(await h.drain());
    expect(await awaited(h)).toHaveLength(2);
    h.quietFeed();
    const id = await person(h, { name: 'Participant', emails: 'participant@tamloot.test' });
    allSucceeded(await h.pollTogether());
    expect(await meetings(h)).toHaveLength(2);
    expect(await links(h)).toEqual([
      { handle: 'participant@tamloot.test', record_id: id },
      { handle: 'participant@tamloot.test', record_id: id },
    ]);
    expect(await awaited(h)).toHaveLength(0);
    expect(await people(h)).toHaveLength(1);
  }, 60000);

  it('creates a phone-only person once when two members’ meetings are imported at once', async () => {
    const h = await fixture('everyone');
    h.setParticipants([{ name: 'Noa', emails: [], phones: ['050-7654321'] }]);
    await h.connect();
    await h.connect('second');
    allSucceeded(await h.pollTogether());
    expect(await meetings(h)).toHaveLength(2);
    expect(await people(h)).toHaveLength(1);
  }, 60000);
});
