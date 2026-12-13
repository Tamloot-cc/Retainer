import { customerAction } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { callerValue } from './actions.js';
import { customerTool } from './definition.js';

describe('customer action tool parameters', () => {
  it('takes full names as bounded strings for both create and update', () => {
    const base = {
      name: 'save_name',
      description: 'Save the name the customer gave',
      channels: ['voice', 'text'],
      object: '11111111-1111-4111-8111-111111111111',
      values: { name: { source: 'caller', argument: 'name', type: 'full_name' } },
    };
    for (const kind of ['create', 'update']) {
      const { parameters } = customerTool(customerAction.parse({ ...base, kind }), {});
      expect(parameters.properties.name).toEqual({ type: 'string', maxLength: 1500 });
      expect(parameters.required).toContain('name');
    }
  });

  it('accepts both handle formats in bindings without accepting record IDs', () => {
    const object = '11111111-1111-4111-8111-111111111111';
    const action = customerAction.parse({
      kind: 'create',
      name: 'book',
      description: 'Book for the patient',
      channels: ['voice', 'text'],
      object,
      values: { patient: { source: 'record', argument: 'patient' } },
    });
    const pattern = new RegExp(
      customerTool(action, {}).parameters.properties.patient?.pattern ?? '',
    );
    expect(pattern.test('r1')).toBe(true);
    expect(pattern.test('c-bbb84b2071afa5fd816deef3')).toBe(true);
    expect(pattern.test(object)).toBe(false);
  });

  it('shows callers the international phone format in the tool schema', () => {
    const action = customerAction.parse({
      kind: 'create',
      name: 'save_phone',
      description: 'Save the phone number the customer gave',
      channels: ['voice'],
      object: '11111111-1111-4111-8111-111111111111',
      values: { phone: { source: 'caller', argument: 'phone', type: 'phone' } },
    });
    const phone = customerTool(action, {}).parameters.properties.phone;
    expect(phone?.description).toContain('country code');
    const pattern = new RegExp(phone?.pattern ?? '');
    expect(pattern.test('+972501234567')).toBe(true);
    expect(pattern.test('0501234567')).toBe(false);
  });

  it.each([
    {
      type: 'date' as const,
      good: ['2026-12-13'],
      bad: ['יום ראשון, 13 בדצמבר', '13/12/2026', '2026-12-13T09:30:00Z'],
    },
    {
      type: 'datetime' as const,
      good: ['2026-12-13T09:30:00+02:00', '2026-12-13T07:30:00Z'],
      bad: ['יום ראשון, 13 בדצמבר', '2026-12-13', '2026-12-13T09:30:00'],
    },
  ])('tells the model the $type format the server accepts', ({ type, good, bad }) => {
    const binding = { source: 'caller', argument: 'when', type } as const;
    const action = customerAction.parse({
      kind: 'create',
      name: 'save_time',
      description: 'Save when to call back',
      channels: ['voice'],
      object: '11111111-1111-4111-8111-111111111111',
      values: { when: binding },
    });
    const when = customerTool(action, {}).parameters.properties.when;
    const example = when?.description?.match(/such as (\S+)\.$/)?.[1];
    for (const value of [example, ...good]) expect(callerValue(binding, value)).toBe(value);
    for (const value of bad) expect(() => callerValue(binding, value)).toThrow(/^Give /);
    if (type === 'date') {
      const pattern = new RegExp(when?.pattern ?? '');
      expect(good.every((value) => pattern.test(value))).toBe(true);
      expect(bad.some((value) => pattern.test(value))).toBe(false);
      // The pattern cannot tell a day that does not exist. The server does.
      expect(() => callerValue(binding, '2026-02-31')).toThrow('Give a real date');
    }
  });
});
