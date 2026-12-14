import { describe, expect, it } from 'vitest';
import { jobStartAt, jobStartAtForInstant, jobStartDeadline } from './job-start-time.js';
import { jobAuthoringInput, jobBulkPrepareInput, jobPreviewInput } from './jobs-api.js';

describe('scheduled Start timing', () => {
  const timeZone = 'America/New_York';
  it.each([
    '2026-03-08T02:30:00-05:00',
    '2026-03-08T02:30:00-04:00',
    '2026-11-01T01:30:00',
    '2026-11-01T01:30:00-06:00',
    '2026-11-01T01:30:00.1234-05:00',
  ])('rejects an invalid local occurrence %s', (at) => {
    expect(jobStartAt.safeParse({ at, timeZone }).success).toBe(false);
  });

  it('round-trips both occurrences of a repeated hour and a 60-minute window in elapsed time', () => {
    const early = jobStartAt.parse({ at: '2026-11-01T01:30:00.000-04:00', timeZone });
    const late = jobStartAt.parse({ at: '2026-11-01T01:30:00.000-05:00', timeZone });
    expect(jobStartAtForInstant(new Date(early.at), timeZone)).toEqual(early);
    expect(jobStartAtForInstant(new Date(late.at), timeZone)).toEqual(late);
    expect(jobStartDeadline(early.at)).toEqual(new Date(late.at));
  });

  it('requires a named zone and supports fractional offsets', () => {
    const at = '2026-12-14T09:00:00.000+05:45';
    expect(jobStartAt.safeParse({ at, timeZone: '+05:45' }).success).toBe(false);
    expect(jobStartAtForInstant(new Date(at), 'Asia/Kathmandu')).toEqual({
      at,
      timeZone: 'Asia/Kathmandu',
    });
  });

  it('keeps schedule timing out of shared drafts, previews and bulk Starts', () => {
    expect(jobAuthoringInput.options[1].shape).not.toHaveProperty('startAt');
    expect(jobPreviewInput.shape).not.toHaveProperty('startAt');
    expect(jobBulkPrepareInput.shape).not.toHaveProperty('startAt');
  });
});
