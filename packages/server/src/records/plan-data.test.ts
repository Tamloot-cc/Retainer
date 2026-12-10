import type { PresentedRecord } from '@retainer/shared';
import { expect, it } from 'vitest';
import type { CompiledSchema } from '../schema/compiled.js';
import { keyed } from './plan-data.js';

const schema = { objectsByName: new Map() } as unknown as CompiledSchema;
const base = {
  id: '01a26050-0000-7000-8000-000000000001',
  object: 'calendarEntry',
  label: 'X-ray',
  fields: {},
  createdAt: '2026-12-10T09:00:00.000Z',
  updatedAt: '2026-12-10T09:00:00.000Z',
} as unknown as PresentedRecord;

it('reads a calendar entry with its participants and the records it is about (jobs-upgrade §9.1)', () => {
  const entry = {
    ...base,
    calendar: {
      participants: { matched: [{ recordId: 'patient-1' }], unmatched: [] },
      about: ['task-1'],
      managed: false,
    },
  } as unknown as PresentedRecord;
  expect(keyed(schema, entry)).toMatchObject({
    id: base.id,
    participants: ['patient-1'],
    about: ['task-1'],
  });
  expect(keyed(schema, base)).not.toHaveProperty('participants');
});
