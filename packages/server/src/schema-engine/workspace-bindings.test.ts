import { describe, expect, it } from 'vitest';
import {
  INTERNAL_OPERATIONS,
  STARTER_ENTITY_OPERATIONS,
  STARTER_EVENT_OPERATIONS,
  STARTER_WORKSPACE_BINDINGS,
} from '../templates/base.js';
import { planSchemaChange } from './engine.js';
import { validateWorkspaceBindings } from './workspace-bindings.js';

const operations = [...STARTER_ENTITY_OPERATIONS, ...STARTER_EVENT_OPERATIONS];
const empty = { objects: [] };

describe('workspace binding validation', () => {
  it('leaves a new workspace with protected Calendar and memory uninitialized', () => {
    const { desired } = planSchemaChange(empty, INTERNAL_OPERATIONS, 'system', true);
    expect(validateWorkspaceBindings(desired, null, undefined, new Set())).toBeNull();
    expect(desired.objects.map((object) => object.isProtected)).toEqual([true, true, true]);
  });

  it('requires an explicit declaration even when fields have familiar names', () => {
    const { desired } = planSchemaChange(empty, operations, 'workspace', true);
    expect(() => validateWorkspaceBindings(desired, null, undefined, new Set())).toThrow(
      /workspaceBindings.contact: Declare/,
    );
    expect(
      validateWorkspaceBindings(desired, null, STARTER_WORKSPACE_BINDINGS, new Set()),
    ).toMatchObject({ names: STARTER_WORKSPACE_BINDINGS, changed: true });
  });

  it.each([
    ['person', 'name', { isNullable: false }, 'workspaceBindings.contact.label'],
    ['person', 'emails', { isUnique: false }, 'workspaceBindings.contact.emails'],
    ['person', 'phones', { isNullable: false }, 'workspaceBindings.contact.phones'],
    ['person', 'jobTitle', { isNullable: false }, 'workspaceBindings.contact.object'],
    ['conversation', 'notes', { isNullable: false }, 'workspaceBindings.conversation.notes'],
    ['conversation', 'notes', { isUnique: true }, 'workspaceBindings.conversation.notes'],
    ['conversation', 'medium', { isNullable: false }, 'workspaceBindings.conversation.object'],
  ] as const)('rejects an incompatible %s.%s change', (object, field, flags, path) => {
    const { desired: current } = planSchemaChange(empty, operations, 'workspace', true);
    const { desired } = planSchemaChange(
      current,
      [{ op: 'update_field', object, field, ...flags }],
      'workspace',
    );
    expect(() =>
      validateWorkspaceBindings(desired, null, STARTER_WORKSPACE_BINDINGS, new Set()),
    ).toThrow(path);
  });

  it('rejects a core or installation-owned notes field', () => {
    const { desired } = planSchemaChange(empty, operations, 'workspace', true);
    expect(() =>
      validateWorkspaceBindings(
        desired,
        null,
        {
          ...STARTER_WORKSPACE_BINDINGS,
          conversation: { object: 'conversation', notes: 'summary' },
        },
        new Set(),
      ),
    ).toThrow('separate from the event title and summary');
    const notes = desired.objects
      .find((object) => object.nameSingular === 'conversation')
      ?.fields.find((field) => field.name === 'notes');
    if (!notes) throw new Error('missing notes field');
    expect(() =>
      validateWorkspaceBindings(
        desired,
        null,
        STARTER_WORKSPACE_BINDINGS,
        new Set([notes.universalId]),
      ),
    ).toThrow('writable field');
  });
});
