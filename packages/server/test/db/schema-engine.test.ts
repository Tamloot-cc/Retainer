import { readFile } from 'node:fs/promises';
import type { Actor, WorkspaceBindingsInput } from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import type { ApiKeyScope } from '../../src/db/schema.js';
import { inWorkspace, lockSchemaExclusive } from '../../src/db/tx.js';
import { getWorkspace } from '../../src/db/workspaces.js';
import { AppError } from '../../src/errors.js';
import { factsOf, logEventFor, remember } from '../../src/memory/service.js';
import { createRecord, readRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { loadSchemaState } from '../../src/schema/load.js';
import { SchemaValidationError } from '../../src/schema/types.js';
import {
  decideSchemaChange,
  runSchemaChange,
  SYSTEM_ACTOR,
} from '../../src/schema-engine/engine.js';
import type { SchemaOperation } from '../../src/schema-engine/operations.js';
import { applyTemplate } from '../../src/templates/apply.js';
import { STARTER_WORKSPACE_BINDINGS } from '../../src/templates/base.js';
import {
  STARTER_ENTITY_OPERATIONS,
  STARTER_EVENT_OPERATIONS,
  STARTER_OBJECT_IDS,
} from '../../src/templates/index.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
let app: Sql;

const agent: Actor = { type: 'agent', id: 'front-desk' };
const admin: Actor = { type: 'user', id: 'dana' };
const ALL: ApiKeyScope[] = ['read', 'write', 'schema:write', 'admin'];

beforeAll(() => {
  app = db.connect({ role: RUNTIME_ROLE, max: 20 });
});

function change(
  workspaceId: string,
  operations: SchemaOperation[],
  actor: Actor = agent,
  scopes: ApiKeyScope[] = ['schema:write'],
  workspaceBindings?: WorkspaceBindingsInput,
) {
  return inWorkspace(app, workspaceId, (tx) =>
    runSchemaChange(tx, { workspaceId, actor, scopes, operations, workspaceBindings }),
  );
}

function decide(
  workspaceId: string,
  changeId: string,
  decision: 'approve' | 'reject',
  actor = admin,
) {
  return inWorkspace(app, workspaceId, (tx) =>
    decideSchemaChange(tx, { workspaceId, changeId, actor, scopes: ALL, decision }),
  );
}

function fieldNames(workspaceId: string, object: string) {
  return inWorkspace(app, workspaceId, async (tx) => {
    const state = await loadSchemaState(tx, workspaceId);
    return state.objects
      .find((o) => o.nameSingular === object)
      ?.fields.filter((f) => f.status === 'active')
      .map((f) => f.name);
  });
}

let counter = 0;
const newWorkspace = (template?: string) =>
  createWorkspace(db.owner, { name: `Workspace ${++counter}`, ...(template ? { template } : {}) });

describe('workspace creation', () => {
  it('seeds the protected calendar and hidden types through the engine', async () => {
    const workspace = await newWorkspace();
    expect(workspace).toMatchObject({ schemaVersion: 1, templates: [], initializedAt: null });
    expect(await fieldNames(workspace.id, 'person')).toBeUndefined();
    const schema = await inWorkspace(app, workspace.id, (tx) => getSchema(tx, workspace.id));
    expect(schema.visibleObjectIds).toEqual([schema.objectsByName.get('calendarEntry')?.id]);
    expect(schema.objectsByName.get('calendarEntry')?.state.isProtected).toBe(true);
    expect(schema.objectsByName.has('internalNote')).toBe(false);
    const changes = await db.owner`select status, requested_by from schema_changes
      where workspace_id = ${workspace.id}`;
    expect(changes).toEqual([
      { status: 'applied', requested_by: { type: 'system', id: 'retainer' } },
    ]);
  });

  it('invalidates the compiled schema once when the protection migration releases old flags', async () => {
    const affected = await newWorkspace('starter');
    const other = await newWorkspace('starter');
    await db.owner`update object_types set is_protected=true where workspace_id=${affected.id} and name_singular='task'`;
    await db.owner`update fields set is_protected=true where workspace_id=${affected.id} and name='status'`;
    const cached = await inWorkspace(app, affected.id, (tx) => getSchema(tx, affected.id));
    expect(cached.objectsByName.get('task')?.state.isProtected).toBe(true);
    expect(cached.objectsByName.get('task')?.fieldsByName.get('status')?.isProtected).toBe(true);
    const sql = await readFile(
      new URL('../../drizzle/0135_release_former_base_schema.sql', import.meta.url),
      'utf8',
    );
    await db.owner.unsafe(sql);
    const refreshed = await inWorkspace(app, affected.id, (tx) => getSchema(tx, affected.id));
    expect(refreshed.version).toBe(cached.version + 1);
    expect(refreshed.objectsByName.get('task')?.state.isProtected).toBe(false);
    expect(refreshed.objectsByName.get('task')?.fieldsByName.get('status')?.isProtected).toBe(
      false,
    );
    expect((await getWorkspace(db.owner, other.id)).schemaVersion).toBe(other.schemaVersion);
  });

  it('removes old internal notes, leaving the facts that cited them citing nothing', async () => {
    const affected = await newWorkspace('starter');
    const other = await newWorkspace('starter');
    // An internal-note type as releases before 0222 seeded it.
    await inWorkspace(db.owner, affected.id, (tx) =>
      runSchemaChange(tx, {
        workspaceId: affected.id,
        actor: SYSTEM_ACTOR,
        scopes: [],
        owner: 'system',
        trusted: true,
        operations: [
          {
            op: 'create_object',
            object: {
              universalId: '6d2e9a41-c7f3-4b80-9e15-0a3c8d7f2b56',
              class: 'event',
              nameSingular: 'internalNote',
              namePlural: 'internalNotes',
              labelSingular: 'Internal note',
              labelPlural: 'Internal notes',
              fields: [],
            },
          },
        ],
      }),
    );
    const caller = {
      workspaceId: affected.id,
      actor: agent,
      scopes: ['read', 'write'] as ApiKeyScope[],
    };
    const dana = await createRecord(app, caller, 'person', { emails: 'dana@notes.test' });
    const event = (type: string, channel: string) =>
      logEventFor(app, caller, {
        type,
        channel,
        occurredAt: '2026-10-01T10:00:00Z',
        summary: 'Prefers email.',
        fields: {},
        participants: [],
        about: [dana.id],
      });
    const note = await event('internalNote', 'retainer');
    const call = await event('conversation', 'zoom');
    const fromNote = await remember(app, caller, dana.id, {
      text: 'Prefers email.',
      source: note.id,
    });
    const fromCall = await remember(app, caller, dana.id, {
      text: 'Renews in March.',
      source: call.id,
      quote: 'we renew in March',
    });
    expect(fromNote.fact.sources).toEqual([{ event: note.id, quote: null }]);
    expect(
      await db.owner`select position from record_changes where record_id = ${note.id}`,
    ).not.toEqual([]);
    const before = await getWorkspace(db.owner, affected.id);
    const otherBefore = await getWorkspace(db.owner, other.id);

    const sql = await readFile(
      new URL('../../drizzle/0222_remove_internal_notes.sql', import.meta.url),
      'utf8',
    );
    await db.owner.unsafe(sql);

    expect(
      await db.owner`select id from object_types
        where universal_id = '6d2e9a41-c7f3-4b80-9e15-0a3c8d7f2b56'`,
    ).toEqual([]);
    expect(await db.owner`select id from records where id = ${note.id}`).toEqual([]);
    expect(
      await db.owner`select position from record_changes where record_id = ${note.id}`,
    ).toEqual([]);
    expect(await db.owner`select id from fact_sources where fact_id = ${fromNote.fact.id}`).toEqual(
      [],
    );
    // The note's fact now rests on its actor and stays current; the other keeps its citation.
    const listed = await factsOf(app, caller, dana.id, 100);
    expect(listed.facts).toEqual(
      expect.arrayContaining([
        { ...fromNote.fact, sources: [] },
        { ...fromCall.fact, sources: [{ event: call.id, quote: 'we renew in March' }] },
      ]),
    );
    expect(listed.facts).toHaveLength(2);
    expect((await getWorkspace(db.owner, affected.id)).schemaVersion).toBe(
      before.schemaVersion + 1,
    );
    expect((await getWorkspace(db.owner, other.id)).schemaVersion).toBe(otherBefore.schemaVersion);
    const schema = await inWorkspace(app, affected.id, (tx) => getSchema(tx, affected.id));
    expect(schema.objectsByName.has('internalNote')).toBe(false);
  });

  it('applies a template and records it', async () => {
    const workspace = await newWorkspace('clinic');
    expect(workspace.templates).toEqual([
      { name: 'clinic', version: 5, appliedAt: expect.any(String) },
    ]);
    expect(workspace.initializedAt).not.toBeNull();
    expect(await fieldNames(workspace.id, 'appointment')).toEqual([
      'title',
      'startsAt',
      'type',
      'status',
      'patient',
    ]);
  });

  it('leaves nothing behind when the template does not exist', async () => {
    await expect(
      createWorkspace(db.owner, { name: 'Broken', template: 'nope' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(getWorkspace(db.owner, 'broken')).rejects.toBeInstanceOf(AppError);
  });
});

describe('schema changes', () => {
  let workspaceId: string;
  beforeAll(async () => {
    workspaceId = (await newWorkspace('starter')).id;
  });

  it('applies additive changes requested by an agent', async () => {
    const result = await change(workspaceId, [
      {
        op: 'create_field',
        object: 'person',
        field: { name: 'nickname', label: 'Nickname', type: 'text' },
      },
    ]);
    expect(result).toMatchObject({ status: 'applied', schemaVersion: 3 });
    expect(result.change?.requestedBy).toEqual(agent);
    expect(await fieldNames(workspaceId, 'person')).toContain('nickname');

    const [field] = await db.owner`select owner from fields where name = 'nickname'
      and workspace_id = ${workspaceId}`;
    expect(field?.owner).toBe('agent');
  });

  it('returns unchanged for a change that changes nothing', async () => {
    const result = await change(workspaceId, [
      { op: 'update_field', object: 'person', field: 'nickname', label: 'Nickname' },
    ]);
    expect(result).toMatchObject({ status: 'unchanged', change: null });
  });

  it('rejects invalid changes with every issue', async () => {
    await expect(
      change(workspaceId, [
        { op: 'create_field', object: 'person', field: { name: 'id', label: 'Id', type: 'text' } },
        { op: 'delete_object', object: 'nothing' },
      ]),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof SchemaValidationError && error.issues.length === 2,
    );
  });

  it('proposes destructive changes from an agent, even with an admin key', async () => {
    const result = await change(
      workspaceId,
      [{ op: 'rename_field', object: 'person', field: 'nickname', name: 'alias' }],
      agent,
      ALL,
    );
    expect(result.status).toBe('proposed');
    expect(result.change?.isDestructive).toBe(true);
    expect(await fieldNames(workspaceId, 'person')).toContain('nickname');

    const approved = await decide(workspaceId, result.change?.id as string, 'approve');
    expect(approved.status).toBe('applied');
    expect(approved.change?.decidedBy).toEqual(admin);
    expect(await fieldNames(workspaceId, 'person')).toContain('alias');
  });

  it('applies destructive changes from a user with admin scope directly', async () => {
    const result = await change(
      workspaceId,
      [{ op: 'rename_field', object: 'person', field: 'alias', name: 'nickname' }],
      admin,
      ALL,
    );
    expect(result.status).toBe('applied');
  });

  it('proposes destructive changes from a user without admin scope', async () => {
    const result = await change(
      workspaceId,
      [{ op: 'delete_field', object: 'person', field: 'nickname' }],
      admin,
      ['schema:write'],
    );
    expect(result.status).toBe('proposed');
    const rejected = await decide(workspaceId, result.change?.id as string, 'reject');
    expect(rejected.status).toBe('rejected');
    expect(await fieldNames(workspaceId, 'person')).toContain('nickname');
  });

  it('marks an approval failed when the change no longer validates', async () => {
    const proposed = await change(workspaceId, [
      { op: 'rename_field', object: 'person', field: 'jobTitle', name: 'role' },
    ]);
    await change(
      workspaceId,
      [{ op: 'delete_field', object: 'person', field: 'jobTitle' }],
      admin,
      ALL,
    );
    const result = await decide(workspaceId, proposed.change?.id as string, 'approve');
    expect(result.status).toBe('failed');
    expect(result.change?.error).toContain('unknown field');
  });

  it('lets only a user with admin scope decide', async () => {
    const proposed = await change(workspaceId, [
      { op: 'delete_field', object: 'person', field: 'nickname' },
    ]);
    await expect(
      decide(workspaceId, proposed.change?.id as string, 'approve', agent),
    ).rejects.toMatchObject({
      status: 403,
    });
    await decide(workspaceId, proposed.change?.id as string, 'reject');
    await expect(
      decide(workspaceId, proposed.change?.id as string, 'approve'),
    ).rejects.toMatchObject({
      code: 'already_decided',
    });
  });

  it('serializes concurrent changes in one workspace', async () => {
    const before = (await getWorkspace(db.owner, workspaceId)).schemaVersion;
    const names = Array.from({ length: 10 }, (_, i) => `concurrent${i}`);
    const results = await Promise.all(
      names.map((name) =>
        change(workspaceId, [
          { op: 'create_field', object: 'company', field: { name, label: name, type: 'text' } },
        ]),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(names.map(() => 'applied'));
    expect(results.map((r) => r.schemaVersion).sort((a, b) => a - b)).toEqual(
      names.map((_, i) => before + i + 1),
    );
    expect(await fieldNames(workspaceId, 'company')).toEqual(expect.arrayContaining(names));
  });

  it('caches the compiled schema per schema version', async () => {
    const first = await inWorkspace(app, workspaceId, (tx) => getSchema(tx, workspaceId));
    const again = await inWorkspace(app, workspaceId, (tx) => getSchema(tx, workspaceId));
    expect(again).toBe(first);
    await change(workspaceId, [
      {
        op: 'create_field',
        object: 'task',
        field: { name: 'priority', label: 'P', type: 'number' },
      },
    ]);
    const after = await inWorkspace(app, workspaceId, (tx) => getSchema(tx, workspaceId));
    expect(after.version).toBe(first.version + 1);
    expect(after.objectsByName.get('task')?.fieldsByName.has('priority')).toBe(true);
  });
});

describe('templates', () => {
  const apply = (workspaceId: string, name: string, actor: Actor = agent) =>
    inWorkspace(app, workspaceId, (tx) =>
      applyTemplate(tx, { workspaceId, actor, scopes: ['schema:write'], name }),
    );

  it('records a template only after approval and copies the starter definitions', async () => {
    const { id } = await newWorkspace();
    const first = await apply(id, 'sales');
    expect(first).toMatchObject({ status: 'proposed', change: { template: 'sales' } });
    expect((await getWorkspace(db.owner, id)).templates).toEqual([]);
    expect(await fieldNames(id, 'person')).toBeUndefined();

    if (!first.change) throw new Error('missing template proposal');
    const result = await decide(id, first.change.id, 'approve');
    expect(result.status).toBe('applied');
    const schema = await inWorkspace(app, id, (tx) => getSchema(tx, id));
    expect([...schema.objectsByName.keys()]).toEqual(
      expect.arrayContaining(['deal', 'person', 'company', 'task', 'conversation']),
    );
    expect(schema.objectsByName.get('person')?.fieldsByName.get('emails')).toMatchObject({
      isUnique: true,
      owner: 'workspace',
    });
    expect((await getWorkspace(db.owner, id)).templates.map((t) => t.name)).toEqual(['sales']);
    await expect(apply(id, 'sales')).rejects.toMatchObject({ code: 'workspace_not_empty' });
  });

  it('copies Starter after an earlier object with the same name was deleted', async () => {
    const { id } = await newWorkspace();
    await db.owner`update workspaces set initialized_at=now() where id=${id}`;
    await change(
      id,
      [
        {
          op: 'create_object',
          object: {
            nameSingular: 'company',
            namePlural: 'companies',
            labelSingular: 'Old company',
            labelPlural: 'Old companies',
            labelField: 'name',
            fields: [{ name: 'name', label: 'Name', type: 'text' }],
          },
        },
      ],
      admin,
      ALL,
    );
    expect(
      (await change(id, [{ op: 'delete_object', object: 'company' }], admin, ALL)).status,
    ).toBe('applied');
    const proposal = await apply(id, 'starter');
    if (!proposal.change) throw new Error('missing template proposal');
    expect((await decide(id, proposal.change.id, 'approve')).status).toBe('applied');
    const schema = await inWorkspace(app, id, (tx) => getSchema(tx, id));
    expect(schema.objectsByName.get('company')?.state.labelSingular).toBe('Company');
    expect(
      await db.owner`select status from object_types where workspace_id=${id} and name_singular='company' order by status`,
    ).toEqual([{ status: 'active' }, { status: 'deprecated' }]);
  });

  it('names the template object when pre-template history retains its identity', async () => {
    const { id } = await newWorkspace();
    await db.owner`update workspaces set initialized_at=now() where id=${id}`;
    const proposal = await apply(id, 'starter');
    if (!proposal.change) throw new Error('missing template proposal');
    await change(
      id,
      [
        {
          op: 'create_object',
          object: {
            universalId: STARTER_OBJECT_IDS.company,
            nameSingular: 'company',
            namePlural: 'companies',
            labelSingular: 'Old company',
            labelPlural: 'Old companies',
            labelField: 'name',
            fields: [{ name: 'name', label: 'Name', type: 'text' }],
          },
        },
      ],
      admin,
      ALL,
    );
    await change(id, [{ op: 'delete_object', object: 'company' }], admin, ALL);
    const error = {
      status: 409,
      code: 'template_retained_identity',
      message: expect.stringContaining('Company'),
    };
    await expect(apply(id, 'starter')).rejects.toMatchObject(error);
    await expect(decide(id, proposal.change.id, 'approve')).rejects.toMatchObject(error);
  });

  it('rechecks emptiness at approval while a schema create holds the exclusive lock', async () => {
    const { id } = await newWorkspace();
    const proposal = await apply(id, 'sales');
    if (!proposal.change) throw new Error('missing template proposal');
    let signalLocked = () => {};
    let releaseLock = () => {};
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const create = inWorkspace(app, id, async (tx) => {
      await lockSchemaExclusive(tx, id);
      signalLocked();
      await release;
      return runSchemaChange(tx, {
        workspaceId: id,
        actor: admin,
        scopes: ALL,
        workspaceBindings: STARTER_WORKSPACE_BINDINGS,
        operations: [...STARTER_ENTITY_OPERATIONS, ...STARTER_EVENT_OPERATIONS],
      });
    });
    await locked;
    const approval = decide(id, proposal.change.id, 'approve');
    releaseLock();
    const [created, approved] = await Promise.allSettled([create, approval]);
    if (created.status === 'rejected') throw created.reason;
    expect(created.value.status).toBe('applied');
    expect(approved).toMatchObject({
      status: 'rejected',
      reason: { status: 409, code: 'workspace_not_empty' },
    });
    expect((await getWorkspace(db.owner, id)).templates).toEqual([]);
    expect(await fieldNames(id, 'deal')).toBeUndefined();
  });
});

describe('event types', () => {
  it('copies the starter event type, and no other', async () => {
    const { id } = await newWorkspace('starter');
    const schema = await inWorkspace(app, id, (tx) => getSchema(tx, id));
    const events = [...schema.objectsByName.values()].filter((o) => o.isEvent);
    expect(events.map((o) => o.name).sort()).toEqual(['conversation']);
    expect(schema.eventTypeIds).toHaveLength(1);
    expect(schema.objectsByName.get('conversation')?.fieldsByName.get('medium')).toMatchObject({
      type: 'select',
      isNullable: true,
      isFilterable: true,
      isProtected: false,
    });
    // Visible: only the hidden profile types are left out of the schema.
    expect(schema.visibleObjectIds).toContain(schema.objectsByName.get('conversation')?.id);
  });

  it('creates an event type with class "event" and its core fields', async () => {
    const { id } = await newWorkspace('starter');
    const result = await change(id, [
      {
        op: 'create_object',
        object: {
          nameSingular: 'payment',
          namePlural: 'payments',
          labelSingular: 'Payment',
          labelPlural: 'Payments',
          class: 'event',
          fields: [{ name: 'amount', label: 'Amount', type: 'money' }],
        },
      },
    ]);
    expect(result.status).toBe('applied');
    expect(await fieldNames(id, 'payment')).toEqual(['title', 'summary', 'amount']);
  });

  it('deletes an event type through the event deletion lifecycle, atomically', async () => {
    const { id } = await newWorkspace('starter');
    const caller = { workspaceId: id, actor: agent, scopes: ['read', 'write'] as ApiKeyScope[] };
    const call = await logEventFor(app, caller, {
      type: 'conversation',
      channel: 'zoom',
      externalId: 'z-1',
      occurredAt: '2026-10-01T10:00:00Z',
      title: 'Renewal call',
      fields: {},
      participants: [],
      about: [],
    });
    const person = await createRecord(
      app,
      caller,
      'person',
      { emails: 'dana@acme.com', jobTitle: 'CTO' },
      { source: call.id },
    );
    expect(person.record.fields.jobTitle).toBe('CTO');

    const result = await change(
      id,
      [
        {
          op: 'create_object',
          object: {
            nameSingular: 'meeting',
            namePlural: 'meetings',
            labelSingular: 'Meeting',
            labelPlural: 'Meetings',
            class: 'event',
            fields: [{ name: 'notes', label: 'Notes', type: 'text' }],
          },
        },
        { op: 'delete_object', object: 'conversation' },
      ],
      admin,
      ALL,
      { ...STARTER_WORKSPACE_BINDINGS, conversation: { object: 'meeting', notes: 'notes' } },
    );
    expect(result.status).toBe('applied');

    // The call is deleted with its type, and what it was cited for no longer counts.
    const [row] = await db.owner<{ deleted_at: Date | null }[]>`
      select deleted_at from records where id = ${call.id}`;
    expect(row?.deleted_at).not.toBeNull();
    const after = await readRecord(app, caller, person.id);
    expect(after.fields.jobTitle ?? null).toBeNull();
    const statuses = await db.owner<{ status: string }[]>`
      select status from field_assertions
      where record_id = ${person.id} and source_record_id = ${call.id}`;
    // Both values (emails and jobTitle) cited the call.
    expect(statuses.map((s) => s.status)).toEqual(['retracted', 'retracted']);
  });
});
