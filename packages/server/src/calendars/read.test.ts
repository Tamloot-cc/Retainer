import { describe, expect, it } from 'vitest';
import type { Caller } from '../caller.js';
import { calendarSelectors } from './read.js';

const caller: Caller = {
  workspaceId: 'workspace',
  actor: { type: 'agent', id: 'app' },
  scopes: ['read'],
  connectedBy: 'connector',
};
const recorder: Caller = {
  ...caller,
  recorder: { loginId: 'login', userId: 'member', schedule: true },
};

describe('calendar selectors', () => {
  it.each([{}, { members: ['me'] }, { members: ['member'] }])(
    'selects the member of the recorder login for %j',
    (input) => {
      expect(calendarSelectors(recorder, input)).toEqual({ members: ['member'], ids: [] });
    },
  );

  it.each([
    { members: ['me', 'connector'] },
    { members: ['colleague'] },
    { members: ['me'], calendars: ['resource'] },
    { calendars: ['own-member-calendar'] },
  ])('refuses recorder selectors outside its member schedule for %j', (input) => {
    expect(() => calendarSelectors(recorder, input)).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
  });

  it('keeps the existing selectors and default for other callers', () => {
    expect(calendarSelectors(caller, {})).toEqual({ members: ['connector'], ids: [] });
    expect(
      calendarSelectors(caller, { members: ['colleague', 'colleague'], calendars: ['room'] }),
    ).toEqual({ members: ['colleague'], ids: ['room'] });
  });
});
