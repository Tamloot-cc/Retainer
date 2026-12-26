import { describe, expect, it } from 'vitest';
import { sourceContacts } from './people.js';

const entry = (emails: string[], phones: string[] = [], name?: string) => ({
  ...(emails.length ? { otherEmails: emails } : {}),
  phones,
  ...(name ? { name } : {}),
  contacted: false,
});

describe('source contacts', () => {
  it('joins entries that share an address, whatever order they come in', () => {
    const shared = entry(['shared@example.test'], ['+972501234567']);
    const dana = entry(['shared@example.test', 'dana@example.test'], ['0507654321'], 'Dana');
    const noa = entry(['dana@example.test', 'noa@example.test']);
    const expected = sourceContacts([shared, dana, noa]);
    expect(expected).toHaveLength(1);
    expect(new Set(expected[0]?.emails)).toEqual(
      new Set(['shared@example.test', 'dana@example.test', 'noa@example.test']),
    );
    expect(new Set(expected[0]?.phones)).toEqual(new Set(['+972501234567', '0507654321']));
    expect(expected[0]?.name).toBe('Dana');
    for (const order of [
      [noa, dana, shared],
      [noa, shared, dana],
      [dana, shared, noa],
    ])
      expect(sourceContacts(order)).toEqual(expected);
  });

  it('joins on a number only entries without an address', () => {
    expect(
      sourceContacts([entry([], ['+972501234567']), entry([], ['050-1234567', '0507654321'])]),
    ).toHaveLength(1);
    expect(
      sourceContacts([
        entry(['parent@example.test'], ['0501234567']),
        entry(['child@example.test'], ['0501234567']),
        entry([], ['0501234567']),
      ]),
    ).toHaveLength(3);
  });
});
