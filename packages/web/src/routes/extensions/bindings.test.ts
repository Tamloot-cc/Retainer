import type { ExtensionBinding } from '@retainer/extension';
import { describe, expect, it } from 'vitest';
import { displayedChoices } from './bindings.js';

const binding = {
  key: 'order',
  label: 'Orders',
  description: 'Orders the extension imports.',
  class: 'entity',
  access: 'write',
  required: false,
  fields: [
    {
      key: 'status',
      label: 'Status',
      description: 'The order status.',
      types: ['text'],
      required: false,
    },
  ],
} as ExtensionBinding;
const orders = {
  nameSingular: 'order',
  namePlural: 'orders',
  labelSingular: 'Order',
  labelPlural: 'Orders',
  kind: 'entity',
  fields: [],
} as never;

describe('the install form’s binding choices', () => {
  it('sends an admin’s "Don’t import" and leaves an untouched default out, so it waits', () => {
    expect(displayedChoices([binding], [], {})).toEqual({});
    expect(displayedChoices([binding], [], { order: { action: 'skip' } })).toEqual({
      order: { action: 'skip' },
    });
  });
  it('sends a dismissed field on an existing object and leaves an undecided one out', () => {
    const existing = { action: 'existing' as const, objects: ['order'] };
    expect(displayedChoices([binding], [orders], { order: existing })).toEqual({
      order: { ...existing, fields: {} },
    });
    expect(
      displayedChoices([binding], [orders], {
        order: { ...existing, fields: { status: { action: 'skip' } } },
      }),
    ).toEqual({ order: { ...existing, fields: { status: { action: 'skip' } } } });
  });
});
