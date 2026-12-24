import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import type { CompiledSchema } from '../schema/compiled.js';
import { jobAccess, jobRetryError } from './review.js';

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
    expect(access(GOOGLE_CALENDAR_REGISTRATION_ID)).toMatchObject([
      { kind: 'tool', role: 'calendar_book', text: 'Create Google Calendar events' },
    ]);
    expect(access('00000000-0000-4000-8000-000000000002')).toMatchObject([
      { kind: 'tool', role: null, text: 'google_calendar_create_event' },
    ]);
  });

  it('says in plain words that a plan reads calendars, and names nothing for one that does not', () => {
    const grant = { records: [], model: false, tools: [] };
    expect(jobAccess({} as CompiledSchema, { ...grant, calendar: true })).toMatchObject([
      {
        kind: 'calendar_read',
        calendars: 'meetings',
        text: 'Read calendar availability and meetings',
      },
    ]);
    expect(jobAccess({} as CompiledSchema, grant)).toEqual([]);
  });
});

describe('jobRetryError', () => {
  const now = new Date('2026-12-24T09:00:00Z');
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const failing = {
    state: 'waiting' as const,
    failing_since: at(-30),
    start_at: null,
    runs_started: 9,
    expires_at: at(60),
  };

  it('allows a retry of a live job with an error, however many runs it started', () => {
    expect(jobRetryError(failing, now)).toBeUndefined();
    expect(jobRetryError({ ...failing, state: 'needs_you' }, now)).toBeUndefined();
  });

  it.each([
    ['has no error', { failing_since: null }, 'job_not_failing'],
    ['is running', { state: 'running' as const }, 'job_not_failing'],
    ['is past its time limit', { expires_at: at(-1) }, 'job_time_limit'],
    ['missed its start', { start_at: at(-61), runs_started: 0 }, 'job_start_time_passed'],
  ])('refuses a retry when the job %s', (_name, change, code) => {
    expect(jobRetryError({ ...failing, ...change }, now)).toMatchObject({ code });
  });
});
