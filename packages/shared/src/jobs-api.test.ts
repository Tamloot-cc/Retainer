import { expect, it } from 'vitest';
import { jobFenceSchema } from './jobs-api.js';

it('accepts at most 20 named exact email contacts, distinct after normalization', () => {
  const contact = { name: 'Example Imaging', email: 'scans@example.com' };
  const parse = (...outsideContacts: (typeof contact)[]) =>
    jobFenceSchema.safeParse({ family: [], outsideContacts });
  const mixed = { ...contact, email: ' Scans@Example.COM ' };
  expect(parse(mixed).data?.outsideContacts).toEqual([contact]);
  expect(parse(contact, mixed).success).toBe(false);
  for (const email of [
    'example.com',
    '*@example.com',
    'scan*@example.com',
    'A <a@example.com>',
    'a@example.com,b@example.com',
  ])
    expect(parse({ ...contact, email }).success).toBe(false);
  for (const name of ['  ', 'x'.repeat(81), 'A\nB'])
    expect(parse({ ...contact, name }).success).toBe(false);
  const list = Array.from({ length: 20 }, (_, i) => ({ ...contact, email: `${i}@example.com` }));
  expect(parse(...list).success).toBe(true);
  expect(parse(...list, contact).success).toBe(false);
});
