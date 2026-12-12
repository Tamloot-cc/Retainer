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
const version = (calendar?: true) =>
  ({
    grant_ceiling: { records: [], model: false, tools: [], ...(calendar ? { calendar } : {}) },
  }) as unknown as JobVersion;

describe('movedAuthority', () => {
  it('takes the calendar grant from the new version, so a job gains or loses it with its plan', () => {
    expect(movedAuthority(authority, version(true))?.calendar).toBe(true);
    expect(movedAuthority({ ...authority, calendar: true }, version())).not.toHaveProperty(
      'calendar',
    );
    expect(movedAuthority({ ...authority, calendar: true }, version(true))?.calendar).toBe(true);
  });
});
