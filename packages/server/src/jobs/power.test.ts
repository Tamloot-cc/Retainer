import { describe, expect, it } from 'vitest';
import type { JobVersion } from '../job-runtime/types.js';
import { addsJobPower, jobPowerChanges, withinTriggerPower } from './power.js';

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

it('reports the old and new send limit as structured power', () => {
  const before = { ...live, limits: { ...live.limits, maxSends: 40 } };
  const after = { ...before, limits: { ...before.limits, maxSends: 60 } };
  expect(jobPowerChanges(before, after)).toEqual([
    {
      code: 'limit',
      key: 'maxSends',
      before: 40,
      after: 60,
      text: 'Raises the limit from 40 to 60 sends',
    },
  ]);
  expect(addsJobPower(before, after)).toBe(true);
  expect(addsJobPower(after, before)).toBe(false);
});

it.each([
  [
    'records',
    live,
    {
      ...live,
      grant_ceiling: {
        ...live.grant_ceiling,
        records: [{ operation: 'records.get', objectTypeId: 'patient' }],
      },
    },
  ],
  [
    'tools',
    live,
    {
      ...live,
      grant_ceiling: {
        ...live.grant_ceiling,
        tools: [
          {
            operation: 'lookup',
            functionId: 'lookup',
            effectClass: 'read' as const,
            inputDigest: 'input',
            outputDigest: 'output',
            registrationId: 'tool',
            connection: 'workspace' as const,
            model: false,
          },
        ],
      },
    },
  ],
  ['model', live, { ...live, grant_ceiling: { ...live.grant_ceiling, model: true } }],
  [
    'calendar',
    live,
    { ...live, grant_ceiling: { ...live.grant_ceiling, calendar: true as const } },
  ],
  [
    'calls',
    live,
    {
      ...live,
      grant_ceiling: { ...live.grant_ceiling, calls: { agentId: 'voice', numberId: 'line' } },
    },
  ],
  [
    'whatsapp',
    live,
    {
      ...live,
      grant_ceiling: {
        ...live.grant_ceiling,
        messages: { numberId: 'line', templates: ['template'] },
      },
    },
  ],
  [
    'acting_member',
    live,
    {
      ...live,
      grant_ceiling: { ...live.grant_ceiling, triggerMember: { userId: 'member', accounts: [] } },
    },
  ],
  [
    'fence',
    { ...live, grant_ceiling: { ...live.grant_ceiling, fence: { family: ['parent'] } } },
    live,
  ],
  ['record_action', live, { ...live, record_action: { objectTypeId: 'patient', label: 'Review' } }],
  [
    'action_kinds',
    live,
    { ...live, intent_steps: { send: { scope: 'job' as const, operation: 'send' } } },
  ],
  [
    'input',
    live,
    { ...live, input_schema: { type: 'object', properties: { text: { type: 'string' } } } },
  ],
  [
    'stop_rule',
    { ...live, rules: { stopWhen: { objectTypeId: 'patient', filter: { stopped: true } } } },
    live,
  ],
  ['send_gap', { ...live, rules: { sendGapHours: 24 } }, { ...live, rules: { sendGapHours: 12 } }],
] as const)('reports new power as the %s code', (code, before, after) => {
  expect(jobPowerChanges(before as JobVersion, after as JobVersion)).toMatchObject([
    { code, text: expect.any(String) },
  ]);
});
