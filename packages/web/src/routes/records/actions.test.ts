import type { ExtensionRecordButton } from '@retainer/extension';
import type { FieldView, ObjectView, PresentedRecord } from '@retainer/shared';
import { describe, expect, it, vi } from 'vitest';
import { isolatedName } from '../../test-render.js';
import { type ActionContext, type ActionHost, recordActions } from './actions.js';

const person = {
  nameSingular: 'person',
  labelSingular: 'Person',
  labelPlural: 'People',
  class: 'record',
  fields: [],
} as unknown as ObjectView;
const meeting = {
  ...person,
  nameSingular: 'meeting',
  labelPlural: 'Meetings',
  class: 'event',
} as ObjectView;
const record = (id: string, fields: Record<string, unknown> = {}) =>
  ({ id, object: 'person', label: `Person ${id}`, fields }) as unknown as PresentedRecord;
const event = (id: string) =>
  ({ ...record(id), object: 'meeting', event: { occurredAt: '' } }) as unknown as PresentedRecord;
const field = (name: string, extra: Partial<FieldView> = {}) =>
  ({ name, label: name, type: 'emails', settings: {}, readOnly: false, ...extra }) as FieldView;

const enrich = {
  installationId: 'i1',
  functionId: 'f1',
  label: 'Enrich now',
} as ExtensionRecordButton;

function setup(context: Partial<ActionContext> = {}, openRecord = true) {
  const host: ActionHost = {
    open: vi.fn(),
    openRecord: openRecord ? vi.fn() : undefined,
    runExtension: vi.fn(),
  };
  const ctx: ActionContext = {
    canWrite: true,
    jobButtons: [],
    agentStarts: [],
    extensionButtons: [],
    pageAddress: (r, isEvent) => `http://x/app/${isEvent ? 'e' : 'r'}/${r.id}`,
    copy: vi.fn(),
    openTab: vi.fn(),
    ...context,
  };
  return { host, ctx };
}
const email = field('email');
const ids = (list: { id: string }[]) => list.map((a) => a.id);

describe('recordActions', () => {
  it('opens one approval for the selected records and pinned job version', () => {
    const action = {
      planId: 'plan',
      versionId: 'v2',
      objectTypeId: 'person-type',
      label: 'Send quote',
    };
    const { host, ctx } = setup({ jobButtons: [action] });
    const target = { records: [record('a'), record('b')], object: person };
    const button = recordActions(target, host, ctx).find(({ id }) => id === 'job:plan');
    expect(button?.label).toBe(`Send quote on 2 ${isolatedName('People')}`);
    button?.run();
    expect(host.open).toHaveBeenCalledWith({ kind: 'jobStart', action, recordIds: ['a', 'b'] });
    expect(recordActions(target, host, { ...ctx, canWrite: false })).not.toContainEqual(
      expect.objectContaining({ id: 'job:plan' }),
    );
  });

  it('shows an agent’s button on one record, to people who can write', () => {
    const start = {
      agentId: 'agent',
      action: { objectTypeId: 'person-type', label: 'Start follow-up', goal: 'Follow up.' },
    };
    const { host, ctx } = setup({ agentStarts: [start] });
    const target = { records: [record('a')], object: person };
    const find = (...args: Parameters<typeof recordActions>) =>
      recordActions(...args).find(({ id }) => id === 'agent:agent');
    expect(find(target, host, ctx)?.label).toBe('Start follow-up');
    find(target, host, ctx)?.run();
    expect(host.open).toHaveBeenCalledWith({ kind: 'agentStart', start, record: record('a') });
    expect(find(target, host, { ...ctx, canWrite: false })).toBeUndefined();
    expect(
      find({ records: [record('a'), record('b')], object: person }, host, ctx),
    ).toBeUndefined();
  });

  it('lists one record’s actions in group order', () => {
    const { host, ctx } = setup({ extensionButtons: [enrich] });
    const actions = recordActions({ records: [record('a')], object: person }, host, ctx);
    expect(ids(actions)).toEqual([
      'open',
      'open-tab',
      'copy-link',
      'extension:i1:f1',
      'merge',
      'delete',
    ]);
    expect(actions.map((a) => a.group)).toEqual([
      'open',
      'open',
      'open',
      'run',
      'change',
      'danger',
    ]);
  });

  it('never merges an event, and opens its event page', () => {
    const { host, ctx } = setup({});
    const actions = recordActions({ records: [event('e')], object: meeting }, host, ctx);
    expect(ids(actions)).toEqual(['open', 'open-tab', 'copy-link', 'delete']);
    actions.find((a) => a.id === 'copy-link')?.run();
    expect(ctx.copy).toHaveBeenCalledWith('http://x/app/e/e');
    actions.find((a) => a.id === 'delete')?.run();
    expect(host.open).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'delete', isEvent: true }),
    );
  });

  it('acts on two selected records: merge, delete both', () => {
    const { host, ctx } = setup({ extensionButtons: [enrich] });
    const actions = recordActions(
      { records: [record('a'), record('b')], object: person },
      host,
      ctx,
    );
    // No open actions and no extension buttons, which take one record.
    expect(actions.map((a) => a.label)).toEqual(['Merge…', `Delete 2 ${isolatedName('People')}…`]);
    actions[0]?.run();
    expect(host.open).toHaveBeenCalledWith({ kind: 'merge', ids: ['a', 'b'] });
    actions[1]?.run();
    expect(host.open).toHaveBeenCalledWith({
      kind: 'bulkDelete',
      ids: ['a', 'b'],
      noun: [isolatedName('Person'), isolatedName('People')],
    });
  });

  it('merges exactly two: three selected can only be deleted', () => {
    const { host, ctx } = setup({});
    const actions = recordActions(
      { records: [record('a'), record('b'), record('c')], object: person },
      host,
      ctx,
    );
    expect(ids(actions)).toEqual(['delete']);
    expect(actions[0]?.label).toBe(`Delete 3 ${isolatedName('People')}…`);
  });

  it('leaves a read-only person the open and cell actions', () => {
    const { host, ctx } = setup({
      canWrite: false,
      extensionButtons: [enrich],
    });
    const actions = recordActions(
      { records: [record('a', { email: { primary: 'a@x.co' } })], object: person, field: email },
      host,
      ctx,
    );
    expect(ids(actions)).toEqual(['copy-value', 'field-history', 'open', 'open-tab', 'copy-link']);
  });

  it('puts a cell’s copy and history first', () => {
    const { host, ctx } = setup();
    const actions = recordActions(
      { records: [record('a', { email: { primary: 'a@x.co' } })], object: person, field: email },
      host,
      ctx,
    );
    expect(actions.slice(0, 2).map((a) => a.label)).toEqual([
      'Copy value',
      `History of ${isolatedName('email')}`,
    ]);
    actions[0]?.run();
    expect(ctx.copy).toHaveBeenCalledWith('a@x.co');
    actions[1]?.run();
    expect(host.open).toHaveBeenCalledWith({ kind: 'history', recordId: 'a', field: email });
  });

  it('copies only a value there is, and has no history for an event’s built-in columns', () => {
    const { host, ctx } = setup();
    const empty = recordActions(
      { records: [record('a')], object: person, field: email },
      host,
      ctx,
    );
    expect(ids(empty)).not.toContain('copy-value');
    expect(ids(empty)).toContain('field-history');
    const builtIn = recordActions(
      {
        records: [event('e')],
        object: meeting,
        field: field('channel', { readOnly: true }),
      },
      host,
      ctx,
    );
    expect(ids(builtIn)).not.toContain('field-history');
  });

  it('has no Open where the surface gives none, and nothing without records', () => {
    const { host, ctx } = setup({}, false);
    expect(ids(recordActions({ records: [record('a')], object: person }, host, ctx))).not.toContain(
      'open',
    );
    expect(recordActions({ records: [], object: person }, host, ctx)).toEqual([]);
  });
});
