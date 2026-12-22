import { describe, expect, it } from 'vitest';
import type { SchemaState } from '../schema/types.js';
import { STARTER_EVENT_TYPE_IDS, STARTER_FIELD_IDS } from '../templates/base.js';
import {
  INTERNAL_OPERATIONS,
  STARTER_ENTITY_OPERATIONS,
  STARTER_EVENT_OPERATIONS,
  STARTER_OBJECT_IDS,
  TEMPLATES,
  templateOperations,
} from '../templates/index.js';
import { applyOperations, coreFieldUniversalId, deriveUuid } from './apply.js';
import { classifyOp, diffSchemas, isDestructive } from './diff.js';
import type { FieldDefinitionInput, SchemaOperation } from './operations.js';
import { schemaChangeKeys } from './persist.js';
import { presentDiff } from './present.js';
import { validateSchema } from './validate.js';

const EMPTY: SchemaState = { objects: [] };

/** Applies operations and returns the desired state, failing on any issue. */
function applyValid(
  state: SchemaState,
  operations: SchemaOperation[],
  owner: 'agent' | 'system' = 'agent',
) {
  const { state: desired, issues } = applyOperations(state, operations, {
    owner,
    trusted: owner === 'system',
  });
  expect([...issues, ...validateSchema(desired)]).toEqual([]);
  return desired;
}

/** Reference issues from apply, or else validation issues. */
function issuesOf(state: SchemaState, operations: SchemaOperation[]) {
  const { state: desired, issues } = applyOperations(state, operations, { owner: 'agent' });
  return issues.length > 0 ? issues : validateSchema(desired);
}

const base = applyValid(EMPTY, STARTER_ENTITY_OPERATIONS, 'system');

const field = (state: SchemaState, object: string, name: string) =>
  state.objects
    .find((o) => o.nameSingular === object)
    ?.fields.find((f) => f.name === name && f.status === 'active');

describe('base objects', () => {
  it('creates person, company and task with fixed universal IDs', () => {
    expect(base.objects.map((o) => [o.nameSingular, o.universalId])).toEqual([
      ['company', STARTER_OBJECT_IDS.company],
      ['person', STARTER_OBJECT_IDS.person],
      ['task', STARTER_OBJECT_IDS.task],
    ]);
  });

  it('derives the same inverse fields every time', () => {
    const again = applyValid(EMPTY, STARTER_ENTITY_OPERATIONS, 'system');
    expect(field(again, 'company', 'people')?.universalId).toBe(
      field(base, 'company', 'people')?.universalId,
    );
    const company = field(base, 'person', 'company');
    expect(field(base, 'company', 'people')).toMatchObject({
      type: 'relation',
      settings: {
        relationCardinality: 'one_to_many',
        targetObjectId: STARTER_OBJECT_IDS.person,
        inverseFieldId: company?.universalId,
      },
    });
    expect(company?.settings.inverseFieldId).toBe(deriveUuid(`${company?.universalId}:inverse`));
  });

  it('makes person.emails unique, which is destructive outside the trusted seed path', () => {
    expect(field(base, 'person', 'emails')?.isUnique).toBe(true);
    const ops = diffSchemas(EMPTY, base);
    const emails = ops.find((op) => op.kind === 'create_field' && op.field.name === 'emails');
    expect(emails && classifyOp(emails)).toBe('destructive');
  });
});

describe('templates', () => {
  it('formats the Starter conversation summary and notes as Markdown', () => {
    const starter = applyValid(base, STARTER_EVENT_OPERATIONS, 'system');
    expect(field(starter, 'conversation', 'summary')?.settings.format).toBe('markdown');
    expect(field(starter, 'conversation', 'notes')?.settings.format).toBe('markdown');
    expect(field(starter, 'conversation', 'title')?.settings.format).toBeUndefined();
  });

  for (const template of Object.values(TEMPLATES).filter((template) => template.extends)) {
    it(`${template.name} applies to the base objects with additive operations only`, () => {
      const desired = applyValid(base, template.operations, 'system');
      const ops = diffSchemas(base, desired);
      expect(ops.filter((op) => classifyOp(op) !== 'additive')).toEqual([]);
      expect(ops.length).toBeGreaterThan(0);
    });
  }

  it('gives companies only to the templates that need them', () => {
    const needs = Object.values(TEMPLATES).filter((template) => {
      const desired = applyValid(EMPTY, templateOperations(template), 'system');
      const hasCompany = desired.objects.some((o) => o.nameSingular === 'company');
      const contact = desired.objects.find(
        (object) => object.universalId === STARTER_OBJECT_IDS.person,
      );
      expect(contact).toBeDefined();
      for (const object of [contact?.nameSingular ?? '', 'task']) {
        expect(field(desired, object, 'company') !== undefined).toBe(hasCompany);
      }
      return hasCompany;
    });
    expect(needs.map((template) => template.name)).toEqual([
      'sales',
      'services',
      'recruiting',
      'starter',
    ]);
  });

  it('calls people patients in a clinic', () => {
    const desired = applyValid(EMPTY, templateOperations(TEMPLATES.clinic), 'system');
    expect(desired.objects.find((o) => o.universalId === STARTER_OBJECT_IDS.person)).toMatchObject({
      nameSingular: 'patient',
      namePlural: 'patients',
      labelPlural: 'Patients',
    });
    expect(field(desired, 'task', 'patient')).toMatchObject({
      universalId: STARTER_FIELD_IDS.taskPerson,
      settings: { targetObjectId: STARTER_OBJECT_IDS.person },
    });
    expect(field(desired, 'appointment', 'patient')).toMatchObject({
      universalId: '55192539-f132-45f3-ad32-744e696b5f97',
      settings: { targetObjectId: STARTER_OBJECT_IDS.person },
    });
    expect(field(desired, 'patient', 'dateOfBirth')?.type).toBe('date');
    expect(TEMPLATES.starter.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ object: expect.objectContaining({ nameSingular: 'person' }) }),
      ]),
    );
  });

  it('can all be applied to one workspace', () => {
    const all = Object.values(TEMPLATES)
      .filter((t) => t.extends)
      .flatMap((t) => t.operations);
    const desired = applyValid(base, all, 'system');
    expect(desired.objects.map((o) => o.nameSingular)).toEqual([
      'company',
      'person',
      'task',
      'deal',
      'project',
      'proposal',
      'appointment',
      'property',
      'viewing',
      'job',
      'application',
    ]);
  });

  it('uses universal IDs no other template or base object uses', () => {
    const all = Object.values(TEMPLATES)
      .filter((t) => t.extends)
      .flatMap((t) => t.operations);
    const desired = applyValid(base, all, 'system');
    const ids = desired.objects.flatMap((o) => [
      o.universalId,
      ...o.fields.map((f) => f.universalId),
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('adds clinic fields to person', () => {
    const desired = applyValid(base, TEMPLATES.clinic.operations, 'system');
    expect(field(desired, 'person', 'dateOfBirth')?.type).toBe('date');
    expect(field(desired, 'person', 'appointments')?.settings.relationCardinality).toBe(
      'one_to_many',
    );
  });

  it('reports every collision with existing custom names', () => {
    const custom = applyValid(base, [
      {
        op: 'create_object',
        object: {
          nameSingular: 'deal',
          namePlural: 'deals',
          labelSingular: 'Deal',
          labelPlural: 'Deals',
          labelField: 'title',
          fields: [{ name: 'title', label: 'Title', type: 'text' }],
        },
      },
      {
        op: 'create_field',
        object: 'company',
        field: { name: 'industry', label: 'I', type: 'text' },
      },
    ]);
    const issues = issuesOf(custom, TEMPLATES.sales.operations);
    expect(issues.map((i) => i.path)).toEqual(expect.arrayContaining(['deal', 'company.industry']));
  });
});

describe('apply', () => {
  it('assigns a key equal to the name and never reuses keys', () => {
    const withNotes = applyValid(base, [
      {
        op: 'create_field',
        object: 'person',
        field: { name: 'notes', label: 'Notes', type: 'text' },
      },
    ]);
    expect(field(withNotes, 'person', 'notes')?.key).toBe('notes');
    const deleted = applyValid(withNotes, [
      { op: 'delete_field', object: 'person', field: 'notes' },
    ]);
    const recreated = applyValid(deleted, [
      {
        op: 'create_field',
        object: 'person',
        field: { name: 'notes', label: 'Notes', type: 'text' },
      },
    ]);
    expect(field(recreated, 'person', 'notes')?.key).toBe('notes_2');
  });

  it('keeps the key when a field is renamed', () => {
    const renamed = applyValid(base, [
      { op: 'rename_field', object: 'person', field: 'jobTitle', name: 'role' },
    ]);
    expect(field(renamed, 'person', 'role')?.key).toBe('jobTitle');
  });

  it('refuses type changes and names what to do instead', () => {
    expect(
      issuesOf(base, [{ op: 'update_field', object: 'person', field: 'jobTitle', type: 'number' }]),
    ).toEqual([
      {
        path: 'person.jobTitle',
        message: 'changing a field type is not supported; create a new field and delete this one',
      },
    ]);
  });

  it('lists the known objects for an unknown reference', () => {
    const [issue] = issuesOf(base, [{ op: 'delete_object', object: 'dela' }]);
    expect(issue?.message).toContain('objects: company, person, task');
  });

  it('keeps the label field and allows deleting starter objects', () => {
    expect(issuesOf(base, [{ op: 'delete_object', object: 'person' }])).toEqual([]);
    expect(
      issuesOf(base, [{ op: 'delete_field', object: 'person', field: 'name' }])[0]?.message,
    ).toContain('label field');
  });

  it('deprecates both sides of a relation together', () => {
    const desired = applyValid(base, [{ op: 'delete_field', object: 'task', field: 'company' }]);
    expect(field(desired, 'task', 'company')).toBeUndefined();
    expect(field(desired, 'company', 'tasks')).toBeUndefined();
  });

  it('deletes relations pointing at a deleted object', () => {
    const withDeal = applyValid(base, TEMPLATES.sales.operations);
    const desired = applyValid(withDeal, [{ op: 'delete_object', object: 'deal' }]);
    expect(field(desired, 'company', 'deals')).toBeUndefined();
    expect(field(desired, 'person', 'deals')).toBeUndefined();
    const ops = diffSchemas(withDeal, desired);
    expect(ops.map((op) => op.kind).sort()).toEqual([
      'deprecate_field',
      'deprecate_field',
      'deprecate_object',
    ]);
  });
});

describe('schema-level change keys', () => {
  /** Gives every object a database ID, as a loaded schema has. */
  const persisted = (state: SchemaState): SchemaState => ({
    objects: state.objects.map((o) => ({ ...o, id: `db-${o.nameSingular}` })),
  });
  const keyOf = (state: SchemaState, object: string, name: string) =>
    field(state, object, name)?.key as string;

  it('names a deprecated field and its relation inverse once per object type', () => {
    const current = persisted(base);
    const desired = applyValid(current, [{ op: 'delete_field', object: 'task', field: 'company' }]);
    expect(schemaChangeKeys(current, diffSchemas(current, desired))).toEqual(
      new Map([
        ['db-company', [keyOf(current, 'company', 'tasks')]],
        ['db-task', [keyOf(current, 'task', 'company')]],
      ]),
    );
  });

  it('names every active field of a deleted object and relations pointing at it', () => {
    const current = persisted(applyValid(base, TEMPLATES.sales.operations));
    const desired = applyValid(current, [{ op: 'delete_object', object: 'deal' }]);
    const keys = schemaChangeKeys(current, diffSchemas(current, desired));
    const deal = current.objects.find((o) => o.nameSingular === 'deal');
    expect(keys.get('db-deal')).toEqual(
      deal?.fields
        .filter((f) => f.status === 'active')
        .map((f) => f.key)
        .sort(),
    );
    expect(keys.get('db-company')).toEqual([keyOf(current, 'company', 'deals')]);
    expect(keys.get('db-person')).toEqual([keyOf(current, 'person', 'deals')]);
    expect([...keys.keys()].sort()).toEqual(['db-company', 'db-deal', 'db-person']);
  });

  it('records nothing for operations that hide no values', () => {
    const current = persisted(base);
    const desired = applyValid(current, [
      { op: 'rename_field', object: 'person', field: 'jobTitle', name: 'positionTitle' },
    ]);
    expect(schemaChangeKeys(current, diffSchemas(current, desired)).size).toBe(0);
  });
});

describe('protection', () => {
  it('protects system types and event core fields', () => {
    const state = applyValid(base, [...STARTER_EVENT_OPERATIONS, ...INTERNAL_OPERATIONS], 'system');
    expect(state.objects.filter((o) => o.isProtected).map((o) => o.nameSingular)).toEqual([
      'calendarEntry',
      'workspaceProfile',
      'memberProfile',
    ]);
    expect(field(state, 'conversation', 'summary')?.isProtected).toBe(true);
    expect(
      issuesOf(state, [{ op: 'delete_field', object: 'conversation', field: 'summary' }])[0]
        ?.message,
    ).toContain('is protected');
    expect(
      issuesOf(state, [
        { op: 'update_field', object: 'conversation', field: 'summary', isUnique: true },
      ])[0]?.message,
    ).toContain('is protected');
  });

  it('allows editing and removing former protected task fields and options', () => {
    const desired = applyValid(base, [
      { op: 'rename_object', object: 'task', nameSingular: 'todo', namePlural: 'todos' },
      { op: 'rename_field', object: 'todo', field: 'status', name: 'state' },
      { op: 'remove_option', object: 'todo', field: 'state', value: 'done' },
      { op: 'delete_field', object: 'todo', field: 'dueDate' },
    ]);
    expect(
      field(desired, 'todo', 'state')?.settings.options?.map((option) => option.value),
    ).toEqual(['todo', 'in_progress']);
    expect(field(desired, 'todo', 'dueDate')).toBeUndefined();
  });
});

describe('many_to_many relations', () => {
  const contacts = (settings: object) =>
    ({
      op: 'create_field',
      object: 'task',
      field: {
        name: 'watchers',
        label: 'Watchers',
        type: 'relation',
        settings: { targetObject: 'person', relationCardinality: 'many_to_many', ...settings },
      },
    }) as SchemaOperation;

  it('creates an owning set and a read-only many_to_many inverse', () => {
    const state = applyValid(base, [contacts({ inverseField: 'watching' })]);
    const owner = field(state, 'task', 'watchers');
    expect(owner?.settings).toMatchObject({
      relationCardinality: 'many_to_many',
      onDelete: 'set_null',
    });
    expect(owner?.settings.isInverse).toBeUndefined();
    expect(field(state, 'person', 'watching')?.settings).toMatchObject({
      relationCardinality: 'many_to_many',
      isInverse: true,
      inverseFieldId: owner?.universalId,
    });
  });

  it('marks the inverse of a many_to_one relation too', () => {
    expect(field(base, 'company', 'people')?.settings.isInverse).toBe(true);
    expect(field(base, 'person', 'company')?.settings.isInverse).toBeUndefined();
  });

  it('refuses cascade, and changes or deletes on the inverse side', () => {
    expect(issuesOf(base, [contacts({ onDelete: 'cascade' })]).map((i) => i.message)).toEqual([
      'onDelete: cascade is not allowed on a many_to_many relation; use set_null',
    ]);
    const state = applyValid(base, [contacts({ inverseField: 'watching' })]);
    expect(
      issuesOf(state, [{ op: 'delete_field', object: 'person', field: 'watching' }]).map(
        (i) => i.message,
      ),
    ).toEqual(['an inverse relation field is removed by deleting its owning side']);
    expect(
      issuesOf(state, [
        { op: 'update_field', object: 'person', field: 'watching', isFilterable: true },
      ]).map((i) => i.message),
    ).toEqual(['an inverse relation field only takes label and description changes']);
  });
});

describe('polymorphic relations', () => {
  const customer = (settings: object) =>
    ({
      op: 'create_field',
      object: 'task',
      field: { name: 'customer', label: 'Customer', type: 'relation', settings },
    }) as SchemaOperation;

  it('stores every allowed target, and one target as an ordinary relation', () => {
    const state = applyValid(base, [customer({ targetObjects: ['company', 'person'] })]);
    expect(field(state, 'task', 'customer')?.settings).toMatchObject({
      targetObjectIds: [STARTER_OBJECT_IDS.company, STARTER_OBJECT_IDS.person],
      relationCardinality: 'many_to_one',
    });
    expect(field(state, 'task', 'customer')?.settings.targetObjectId).toBeUndefined();
    const single = applyValid(base, [customer({ targetObjects: ['company', 'company'] })]);
    expect(field(single, 'task', 'customer')?.settings).toMatchObject({
      targetObjectId: STARTER_OBJECT_IDS.company,
    });
    const set = applyValid(base, [
      customer({ targetObjects: ['company', 'person'], relationCardinality: 'many_to_many' }),
    ]);
    expect(field(set, 'task', 'customer')?.settings.relationCardinality).toBe('many_to_many');
  });

  it('refuses an inverse, both target forms, and unknown targets', () => {
    const messages = (settings: object) =>
      issuesOf(base, [customer(settings)]).map((i) => i.message);
    expect(messages({ targetObjects: ['company', 'person'], inverseField: 'owned' })[0]).toMatch(
      /no inverseField/,
    );
    expect(messages({ targetObject: 'company', targetObjects: ['person'] })[0]).toMatch(/not both/);
    expect(messages({ targetObjects: ['company', 'planet'] })[0]).toMatch(
      /unknown object "planet"/,
    );
  });

  it('refuses to delete one of several targets, naming the field', () => {
    const state = applyValid(base, [
      {
        op: 'create_object',
        object: {
          nameSingular: 'household',
          namePlural: 'households',
          labelSingular: 'Household',
          labelPlural: 'Households',
          labelField: 'name',
          fields: [{ name: 'name', label: 'Name', type: 'text' }],
        },
      },
      customer({ targetObjects: ['company', 'household'] }),
    ]);
    expect(
      issuesOf(state, [{ op: 'delete_object', object: 'household' }]).map((i) => i.message),
    ).toEqual([expect.stringContaining('task.customer')]);
    // Once the field is gone, the object can be deleted.
    const without = applyValid(state, [{ op: 'delete_field', object: 'task', field: 'customer' }]);
    applyValid(without, [{ op: 'delete_object', object: 'household' }]);
  });
});

describe('text field formats', () => {
  const change = (format: 'plain' | 'markdown'): SchemaOperation => ({
    op: 'update_field',
    object: 'person',
    field: 'jobTitle',
    format,
  });

  it('changes either direction additively and treats missing format as plain', () => {
    const markdown = applyValid(base, [change('markdown')]);
    expect(field(markdown, 'person', 'jobTitle')?.settings.format).toBe('markdown');
    expect(field(base, 'person', 'jobTitle')?.settings.format).toBeUndefined();
    const diff = diffSchemas(base, markdown);
    expect(diff).toEqual([
      expect.objectContaining({
        kind: 'update_field',
        property: 'format',
        from: 'plain',
        to: 'markdown',
      }),
    ]);
    expect(isDestructive(diff)).toBe(false);
    expect(diffSchemas(markdown, applyValid(markdown, [change('markdown')]))).toEqual([]);

    const plain = applyValid(markdown, [change('plain')]);
    expect(isDestructive(diffSchemas(markdown, plain))).toBe(false);
    expect(diffSchemas(base, plain)).toEqual([]);
  });

  it('only accepts a format on text fields', () => {
    expect(
      issuesOf(base, [
        {
          op: 'create_field',
          object: 'person',
          field: { name: 'score', label: 'Score', type: 'number', settings: { format: 'plain' } },
        },
        { op: 'update_field', object: 'person', field: 'company', format: 'markdown' },
      ]).map((issue) => issue.message),
    ).toEqual(['format applies only to text fields', 'format applies only to text fields']);
  });
});

describe('event rollups', () => {
  const toggle = (on: boolean): SchemaOperation => ({
    op: 'update_field',
    object: 'person',
    field: 'company',
    rollUpEvents: on,
  });

  it('turns on and off as an additive change, storing only on', () => {
    const on = applyValid(base, [toggle(true)]);
    expect(field(on, 'person', 'company')?.settings.rollUpEvents).toBe(true);
    const ops = diffSchemas(base, on);
    expect(ops).toEqual([
      expect.objectContaining({ kind: 'update_field', property: 'rollUpEvents', to: true }),
    ]);
    expect(isDestructive(ops)).toBe(false);
    const off = applyValid(on, [toggle(false)]);
    expect(field(off, 'person', 'company')?.settings).not.toHaveProperty('rollUpEvents');
    expect(diffSchemas(base, off)).toEqual([]);
    expect(isDestructive(diffSchemas(on, off))).toBe(false);
    const created = applyValid(base, [
      {
        op: 'create_field',
        object: 'task',
        field: {
          name: 'account',
          label: 'Account',
          type: 'relation',
          settings: { targetObject: 'company', rollUpEvents: false },
        },
      },
    ]);
    expect(field(created, 'task', 'account')?.settings).not.toHaveProperty('rollUpEvents');
  });

  it('is refused on inverses, event types and other field types', () => {
    const message = (state: SchemaState, operations: SchemaOperation[]) =>
      issuesOf(state, operations)[0]?.message;
    expect(
      message(base, [
        { op: 'update_field', object: 'company', field: 'people', rollUpEvents: true },
      ]),
    ).toMatch(/not its inverse/);
    expect(
      message(base, [
        { op: 'update_field', object: 'person', field: 'jobTitle', rollUpEvents: true },
      ]),
    ).toMatch(/only to relation fields/);
    expect(
      message(base, [
        {
          op: 'create_field',
          object: 'task',
          field: { name: 'memo', label: 'Memo', type: 'text', settings: { rollUpEvents: true } },
        },
      ]),
    ).toMatch(/rollUpEvents/);
    expect(
      message(base, [
        {
          op: 'create_object',
          object: {
            class: 'event',
            nameSingular: 'payment',
            namePlural: 'payments',
            labelSingular: 'Payment',
            labelPlural: 'Payments',
            fields: [
              {
                name: 'payer',
                label: 'Payer',
                type: 'relation',
                settings: { targetObject: 'company', rollUpEvents: true },
              },
            ],
          },
        },
      ]),
    ).toMatch(/already attaches the event/);
  });

  it('is on in templates only for relations a record belongs to', () => {
    const on = Object.values(TEMPLATES)
      .filter((template) => template.extends)
      .flatMap((template) => {
        const state = applyValid(base, template.operations, 'system');
        return state.objects.flatMap((o) =>
          o.fields.filter((f) => f.settings.rollUpEvents).map((f) => `${o.nameSingular}.${f.name}`),
        );
      });
    // Affiliations, ownership and contact assignments stay off (7.2).
    expect(on.sort()).toEqual([
      'application.job',
      'application.person',
      'appointment.patient',
      'proposal.project',
      'viewing.person',
      'viewing.property',
    ]);
  });
});

describe('event types', () => {
  const seeded = applyValid(
    base,
    [...STARTER_EVENT_OPERATIONS, ...INTERNAL_OPERATIONS] as SchemaOperation[],
    'system',
  );
  const object = (state: SchemaState, name: string) =>
    state.objects.find((o) => o.nameSingular === name);
  const payment = {
    op: 'create_object',
    object: {
      nameSingular: 'payment',
      namePlural: 'payments',
      labelSingular: 'Payment',
      labelPlural: 'Payments',
      class: 'event',
      fields: [{ name: 'amount', type: 'money' }],
    },
  } as SchemaOperation;

  it('seeds the base event types with fixed universal IDs', () => {
    const events = seeded.objects.filter((o) => o.class === 'event');
    expect(Object.fromEntries(events.map((o) => [o.nameSingular, o.universalId]))).toEqual({
      conversation: STARTER_EVENT_TYPE_IDS.conversation,
    });
    // Base event types can be deleted when unused.
    expect(events.filter((o) => o.isProtected)).toEqual([]);
    expect(base.objects.every((o) => o.class === 'entity')).toBe(true);
  });

  it('gives a new event type protected title and summary fields, the title as its label', () => {
    const state = applyValid(seeded, [payment]);
    const created = object(state, 'payment');
    const title = created?.fields.find((f) => f.coreRole === 'title');
    const summary = created?.fields.find((f) => f.coreRole === 'summary');
    expect(title).toMatchObject({
      name: 'title',
      type: 'text',
      isProtected: true,
      isSearchable: true,
      universalId: coreFieldUniversalId(created?.universalId as string, 'title'),
    });
    expect(summary).toMatchObject({ name: 'summary', type: 'text', isProtected: true });
    expect(created?.labelFieldId).toBe(title?.universalId);
    expect(created?.fields.map((f) => f.name)).toEqual(['title', 'summary', 'amount']);
  });

  it('derives the same core field IDs for a code-defined type every time', () => {
    const again = applyValid(base, STARTER_EVENT_OPERATIONS as SchemaOperation[], 'system');
    const ids = (state: SchemaState) =>
      object(state, 'conversation')?.fields.map((f) => f.universalId);
    expect(ids(again)).toEqual(ids(seeded));
  });

  it('refuses core fields in the definition and a label other than the title', () => {
    const withTitle = {
      ...payment,
      object: {
        ...(payment as { object: object }).object,
        fields: [{ name: 'title', type: 'text' }],
      },
    } as SchemaOperation;
    expect(
      issuesOf(seeded, [withTitle])
        .map((i) => i.message)
        .join(' '),
    ).toMatch(/title/);
    const otherLabel = {
      ...payment,
      object: { ...(payment as { object: object }).object, labelField: 'amount' },
    } as SchemaOperation;
    expect(issuesOf(seeded, [otherLabel]).map((i) => i.message)).toContain(
      "an event type's labelField is always its title",
    );
    expect(
      issuesOf(seeded, [
        { op: 'update_object', object: 'conversation', labelField: 'summary' },
      ]).map((i) => i.message),
    ).toContain("an event type's labelField is always its title");
  });

  it('protects the core fields of every event type', () => {
    expect(
      issuesOf(seeded, [{ op: 'delete_field', object: 'conversation', field: 'summary' }])
        .map((i) => i.message)
        .join(' '),
    ).toContain('protected');
    // Renaming a core field is allowed; it keeps its role.
    const renamed = applyValid(seeded, [
      { op: 'rename_field', object: 'conversation', field: 'title', name: 'subject' },
    ]);
    expect(field(renamed, 'conversation', 'subject')?.coreRole).toBe('title');
  });

  it('still requires fields and a labelField on an entity', () => {
    const widget = (fields: object[]) =>
      ({
        op: 'create_object',
        object: {
          nameSingular: 'widget',
          namePlural: 'widgets',
          labelSingular: 'Widget',
          labelPlural: 'Widgets',
          fields,
        },
      }) as SchemaOperation;
    expect(
      issuesOf(seeded, [widget([])])
        .map((i) => i.message)
        .join(' '),
    ).toContain('at least one');
    expect(
      issuesOf(seeded, [widget([{ name: 'name', type: 'text' }])]).map((i) => i.message),
    ).toContain('an object needs a labelField');
  });

  it('reserves the built-in event column names as event field names', () => {
    for (const name of ['occurredAt', 'channel', 'externalId', 'participants', 'about', 'via']) {
      const op = {
        op: 'create_field',
        object: 'conversation',
        field: { name, type: 'text' },
      } as SchemaOperation;
      expect(issuesOf(seeded, [op]).length, name).toBeGreaterThan(0);
    }
  });

  it('hides the profile types from name lookups', () => {
    expect(
      issuesOf(seeded, [
        {
          op: 'create_field',
          object: 'workspaceProfile',
          field: { name: 'extra', type: 'text' },
        } as SchemaOperation,
      ])
        .map((i) => i.message)
        .join(' '),
    ).toMatch(/workspaceProfile/);
  });
});

describe('validate', () => {
  const create = (overrides: Partial<FieldDefinitionInput>) =>
    issuesOf(base, [
      {
        op: 'create_field',
        object: 'person',
        field: { name: 'x', label: 'X', type: 'text', ...overrides },
      },
    ]);

  const createObject = (nameSingular: string, namePlural: string) =>
    issuesOf(base, [
      {
        op: 'create_object',
        object: {
          nameSingular,
          namePlural,
          labelSingular: 'X',
          labelPlural: 'Xs',
          labelField: 'name',
          fields: [{ name: 'name', label: 'Name', type: 'text' }],
        },
      },
    ]).map((i) => i.message);

  it('rejects reserved and badly formed names', () => {
    expect(create({ name: 'createdAt' })[0]?.message).toContain('reserved');
    expect(create({ name: 'Foo bar' })[0]?.message).toContain('camelCase');
    expect(createObject('record', 'records')).toEqual([
      '"record" is reserved: it names a built-in API resource',
      '"records" is reserved: it names a built-in API resource',
    ]);
  });

  it.each([
    ['interaction', 'interactions', 'log_event'],
    ['fact', 'facts', 'remember'],
  ])('points an object named %s at the built-in feature', (singular, plural, tool) => {
    for (const message of createObject(singular, plural)) expect(message).toContain(tool);
  });

  it('lets a workspace name an object internalNote, which remember no longer uses', () => {
    expect(createObject('internalNote', 'internalNotes')).toEqual([]);
  });

  it('rejects duplicate field names', () => {
    expect(create({ name: 'jobTitle' })[0]?.message).toContain('already used');
  });

  it('rejects unique phones and other unsupported unique types', () => {
    expect(create({ type: 'phones', isUnique: true })[0]?.message).toContain(
      'shared and reassigned',
    );
    expect(create({ type: 'address', isUnique: true })[0]?.message).toContain('cannot be unique');
  });

  it('requires options on select fields and unique option values', () => {
    expect(create({ type: 'select' })[0]?.message).toContain('at least one option');
    expect(
      create({
        type: 'select',
        settings: {
          options: [
            { value: 'a', label: 'A' },
            { value: 'a', label: 'A2' },
          ],
        },
      })[0]?.message,
    ).toContain('listed twice');
  });

  it('requires a relation target', () => {
    expect(create({ type: 'relation' })[0]?.message).toContain('targetObject');
    expect(create({ type: 'relation', settings: { targetObject: 'nope' } })[0]?.message).toContain(
      'unknown object',
    );
  });

  it('rejects object names that collide across singular and plural', () => {
    const issues = issuesOf(base, [
      {
        op: 'create_object',
        object: {
          nameSingular: 'people',
          namePlural: 'peoples',
          labelSingular: 'P',
          labelPlural: 'Ps',
          labelField: 'name',
          fields: [{ name: 'name', label: 'Name', type: 'text' }],
        },
      },
    ]);
    expect(issues[0]?.message).toContain('already used by person');
  });
});

describe('diff and classify', () => {
  const diff = (operations: SchemaOperation[]) => diffSchemas(base, applyValid(base, operations));

  it('treats new objects, optional fields, options and labels as additive', () => {
    const ops = diff([
      {
        op: 'create_field',
        object: 'person',
        field: { name: 'nickname', label: 'Nickname', type: 'text' },
      },
      {
        op: 'add_option',
        object: 'task',
        field: 'status',
        option: { value: 'blocked', label: 'Blocked' },
      },
      {
        op: 'update_field',
        object: 'person',
        field: 'jobTitle',
        label: 'Role',
        isSearchable: false,
      },
      { op: 'update_object', object: 'task', description: 'Work items' },
    ]);
    // Operations follow object order: person, then task.
    expect(ops.map((op) => [op.kind, classifyOp(op)])).toEqual([
      ['update_field', 'additive'],
      ['update_field', 'destructive'], // un-marking searchable is not listed as additive
      ['create_field', 'additive'],
      ['update_object', 'additive'],
      ['add_option', 'additive'],
    ]);
  });

  it('treats renames, deletions, removed options, required and unique as destructive', () => {
    const cases: SchemaOperation[][] = [
      [{ op: 'rename_field', object: 'person', field: 'jobTitle', name: 'role' }],
      [{ op: 'rename_object', object: 'task', nameSingular: 'todo', namePlural: 'todos' }],
      [{ op: 'delete_field', object: 'person', field: 'jobTitle' }],
      [{ op: 'remove_option', object: 'task', field: 'status', value: 'in_progress' }],
      [{ op: 'update_field', object: 'person', field: 'jobTitle', isNullable: false }],
      [
        {
          op: 'create_field',
          object: 'person',
          field: { name: 'ssn', label: 'SSN', type: 'text', isUnique: true },
        },
      ],
      [
        {
          op: 'create_field',
          object: 'person',
          field: { name: 'tier', label: 'Tier', type: 'text', isNullable: false },
        },
      ],
    ];
    for (const operations of cases) {
      expect(isDestructive(diff(operations)), JSON.stringify(operations)).toBe(true);
    }
  });

  it('reports a rename as a rename, matched by universal ID', () => {
    expect(
      diff([{ op: 'rename_field', object: 'person', field: 'jobTitle', name: 'role' }]),
    ).toEqual([expect.objectContaining({ kind: 'rename_field', from: 'jobTitle', to: 'role' })]);
  });

  it('produces no operations when nothing changes', () => {
    expect(
      diff([{ op: 'update_field', object: 'person', field: 'jobTitle', label: 'Job title' }]),
    ).toEqual([]);
  });
});

describe('presentDiff', () => {
  it('names label fields and relation targets by API name, after the change', () => {
    const desired = applyValid(base, [
      {
        op: 'create_object',
        object: {
          nameSingular: 'deal',
          namePlural: 'deals',
          labelSingular: 'Deal',
          labelPlural: 'Deals',
          labelField: 'title',
          fields: [
            { name: 'title', label: 'Title', type: 'text' },
            {
              name: 'company',
              label: 'Company',
              type: 'relation',
              settings: {
                targetObject: 'company',
                relationCardinality: 'many_to_one',
                inverseField: 'deals',
              },
            },
          ],
        },
      },
      { op: 'rename_field', object: 'company', field: 'domain', name: 'website' },
      { op: 'update_object', object: 'company', labelField: 'website' },
    ]);
    const presented = presentDiff(diffSchemas(base, desired), base);
    const json = JSON.stringify(presented);
    for (const id of ['labelFieldId', 'targetObjectId', 'inverseFieldId', '"key"'])
      expect(json).not.toContain(id);
    expect(presented).toContainEqual(
      expect.objectContaining({
        kind: 'create_object',
        object: expect.objectContaining({
          nameSingular: 'deal',
          labelField: 'title',
          labelFieldLabel: 'Title',
        }),
      }),
    );
    expect(presented).toContainEqual(
      expect.objectContaining({
        kind: 'create_field',
        object: 'deal',
        field: expect.objectContaining({
          name: 'company',
          settings: expect.objectContaining({ targetObject: 'company', inverseField: 'deals' }),
        }),
        objectLabel: 'Deal',
        targetLabels: [{ singular: 'Company', plural: 'Companies' }],
      }),
    );
    expect(presented).toContainEqual(
      expect.objectContaining({
        kind: 'update_object',
        object: 'company',
        property: 'labelField',
        from: 'name',
        to: 'website',
      }),
    );
  });

  it('labels each step by universal ID, even when a deleted part gives its name away', () => {
    const before = applyValid(base, [
      {
        op: 'create_object',
        object: {
          nameSingular: 'deal',
          namePlural: 'deals',
          labelSingular: 'Deal',
          labelPlural: 'Deals',
          labelField: 'title',
          fields: [{ name: 'title', label: 'Title', type: 'text' }],
        },
      },
      {
        op: 'create_object',
        object: {
          nameSingular: 'opportunity',
          namePlural: 'opportunities',
          labelSingular: 'Opportunity',
          labelPlural: 'Opportunities',
          labelField: 'state',
          fields: [
            {
              name: 'status',
              label: 'Status',
              type: 'select',
              settings: { options: [{ value: 'open', label: 'Open' }] },
            },
            { name: 'state', label: 'State', type: 'text' },
          ],
        },
      },
    ]);
    const after = applyValid(before, [
      { op: 'delete_object', object: 'deal' },
      {
        op: 'rename_object',
        object: 'opportunity',
        nameSingular: 'deal',
        namePlural: 'deals',
      },
      { op: 'delete_field', object: 'deal', field: 'status' },
      { op: 'rename_field', object: 'deal', field: 'state', name: 'status' },
    ]);
    const presented = presentDiff(diffSchemas(before, after), before);
    const step = (kind: string) => presented.find((op) => op.kind === kind);
    expect(step('deprecate_object')).toMatchObject({ object: 'deal', objectLabel: 'Deal' });
    expect(step('rename_object')).toMatchObject({ objectLabel: 'Opportunity' });
    expect(step('deprecate_field')).toMatchObject({
      objectLabel: 'Opportunity',
      fieldLabel: 'Status',
      fieldType: 'select',
    });
    expect(step('rename_field')).toMatchObject({ fieldLabel: 'State', fieldType: 'text' });
  });

  it('labels a label field as the change leaves it, and an option while it is listed', () => {
    const before = applyValid(base, [
      {
        op: 'create_object',
        object: {
          nameSingular: 'account',
          namePlural: 'accounts',
          labelSingular: 'Account',
          labelPlural: 'Accounts',
          labelField: 'legalName',
          fields: [
            { name: 'legalName', label: 'Name', type: 'text' },
            { name: 'displayName', label: 'Name', type: 'text' },
            {
              name: 'tier',
              label: 'Tier',
              type: 'select',
              settings: {
                options: [
                  { value: 'gold', label: 'Gold' },
                  { value: 'silver', label: 'Silver' },
                ],
              },
            },
          ],
        },
      },
    ]);
    const after = applyValid(before, [
      { op: 'update_object', object: 'account', labelField: 'displayName' },
      { op: 'update_field', object: 'account', field: 'displayName', label: 'Display name' },
      { op: 'remove_option', object: 'account', field: 'tier', value: 'gold' },
    ]);
    const presented = presentDiff(diffSchemas(before, after), before);
    expect(presented).toContainEqual(
      expect.objectContaining({
        kind: 'update_object',
        property: 'labelField',
        from: 'legalName',
        to: 'displayName',
        fromLabel: 'Name',
        toLabel: 'Display name',
      }),
    );
    expect(presented).toContainEqual(
      expect.objectContaining({ kind: 'remove_option', value: 'gold', optionLabel: 'Gold' }),
    );
    // Read later against the schema it produced, the removed option keeps its label.
    expect(presentDiff(diffSchemas(before, after), after)).toContainEqual(
      expect.objectContaining({ kind: 'remove_option', optionLabel: 'Gold' }),
    );
  });

  it('labels a relation target as the change leaves it', () => {
    const after = applyValid(base, [
      { op: 'update_object', object: 'company', labelSingular: 'Client', labelPlural: 'Clients' },
      {
        op: 'create_field',
        object: 'person',
        field: {
          name: 'employer',
          label: 'Employer',
          type: 'relation',
          settings: {
            targetObject: 'company',
            relationCardinality: 'many_to_one',
            inverseField: 'staff',
          },
        },
      },
    ]);
    const presented = presentDiff(diffSchemas(base, after), base);
    expect(presented).toContainEqual(
      expect.objectContaining({
        kind: 'create_field',
        objectLabel: 'Person',
        targetLabels: [{ singular: 'Client', plural: 'Clients' }],
      }),
    );
    expect(presented).toContainEqual(
      expect.objectContaining({ kind: 'update_object', object: 'company', objectLabel: 'Client' }),
    );
  });

  it('shows the parts a change refers to by the names they have now', () => {
    const before = applyValid(base, [
      {
        op: 'create_field',
        object: 'company',
        field: { name: 'tier', label: 'Tier', type: 'text' },
      },
    ]);
    const after = applyValid(before, [
      { op: 'update_field', object: 'company', field: 'tier', label: 'Level' },
    ]);
    const stored = diffSchemas(before, after);
    // Later, another change renames the field and its object.
    const now = applyValid(after, [
      { op: 'rename_field', object: 'company', field: 'tier', name: 'level' },
      {
        op: 'rename_object',
        object: 'company',
        nameSingular: 'organization',
        namePlural: 'organizations',
      },
    ]);
    expect(presentDiff(stored, now)).toEqual([
      expect.objectContaining({ kind: 'update_field', object: 'organization', field: 'level' }),
    ]);
  });
});

describe('entity summaries', () => {
  it('keeps ordered identities on rename, drops retired relations and never reuses a name', () => {
    const configured = applyValid(base, [
      { op: 'update_object', object: 'task', summaryFields: ['person', 'status'] },
    ]);
    expect(isDestructive(diffSchemas(base, configured))).toBe(false);
    const renamed = applyValid(configured, [
      { op: 'rename_field', object: 'task', field: 'person', name: 'customer' },
    ]);
    expect(diffSchemas(configured, renamed).map((op) => op.kind)).toEqual(['rename_field']);
    const changed = applyValid(renamed, [
      { op: 'delete_field', object: 'task', field: 'customer' },
      {
        op: 'create_field',
        object: 'task',
        field: { name: 'customer', type: 'text', label: 'Customer' },
      },
    ]);
    expect(presentDiff(diffSchemas(renamed, changed), changed)).toContainEqual(
      expect.objectContaining({
        property: 'summaryFields',
        from: ['customer', 'status'],
        to: ['status'],
      }),
    );
  });

  it('rejects unknown, duplicate, collection, label and event fields', () => {
    for (const summaryFields of [['missing'], ['company', 'company'], ['tasks'], ['name']]) {
      expect(
        issuesOf(base, [{ op: 'update_object', object: 'person', summaryFields }]).length,
      ).toBeGreaterThan(0);
    }
    expect(
      issuesOf(base, [
        {
          op: 'create_object',
          object: {
            nameSingular: 'visit',
            namePlural: 'visits',
            labelSingular: 'Visit',
            labelPlural: 'Visits',
            class: 'event',
            fields: [],
            summaryFields: ['summary'],
          },
        },
      ]),
    ).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining('only available on entities') }),
    );
  });
});

describe('calendar mappings', () => {
  it('stores field IDs, preserves renames and refuses incompatible field changes', () => {
    const config = { start: 'dueDate' };
    const mapped = applyValid(base, [{ op: 'update_object', object: 'task', calendar: config }]);
    expect(mapped.objects.find((o) => o.nameSingular === 'task')?.calendar?.start).toBe(
      field(base, 'task', 'dueDate')?.universalId,
    );
    expect(presentDiff(diffSchemas(base, mapped), mapped)).toEqual([
      expect.objectContaining({ property: 'calendar', from: null, to: config }),
    ]);
    expect(
      issuesOf(mapped, [{ op: 'delete_field', object: 'task', field: 'dueDate' }]),
    ).not.toEqual([]);
    expect(
      issuesOf(mapped, [
        { op: 'update_field', object: 'task', field: 'dueDate', isFilterable: false },
      ]),
    ).not.toEqual([]);
    expect(
      issuesOf(mapped, [{ op: 'update_object', object: 'task', calendar: { start: 'title' } }]),
    ).not.toEqual([]);
    const renamed = applyValid(mapped, [
      { op: 'rename_field', object: 'task', field: 'dueDate', name: 'deadline' },
    ]);
    expect(renamed.objects.find((o) => o.nameSingular === 'task')?.calendar).toEqual(
      mapped.objects.find((o) => o.nameSingular === 'task')?.calendar,
    );
    const cleared = applyValid(renamed, [
      { op: 'update_object', object: 'task', calendar: null },
      { op: 'delete_field', object: 'task', field: 'deadline' },
    ]);
    expect(cleared.objects.find((o) => o.nameSingular === 'task')?.calendar).toBeNull();
  });
});

it('checks optional calendar fields and hidden status options against the final schema', () => {
  const prepared = applyValid(base, [
    {
      op: 'create_field',
      object: 'task',
      field: { name: 'ends', label: 'Ends', type: 'date_time' },
    },
    {
      op: 'create_field',
      object: 'task',
      field: { name: 'length', label: 'Length', type: 'number' },
    },
  ]);
  for (const calendar of [
    { start: 'dueDate', end: 'ends' },
    { start: 'dueDate', end: 'ends', duration: { field: 'length', unit: 'minutes' as const } },
    { start: 'dueDate', duration: { field: 'title', unit: 'minutes' as const } },
    { start: 'dueDate', hide: { field: 'status', values: ['missing'] } },
    { start: 'dueDate', entry: 'status' },
  ]) {
    expect(issuesOf(prepared, [{ op: 'update_object', object: 'task', calendar }])).not.toEqual([]);
  }
  const mapped = applyValid(prepared, [
    {
      op: 'update_object',
      object: 'task',
      calendar: { start: 'dueDate', hide: { field: 'status', values: ['done'] } },
    },
  ]);
  expect(
    issuesOf(mapped, [{ op: 'remove_option', object: 'task', field: 'status', value: 'done' }]),
  ).not.toEqual([]);
});
