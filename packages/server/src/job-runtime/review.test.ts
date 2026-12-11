import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import type { CompiledSchema } from '../schema/compiled.js';
import { jobAccess } from './review.js';

const tool = (registrationId: string) => ({
  operation: 'google_calendar_create_event',
  functionId: '00000000-0000-4000-8000-000000000001',
  effectClass: 'write' as const,
  inputDigest: 'input',
  outputDigest: 'output',
  registrationId,
  connection: 'member' as const,
  model: false,
});
const access = (registrationId: string) =>
  jobAccess({} as CompiledSchema, { records: [], model: false, tools: [tool(registrationId)] });

describe('jobAccess', () => {
  it('labels the first-party Calendar tool and no other tool of the same name', () => {
    expect(access(GOOGLE_CALENDAR_REGISTRATION_ID)).toEqual(['Create Google Calendar events']);
    expect(access('00000000-0000-4000-8000-000000000002')).toEqual([
      'google_calendar_create_event',
    ]);
  });
});
