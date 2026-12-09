import { describe, expect, it } from 'vitest';
import { jobScheduleDueAt, latestJobScheduleTick } from './job-schedule.js';

describe('job schedule ingress', () => {
  it('coalesces missed weekly ticks in the workspace time zone', () => {
    const first = new Date('2026-12-07T07:00:00Z');
    const now = new Date('2027-01-06T10:12:00Z');
    expect(latestJobScheduleTick('0 9 * * MON', 'Asia/Jerusalem', first, now)).toEqual(
      new Date('2027-01-04T07:00:00Z'),
    );
  });

  it('uses the same jitter for retries and keeps receipt identity at the nominal tick', () => {
    const first = new Date('2026-12-09T00:00:00Z');
    const now = new Date('2026-12-09T00:20:00Z');
    const tick = latestJobScheduleTick('* * * * *', 'UTC', first, now);
    expect(tick).toEqual(now);
    const due = jobScheduleDueAt('a job trigger', tick);
    expect(due.getTime() - tick.getTime()).toBeGreaterThanOrEqual(0);
    expect(due.getTime() - tick.getTime()).toBeLessThan(60_000);
    expect(jobScheduleDueAt('a job trigger', tick)).toEqual(due);
    expect(first.toISOString()).toBe('2026-12-09T00:00:00.000Z');
  });

  it('handles a scheduled wall time delayed by a spring-forward transition', () => {
    const first = new Date('2026-03-06T07:30:00Z');
    const now = new Date('2026-03-08T07:41:00Z');
    expect(latestJobScheduleTick('30 2 * * *', 'America/New_York', first, now)).toEqual(
      new Date('2026-03-08T07:30:00Z'),
    );
  });
});
