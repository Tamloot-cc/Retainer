import { describe, expect, it } from 'vitest';
import type { JobVersion } from '../job-runtime/types.js';
import { addsJobPower, withinTriggerPower } from './power.js';

const live = {
  goal: 'Remind a patient before a visit',
  source_digest: 'first-program',
  grant_ceiling: { records: [], tools: [], model: false },
  limits: { maxSends: 5, maxRuns: 10, maxDays: 30, runSeconds: 60 },
  intent_steps: {},
  input_schema: {},
  record_action: null,
  rules: null,
} as unknown as JobVersion;

describe('automation power', () => {
  it('allows instructions and source changes and lower limits', () => {
    expect(
      addsJobPower(live, {
        ...live,
        goal: 'Remind two days in advance',
        source_digest: 'second-program',
        limits: { ...live.limits, maxSends: 4 },
      }),
    ).toBe(false);
  });
  it('requires a decision for newly granted channels, models, and wider limits', () => {
    expect(
      addsJobPower(live, { ...live, grant_ceiling: { ...live.grant_ceiling, model: true } }),
    ).toBe(true);
    expect(
      addsJobPower(live, {
        ...live,
        grant_ceiling: {
          ...live.grant_ceiling,
          messages: { numberId: 'number', templates: ['template'] },
        },
      }),
    ).toBe(true);
    const narrowed = { ...live, limits: { ...live.limits, maxSends: 3 } };
    expect(addsJobPower(narrowed, live)).toBe(true);
  });
  it('allows narrower audiences and clock moves but refuses expanded eligibility and frequency', () => {
    const source = {
      kind: 'schedule' as const,
      cron: '0 9 * * 1',
      records: {
        objectTypeId: 'patient',
        reenter: 'never' as const,
        filter: { status: 'active' },
        maxStarts: 20,
      },
    };
    expect(withinTriggerPower(source, { ...source, cron: '0 12 * * 1' })).toBe(true);
    const narrowed = {
      ...source,
      records: {
        ...source.records,
        filter: { and: [source.records.filter, { clinic: 'A' }] },
        maxStarts: 10,
      },
    };
    expect(withinTriggerPower(source, narrowed)).toBe(true);
    expect(
      withinTriggerPower(source, {
        ...source,
        records: { ...source.records, filter: { status: 'active', clinic: 'A' } },
      }),
    ).toBe(true);
    expect(withinTriggerPower(narrowed, source)).toBe(false);
    expect(withinTriggerPower(source, { ...source, cron: '0 9 * * *' })).toBe(false);
  });
});
