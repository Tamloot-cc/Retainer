import { describe, expect, it } from 'vitest';
import { limitsText, scheduleText, sendNoun } from './plain.js';

describe('scheduleText', () => {
  it.each([
    ['0 9 * * 0-4', 'Sun–Thu at 09:00'],
    ['0 9 * * SUN-THU', 'Sun–Thu at 09:00'],
    ['0 9 * * *', 'Every day at 09:00'],
    ['0 9 * * 0-6', 'Every day at 09:00'],
    ['30 8 * * 1-5', 'Mon–Fri at 08:30'],
    ['0 9 * * 1,3', 'Mon, Wed at 09:00'],
    ['0 9 * * 5,6,0', 'Sun, Fri, Sat at 09:00'],
    ['0 9 * * 7', 'Sun at 09:00'],
    ['0 9,14 * * *', 'Every day at 09:00 and 14:00'],
    ['0 9 1 * *', 'On day 1 of each month at 09:00'],
    ['0 9 1,15 * *', 'On days 1 and 15 of each month at 09:00'],
    ['0 * * * *', 'Every hour'],
    ['15 * * * 1-5', 'Every hour at :15, Mon–Fri'],
    ['*/15 * * * *', 'Every 15 minutes'],
  ])('reads %s as %s', (cron, text) => {
    expect(scheduleText(cron)).toBe(text);
  });

  it.each([
    '0 9 * 1 *',
    '0 9 1 * 1',
    '*/5 9-17 * * *',
    '0 9 * *',
    '*/40 * * * *',
    '0 9 31 * *',
    'nonsense here * * *',
  ])('keeps %s as a schedule', (cron) => {
    expect(scheduleText(cron)).toBe(`Schedule ${cron}`);
  });
});

describe('limitsText', () => {
  const limits = { maxRuns: 40, maxDays: 120, maxSends: 300 };

  it('names the sends and drops the per-run time when unset', () => {
    expect(limitsText(limits, 'email')).toBe('Up to 300 emails, 40 runs, 120 days');
  });

  it('says a plan without send tools has no send limit', () => {
    expect(limitsText(limits, null)).toBe('Up to 40 runs, 120 days');
  });

  it('says when a plan may not send', () => {
    expect(limitsText({ ...limits, maxSends: 0 }, 'email')).toBe(
      'No emails. Up to 40 runs, 120 days',
    );
  });

  it('counts one of each and the run time', () => {
    expect(limitsText({ maxRuns: 1, maxDays: 1, maxSends: 1, runSeconds: 120 }, 'message')).toBe(
      'Up to 1 message, 1 run, 1 day, 2 minutes per run',
    );
    expect(limitsText({ ...limits, runSeconds: 45 })).toBe(
      'Up to 300 sends, 40 runs, 120 days, 45 seconds per run',
    );
  });
});

describe('sendNoun', () => {
  const tool = (operation: string, effectClass: 'read' | 'write' | 'send') =>
    ({ operation, effectClass }) as Parameters<typeof sendNoun>[0]['tools'][number];

  it('calls Gmail sends emails and other sends messages', () => {
    expect(sendNoun({ tools: [tool('gmail_send_email', 'send')] })).toBe('email');
    expect(
      sendNoun({ tools: [tool('gmail_send_email', 'send'), tool('whatsapp_send', 'send')] }),
    ).toBe('message');
    expect(sendNoun({ tools: [tool('calendar_list', 'read')] })).toBeNull();
  });
});
