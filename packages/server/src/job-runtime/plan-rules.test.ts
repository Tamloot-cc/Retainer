import { describe, expect, it } from 'vitest';
import { movedAuthority } from './plan-rules.js';
import type { JobAuthority, JobVersion } from './types.js';

const authority: JobAuthority = {
  basis: 'member',
  principalUserId: '00000000-0000-4000-8000-000000000001',
  questionRecipientUserId: '00000000-0000-4000-8000-000000000001',
  trigger: false,
  scopes: ['read'],
  records: [],
  model: false,
  tools: [],
  accounts: [],
};
const version = (calendar?: true, approvedBy?: string) =>
  ({
    approved_by: approvedBy && { type: 'user', id: approvedBy },
    grant_ceiling: { records: [], model: false, tools: [], ...(calendar ? { calendar } : {}) },
  }) as unknown as JobVersion;

describe('movedAuthority', () => {
  it('can narrow calendar access and requires a decision by the acting member to expand it', () => {
    expect(movedAuthority(authority, version(true))).toBeNull();
    expect(movedAuthority(authority, version(true, authority.principalUserId))?.calendar).toBe(
      true,
    );
    expect(movedAuthority({ ...authority, calendar: true }, version())).not.toHaveProperty(
      'calendar',
    );
    expect(movedAuthority({ ...authority, calendar: true }, version(true))?.calendar).toBe(true);
  });
});
