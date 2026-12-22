import type { FieldView, ObjectView } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { pinnedMembers } from './pinned-members.js';
import { describeFilter } from './settings-summary.js';

const field = (name: string, multiple = false, readOnly = false) =>
  ({
    name,
    label: name,
    type: 'member',
    settings: multiple ? { multiple } : {},
    isFilterable: true,
    readOnly,
  }) as FieldView;
const task = {
  nameSingular: 'task',
  fields: [
    field('assignee'),
    field('reviewers', true),
    field('locked', false, true),
    { ...field('status'), type: 'text' },
  ],
} as ObjectView;
const pins = (filter: Record<string, unknown>) => pinnedMembers(filter, task, 'reader');

describe('members a new record starts with', () => {
  it('takes the one person a filter allows, reading me as the reader', () => {
    expect(pins({ assignee: { eq: 'me' } })).toEqual({ assignee: 'reader' });
    expect(pins({ assignee: 'dana' })).toEqual({ assignee: 'dana' });
    expect(pins({ assignee: { in: ['dana'] } })).toEqual({ assignee: 'dana' });
    expect(pins({ and: [{ status: 'x' }, { reviewers: { containsAny: ['me'] } }] })).toEqual({
      reviewers: ['reader'],
    });
  });
  it('leaves out someone who can no longer be assigned', () => {
    const current = [{ id: 'dana', name: 'Dana', status: 'active' as const }];
    expect(pinnedMembers({ assignee: 'gone' }, task, 'reader', current)).toEqual({});
    expect(pinnedMembers({ assignee: 'dana' }, task, 'reader', current)).toEqual({
      assignee: 'dana',
    });
  });
  it('takes nobody when the filter leaves a choice or contradicts itself', () => {
    expect(pins({ assignee: { in: ['dana', 'me'] } })).toEqual({});
    expect(pins({ assignee: { neq: 'dana' } })).toEqual({});
    expect(pins({ or: [{ assignee: 'dana' }, { status: 'x' }] })).toEqual({});
    expect(pins({ not: { assignee: 'dana' } })).toEqual({});
    expect(pins({ and: [{ assignee: 'dana' }, { assignee: 'omer' }] })).toEqual({});
    expect(pins({ locked: 'dana' })).toEqual({});
    expect(pinnedMembers({ assignee: 'me' }, task, undefined)).toEqual({});
  });
});

it('describes a member filter without showing an ID', () => {
  const filter = { assignee: { in: ['me', 'user_1'] } };
  expect(describeFilter(filter, task)).toBe('assignee is any of Me or a member');
  expect(
    describeFilter(filter, task, undefined, undefined, (id) => (id === 'me' ? 'Me' : 'Dana')),
  ).toBe('assignee is any of Me or Dana');
});
