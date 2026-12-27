import type { AgentCapability, VoiceAgentDefinition } from '@retainer/shared';
import { expect, it } from 'vitest';
import { type Ability, abilities, abilityNote } from './abilities.js';

const patients = { id: 'patient-object', name: 'patient', many: 'patients' };
const everywhere = [
  { place: 'phone', available: true },
  { place: 'whatsapp', available: true },
  { place: 'assignments', available: true },
] as const satisfies AgentCapability['where'];
const places = [
  { place: 'phone', label: 'Phone' },
  { place: 'whatsapp', label: 'WhatsApp' },
  { place: 'work', label: 'between conversations' },
] as const;

function list(action: { kind: string } & Record<string, unknown>, where: AgentCapability['where']) {
  const named = { name: 'act', description: 'Do it', ...action };
  return abilities({
    definition: { actions: [named] } as unknown as Pick<VoiceAgentDefinition, 'actions'>,
    capabilities: [{ name: 'act', kind: named.kind, description: 'Do it', where: [...where] }],
    grant: undefined,
    objects: [patients],
    jobObjects: [],
    tools: [],
  } as unknown as Parameters<typeof abilities>[0]);
}
const only = (rows: Ability[]) => {
  const [row] = rows;
  if (!row || rows.length > 1) throw new Error('expected one row');
  return row;
};

it('says nothing beside a capability the agent has wherever it works', () => {
  const row = only(list({ kind: 'read', object: patients.id }, everywhere));
  expect(row.where).toEqual(['phone', 'whatsapp', 'work']);
  expect(abilityNote(row, places)).toBeNull();
  // A place this agent does not work in is no exception.
  const phoneOnly = only(
    list({ kind: 'read', object: patients.id }, [{ place: 'phone', available: true }]),
  );
  expect(abilityNote(phoneOnly, [places[0]])).toBeNull();
});

it('gives the reason the server gave where the agent lacks a capability', () => {
  const live = everywhere.slice(0, 2);
  const missing = (reason: 'contact_details' | 'other_channels_only') =>
    only(
      list({ kind: 'update', object: patients.id }, [
        ...live,
        { place: 'assignments', available: false, reason },
      ]),
    );
  expect(abilityNote(missing('contact_details'), places)).toBe('Only in a live conversation');
  expect(abilityNote(missing('other_channels_only'), places)).toBe('Only: Phone and WhatsApp');
  const work = only(
    list({ kind: 'read', object: patients.id }, [{ place: 'assignments', available: true }]),
  );
  expect(abilityNote(work, places)).toBe('Only between conversations');
  const nowhere = everywhere.map(({ place }) => ({
    place,
    available: false,
    reason: 'no_whatsapp_number' as const,
  }));
  expect(abilityNote(only(list({ kind: 'whatsapp_send' }, nowhere)), places)).toBe(
    'Needs a WhatsApp number',
  );
  const off = nowhere.map((entry) => ({ ...entry, reason: 'whatsapp_off' as const }));
  expect(abilityNote(only(list({ kind: 'whatsapp_send' }, off)), places)).toBe(
    'WhatsApp is turned off',
  );
});

it('leaves hanging up out of the list', () => {
  expect(list({ kind: 'end' }, everywhere)).toEqual([]);
});

it('lists web search by a plain name, wherever the agent works', () => {
  const row = only(list({ kind: 'web_search' }, everywhere));
  expect(row.label).toBe('Search the web');
  expect(abilityNote(row, places)).toBeNull();
});
