import type { CustomerAction } from '@retainer/shared';
import { expect, it } from 'vitest';
import type { CompiledSchema } from '../schema/compiled.js';
import { assignmentLimit } from './capabilities.js';

const link = (settings: object) => {
  const field = { id: 'link', universalId: 'link', status: 'active', type: 'relation', settings };
  const plan = {
    id: 'plan-id',
    hidden: false,
    state: { status: 'active', universalId: 'plan' },
    fieldsById: new Map([['link', field]]),
    activeFields: [field],
  };
  const patient = { id: 'patient-id', state: { status: 'active', universalId: 'patient' } };
  return {
    objectsById: new Map<string, unknown>([
      ['plan-id', plan],
      ['patient-id', patient],
    ]),
    objectsByUniversalId: new Map<string, unknown>([
      ['plan', plan],
      ['patient', patient],
    ]),
    fieldOwners: new Map([['link', plan]]),
  } as unknown as CompiledSchema;
};
const action = {
  kind: 'update',
  object: 'plan',
  values: { link: {} },
} as unknown as CustomerAction;

it('keeps an assignment from changing whom a record belongs to, however the relation names it', () => {
  for (const settings of [
    { targetObjectId: 'patient' },
    { targetObjectIds: ['clinic', 'patient'] },
  ])
    expect(assignmentLimit(link(settings), action, ['patient-id'])).toBe('contact_details');
  expect(assignmentLimit(link({ targetObjectId: 'clinic' }), action, ['patient-id'])).toBeNull();
});
