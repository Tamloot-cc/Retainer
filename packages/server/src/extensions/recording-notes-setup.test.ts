import type { RecordingNotesPlan } from '@retainer/shared';
import { expect, it } from 'vitest';
import { fitNotesPlan, needsNotesSuggestion } from './recording-notes-setup.js';

it('fits model suggestions to eligible fields and keeps decisions already saved', () => {
  const plan: RecordingNotesPlan = {
    fields: [
      {
        typeId: 'meeting',
        label: 'Meeting',
        field: 'notes',
        options: [{ id: 'notes', label: 'Notes' }],
        reason: 'Uses the saved mapping.',
      },
      { typeId: 'call', label: 'Call', field: 'create', options: [], reason: 'Create a field.' },
    ],
    people: [],
    person: 'create',
    personReason: 'Create a person type.',
  };
  const answer = {
    notes: [
      { typeId: 'meeting', field: 'create', reason: 'Replace existing notes.' },
      { typeId: 'call', field: 'wrong-id', reason: 'Use unknown field.' },
    ],
    person: { typeId: 'create', email: '', name: '', company: '', reason: 'No existing match.' },
  };
  expect(fitNotesPlan(plan, answer)).toEqual({ ...plan, personReason: 'No existing match.' });
  const skipped = { ...plan, person: null };
  expect(fitNotesPlan(skipped, answer)).toEqual(skipped);
  expect(needsNotesSuggestion(skipped)).toBe(true);
  expect(needsNotesSuggestion({ ...skipped, fields: skipped.fields.slice(0, 1) })).toBe(false);
});
