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
  it('requires the acting member to widen or remove a family fence', () => {
    const fenced = { ...authority, fence: { family: ['parent', 'children'] } };
    const withFence = (family: string[]) => ({
      ...version(),
      grant_ceiling: { ...version().grant_ceiling, fence: { family } },
    });
    expect(movedAuthority(authority, withFence(['parent']))?.fence).toEqual({ family: ['parent'] });
    expect(movedAuthority(fenced, withFence(['parent']))?.fence).toEqual({ family: ['parent'] });
    expect(movedAuthority(fenced, withFence(['parent', 'children', 'other']))).toBeNull();
    expect(movedAuthority(fenced, version())).toBeNull();
    expect(
      movedAuthority(fenced, version(undefined, authority.principalUserId)),
    ).not.toHaveProperty('fence');
  });
  it('requires the acting member to approve a new guestless booking field', () => {
    const before = { ...authority, fence: { family: [] } };
    const field = '00000000-0000-4000-8000-000000000002';
    const withField = (approvedBy?: string) => ({
      ...version(undefined, approvedBy),
      grant_ceiling: {
        ...version().grant_ceiling,
        fence: { family: [], calendarEntryField: field },
      },
    });
    expect(movedAuthority(before, withField())).toBeNull();
    expect(
      movedAuthority(before, withField(authority.principalUserId))?.fence?.calendarEntryField,
    ).toBe(field);
  });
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
