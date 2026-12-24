import { describe, expect, it } from 'vitest';
import type { JobVersion } from '../job-runtime/types.js';
import {
  addsJobPower,
  directOneOff,
  jobPowerChanges,
  recordOnlyJob,
  withinTriggerPower,
} from './power.js';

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
  ['pages', live, { ...live, grant_ceiling: { ...live.grant_ceiling, pages: ['quote'] } }],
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

it('accepts a removed input field, tighter string and array bounds, and required retained fields', () => {
  const before = {
    ...live,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', nullable: true, maxLength: 100 },
        choices: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        removed: { type: 'boolean' },
      },
    },
  };
  const after = {
    ...before,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', maxLength: 50 },
        choices: { type: 'array', items: { type: 'string', maxLength: 20 }, maxItems: 5 },
      },
    },
  };
  expect(addsJobPower(before, after)).toBe(false);
  expect(addsJobPower(after, before)).toBe(true);
});

it('recognizes adding alternatives to a stop rule and rejects stopping less often', () => {
  const before = {
    ...live,
    rules: { stopWhen: { objectTypeId: 'patient', filter: { optOut: true, verified: true } } },
  };
  const after: JobVersion = {
    ...live,
    rules: {
      stopWhen: { objectTypeId: 'patient', filter: { or: [{ optOut: true }, { booked: true }] } },
    },
  };
  expect(addsJobPower(before, after)).toBe(false);
  expect(addsJobPower(after, before)).toBe(true);
  const widerStop: JobVersion = {
    ...after,
    rules: {
      stopWhen: {
        objectTypeId: 'patient',
        filter: { or: [{ optOut: true }, { booked: true }, { deceased: true }] },
      },
    },
  };
  expect(addsJobPower(after, widerStop)).toBe(false);
  expect(addsJobPower(widerStop, after)).toBe(true);
  expect(addsJobPower(before, live)).toBe(true);
  expect(addsJobPower(live, before)).toBe(false);
  expect(
    addsJobPower(before, {
      ...live,
      rules: { stopWhen: { objectTypeId: 'other', filter: { optOut: true } } },
    }),
  ).toBe(true);
});

it('recognizes adding a family fence and removing its calendar access, retaining review of relation changes', () => {
  const before = {
    ...live,
    grant_ceiling: {
      ...live.grant_ceiling,
      fence: { family: ['parent', 'company'], calendarEntryField: 'calendar' },
    },
  };
  const after = {
    ...live,
    grant_ceiling: { ...live.grant_ceiling, fence: { family: ['company', 'parent'] } },
  };
  expect(addsJobPower(live, before)).toBe(false);
  expect(addsJobPower(before, after)).toBe(false);
  expect(addsJobPower(after, before)).toBe(true);
  expect(addsJobPower(after, live)).toBe(true);
  expect(
    addsJobPower(after, {
      ...after,
      grant_ceiling: { ...after.grant_ceiling, fence: { family: ['company'] } },
    }),
  ).toBe(true);
});

it('compares outside contacts by exact address, regardless of name or order', () => {
  const fenced = (...emails: string[]) => ({
    ...live,
    grant_ceiling: {
      ...live.grant_ceiling,
      fence: {
        family: [],
        outsideContacts: emails.map((email, i) => ({ name: `Office ${i}`, email })),
      },
    },
  });
  const first = 'one@example.com';
  const second = 'two@example.com';
  expect(jobPowerChanges(fenced(first), fenced(first, second))).toMatchObject([{ code: 'fence' }]);
  expect(addsJobPower(fenced(first, second), fenced(second, first))).toBe(false);
  expect(addsJobPower(fenced(first, second), fenced(second))).toBe(false);
  expect(addsJobPower(fenced(first), fenced())).toBe(false);
  expect(addsJobPower(fenced(first), fenced(second))).toBe(true);
});

it('follows a linked voice agent to its next version, but not to another agent', () => {
  const calls = { agentId: 'voice', numberId: 'line', voiceVersionId: 'first' };
  const before = { ...live, grant_ceiling: { ...live.grant_ceiling, calls } };
  const change = (next: Partial<typeof calls>) =>
    jobPowerChanges(before, {
      ...before,
      grant_ceiling: { ...before.grant_ceiling, calls: { ...calls, ...next } },
    });
  expect(change({ voiceVersionId: 'second' })).toEqual([]);
  expect(change({ agentId: 'other' })).toMatchObject([{ code: 'calls' }]);
});

it('needs a decision to link to another page, but not to drop one', () => {
  const linking = (...pages: string[]) => ({
    ...live,
    grant_ceiling: { ...live.grant_ceiling, pages },
  });
  expect(jobPowerChanges(linking('quote'), linking('quote', 'intake'))).toMatchObject([
    { code: 'pages' },
  ]);
  expect(jobPowerChanges(linking('quote', 'intake'), linking('intake'))).toEqual([]);
});

it('requires review for a first send or call, workspace tools, and non-record shared authority', () => {
  const grant = live.grant_ceiling;
  const make = (extra: Partial<JobVersion['grant_ceiling']>): JobVersion => ({
    ...live,
    grant_ceiling: { ...grant, ...extra },
  });
  expect(recordOnlyJob(live)).toBe(true);
  expect(directOneOff(live)).toBe(true);
  const calls = make({ calls: { agentId: 'voice', numberId: 'number' } });
  const messages = make({ messages: { numberId: 'number', templates: ['template'] } });
  const pages = make({ pages: ['quote'] });
  for (const version of [calls, messages, pages]) {
    expect(directOneOff(version)).toBe(false);
    expect(recordOnlyJob(version)).toBe(false);
  }
  const tool = {
    operation: 'lookup',
    functionId: 'lookup',
    effectClass: 'read' as const,
    inputDigest: 'input',
    outputDigest: 'output',
    registrationId: 'tool',
    connection: 'member' as const,
    model: false,
  };
  expect(directOneOff(make({ tools: [tool] }))).toBe(true);
  expect(recordOnlyJob(make({ tools: [tool] }))).toBe(false);
  expect(directOneOff(make({ tools: [{ ...tool, connection: 'workspace' }] }))).toBe(false);
  expect(directOneOff(make({ tools: [{ ...tool, effectClass: 'send' }] }))).toBe(false);
  expect(
    recordOnlyJob(make({ records: [{ operation: 'records.upsert', objectTypeId: 'patient' }] })),
  ).toBe(false);
});
