import type { JobGrantCeiling, JobPlanVersion, SchemaDescription } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import {
  actionErrorText,
  actionText,
  calendarText,
  continuesText,
  dayText,
  endedJobText,
  focusWords,
  inputQuestions,
  jobObjects,
  limitsText,
  liveJobText,
  messageLines,
  perJobLimitsText,
  planFacts,
  planFocus,
  recordsText,
  reenterText,
  rulesText,
  scheduleText,
  sendNoun,
  stopEarlyText,
  triggerText,
  versionChangeText,
  versionLine,
  wokeText,
} from './plain.js';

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
    expect(scheduleText(cron)).toBe('On a custom schedule');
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
    const calls = { agentId: 'agent', numberId: 'number' };
    expect(sendNoun({ tools: [tool('calendar_list', 'read')], calls })).toBe('call');
    expect(sendNoun({ tools: [tool('gmail_send_email', 'send')], calls })).toBe('message or call');
  });
});

const PATIENT = 'patient-type';
const TASK = 'task-type';
const EMAIL = 'email-type';
const field = (name: string, label: string, type: string, options?: [string, string][]) => ({
  name,
  label,
  type,
  settings: {
    ...(options ? { options: options.map(([value, label]) => ({ value, label })) } : {}),
    ...(type === 'relation' ? { targetObject: 'person' } : {}),
  },
});
const objects = jobObjects(
  {
    objects: [
      {
        id: PATIENT,
        name: 'person',
        event: false,
        fields: [
          { key: 'f1', name: 'doNotContact', type: 'boolean' },
          { key: 'f2', name: 'patientStatus', type: 'select' },
        ],
      },
      {
        id: TASK,
        name: 'task',
        event: false,
        fields: [
          { key: 'f3', name: 'kind', type: 'select' },
          { key: 'f4', name: 'person', type: 'relation' },
        ],
      },
      { id: EMAIL, name: 'conversation', event: true, fields: [] },
    ],
  },
  {
    objects: [
      {
        nameSingular: 'person',
        labelSingular: 'Patient',
        labelPlural: 'Patients',
        fields: [
          field('doNotContact', 'Do not contact', 'boolean'),
          field('patientStatus', 'Status', 'select', [
            ['consulted', 'Consulted'],
            ['in_treatment', 'In treatment'],
          ]),
        ],
      },
      {
        nameSingular: 'task',
        labelSingular: 'Task',
        labelPlural: 'Tasks',
        fields: [
          field('kind', 'Kind', 'select', [
            ['xray', 'X-ray'],
            ['dentist', 'Dentist'],
            ['hygienist', 'Hygienist'],
          ]),
          field('person', 'Patient', 'relation'),
        ],
      },
      { nameSingular: 'conversation', labelSingular: 'Conversation', fields: [] },
    ],
  } as unknown as SchemaDescription,
);

describe('triggerText', () => {
  it('reads a sweep as "for each … that matches", with re-entry and the start cap', () => {
    expect(
      triggerText(
        {
          kind: 'schedule',
          cron: '0 9 * * 0-4',
          records: {
            objectTypeId: TASK,
            filter: { f3: { in: ['xray', 'dentist', 'hygienist'] } },
            focusField: 'f4',
            reenter: { afterDays: 30 },
            maxStarts: 50,
          },
        },
        objects,
      ),
    ).toEqual([
      'Sun–Thu at 09:00, for each task that matches: Kind is any of X-ray, Dentist or Hygienist: one job for the task’s patient.',
      'It skips a patient that already has a live job.',
      'A patient can get a new job 30 days after the last one ended.',
      'At most 50 new jobs each time.',
    ]);
  });

  it('reads a plain schedule, an event start and a field entering a value', () => {
    expect(triggerText({ kind: 'schedule', cron: '0 8 * * 1' }, objects)).toEqual([
      'Mon at 08:00: starts one job each time.',
    ]);
    expect(
      triggerText(
        {
          kind: 'record_event',
          objectTypeId: EMAIL,
          focus: { objectTypeId: PATIENT, filter: { f2: 'consulted' } },
        },
        objects,
      ),
    ).toEqual([
      'A new conversation about a patient that matches: Status is Consulted, joins the patient’s live job, or starts one.',
    ]);
    expect(
      triggerText(
        {
          kind: 'record_change',
          objectTypeId: PATIENT,
          operation: 'update',
          fieldKey: 'f2',
          enteredValue: 'in_treatment',
        },
        objects,
        'wake',
      ),
    ).toEqual(['When a patient’s Status becomes In treatment: it wakes the patient’s live job.']);
    expect(
      triggerText({ kind: 'record_change', objectTypeId: PATIENT, operation: 'create' }, objects),
    ).toEqual(['When a patient is created: one job for the patient.']);
    const changed = { kind: 'record_change', objectTypeId: PATIENT, operation: 'update' } as const;
    expect(triggerText(changed, objects, 'start', 'record')).toEqual([
      'When a patient changes: one job for the patient.',
    ]);
    expect(triggerText(changed, objects, 'start', 'occurrence')).toEqual([
      'When a patient changes: a new job each time, even while the patient has one.',
    ]);
  });

  it('never shows field keys or option values', () => {
    const text = triggerText(
      { kind: 'record_change', objectTypeId: 'gone', operation: 'create', filter: { f9: 1 } },
      objects,
    ).join(' ');
    expect(text).toBe(
      'When a record is created and matches: a filter on fields this workspace no longer has: one job for the record.',
    );
  });
});

describe('rules and re-entry', () => {
  it('says the stop rule and the send gap', () => {
    expect(
      rulesText(
        {
          stopWhen: {
            objectTypeId: PATIENT,
            filter: { or: [{ f1: true }, { f2: 'in_treatment' }] },
          },
          sendGapHours: 72,
        },
        objects,
        'email',
      ),
    ).toEqual([
      'A job stops, and none starts, when its patient matches: Do not contact is Yes or Status is In treatment.',
      'At least 3 days between emails it sends on its own. An answer to a reply goes out at once.',
    ]);
    expect(rulesText({ sendGapHours: 5 }, objects)).toEqual([
      'At least 5 hours between messages it sends on its own. An answer to a reply goes out at once.',
    ]);
    expect(rulesText(null, objects)).toEqual([]);
  });

  it.each([
    ['never', 'A lead gets one job from this plan, never a second.'],
    ['always', 'A lead can get a new job any time after the last one ends.'],
    [{ afterDays: 1 }, 'A lead can get a new job 1 day after the last one ended.'],
  ] as const)('reads re-entry %j', (reenter, text) => {
    expect(reenterText(reenter, 'lead')).toBe(text);
  });
});

describe('runs and actions in words', () => {
  it('says what woke a run', () => {
    expect(wokeText([{ kind: 'start', source: 'schedule' }], { sweep: true })).toBe(
      'Started because the record matched',
    );
    expect(wokeText([{ kind: 'start', source: 'schedule' }])).toBe('Started on schedule');
    expect(
      wokeText([
        { kind: 'timer', source: null },
        { kind: 'reply', source: null },
      ]),
    ).toBe('Its next look came due and a reply arrived');
    expect(wokeText([])).toBe('');
  });

  it('says what an action did and why it was refused', () => {
    expect(actionText({ operation: 'gmail_send_email', effectClass: 'send' })).toBe(
      'Send an email',
    );
    expect(
      actionText({ operation: 'crm_lookup', effectClass: 'read' }, [
        { operation: 'crm_lookup', label: 'Look up the CRM' },
      ]),
    ).toBe('Look up the CRM');
    expect(actionText({ operation: 'other_tool', effectClass: 'write' })).toBe('Make a change');
    expect(actionErrorText('send_gap')).toBe('Not sent: too soon after the last message');
    expect(actionErrorText('stop_rule')).toBe('Not sent: the record matches the stop rule');
    expect(actionErrorText('provider_500')).toBe('It failed');
    expect(actionErrorText(null)).toBeNull();
  });
});

describe('the one-automation page in words', () => {
  const patients = focusWords(objects, PATIENT);
  const now = new Date('2026-12-18T10:00:00Z');
  const version = {
    id: 'v1',
    planId: 'plan',
    number: 11,
    name: 'Follow-up after a visit',
    description: null,
    goal: 'Look after each patient until treatment is booked.',
    completionCriteria: 'Treatment is booked.',
    inputSchema: {},
    grantCeiling: { records: [], tools: [], model: false },
    limits: { maxRuns: 150, maxDays: 180, maxSends: 40, runSeconds: 600 },
    rules: { sendGapHours: 72 },
    intentSteps: {},
    validation: { status: 'valid' as const },
    permissions: [],
    access: [],
    approvalDigest: 'd',
    approvedAt: '2026-12-17T13:53:14Z',
    approvedBy: 'Maya Chen',
    withdrawnAt: null,
  } satisfies JobPlanVersion;

  it('finds the object a plan works on: record action, trigger focus, then stop rule', () => {
    const sweep = {
      kind: 'schedule',
      cron: '0 9 * * *',
      records: { objectTypeId: TASK, focusField: 'f4', reenter: 'never' },
    } as const;
    expect(planFocus(undefined, [{ source: sweep }], objects)).toBe(PATIENT);
    expect(
      planFocus(
        { rules: { stopWhen: { objectTypeId: PATIENT, filter: {} } } },
        [{ source: { kind: 'record_event', objectTypeId: EMAIL } }],
        objects,
      ),
    ).toBe(PATIENT);
    expect(planFocus({ recordAction: { objectTypeId: TASK, label: 'x' } }, [], objects)).toBe(TASK);
    expect(focusWords(objects, undefined)).toEqual({
      one: 'record',
      many: 'records',
      title: 'Records',
    });
    expect(patients).toEqual({ one: 'patient', many: 'patients', title: 'Patients' });
  });

  it('says the days around today in words, in a time zone', () => {
    const zone = 'Asia/Jerusalem';
    expect(dayText('2026-12-18T22:30:00Z', now, zone)).toBe('tomorrow');
    expect(dayText('2026-12-18T07:00:00Z', now, zone)).toBe('today');
    expect(dayText('2026-12-17T07:00:00Z', now, zone)).toBe('yesterday');
    expect(dayText('2026-12-03T07:00:00Z', now, zone)).toBe('Dec 3');
    expect(dayText('2025-12-03T07:00:00Z', now, zone)).toBe('Dec 3, 2025');
  });

  it('gives an active plan its last send and a paused one what it holds', () => {
    const stats = {
      live: { running: 0, waiting: 3, needs_you: 0, stuck: 1 },
      sendsLast30Days: 8,
      lastSendAt: '2026-12-18T07:12:00Z',
    };
    const base = { stats, focus: patients, now, timeZone: 'UTC' };
    expect(planFacts({ ...base, status: 'active', noun: 'email' })).toEqual([
      'Last email today at 7:12 AM',
      '8 emails in the last 30 days',
    ]);
    expect(planFacts({ ...base, status: 'paused', noun: 'email' })).toEqual([
      'No emails go out',
      '4 patients on hold',
    ]);
    expect(
      planFacts({
        ...base,
        status: 'active',
        noun: 'message or call',
        stats: { ...stats, sendsLast30Days: 0, lastSendAt: '2026-11-02T07:12:00Z' },
      }),
    ).toEqual(['Last message or call Nov 2', 'No messages or calls in the last 30 days']);
    expect(planFacts({ ...base, status: 'active', noun: null })).toEqual([
      '4 patients in progress',
    ]);
    expect(planFacts({ ...base, status: 'active', noun: 'email', stats: undefined })).toEqual([]);
  });

  it('says what a waiting version changes, at most two things, and whom it applies to', () => {
    const words = { noun: 'message', focus: patients, live: 4 };
    expect(versionChangeText(version, { ...version, rules: { sendGapHours: 96 } }, words)).toBe(
      'Waits 4 days between messages instead of 3 days. Applies to 4 patients in progress.',
    );
    expect(
      versionChangeText(
        version,
        {
          ...version,
          goal: 'New',
          completionCriteria: 'New',
          limits: { ...version.limits, maxSends: 50 },
        },
        { ...words, live: 0 },
      ),
    ).toBe(
      'Allows up to 50 messages per patient instead of 40. Changes when it is done. And 1 more change.',
    );
    expect(versionChangeText(version, { ...version }, { ...words, live: 1 })).toBe(
      'Changes how it works. Applies to 1 patient in progress.',
    );
  });

  it('reads what a plan asks for each record from its input schema', () => {
    expect(
      inputQuestions({
        type: 'object',
        properties: {
          guidance: { type: 'string', description: 'anything to keep in mind' },
          whatsAppConsent: { type: 'boolean' },
          checkIn: { type: 'string', title: 'A check-in date' },
        },
      }),
    ).toEqual(['Anything to keep in mind', 'Whats app consent', 'A check-in date']);
    expect(inputQuestions({})).toEqual([]);
    expect(inputQuestions(null)).toEqual([]);
  });

  it('says what a plan can do: messages, calendar, records, limits and its stop rule', () => {
    const tool = (operation: string, effectClass: 'send' | 'write' = 'send') =>
      ({ operation, effectClass }) as JobGrantCeiling['tools'][number];
    const grant: JobGrantCeiling = {
      records: [
        { operation: 'records.get', objectTypeId: PATIENT },
        { operation: 'records.query', objectTypeId: TASK },
        { operation: 'records.patch', objectTypeId: PATIENT },
        { operation: 'records.remember', objectTypeId: PATIENT },
      ],
      tools: [
        tool('inbox_send_email'),
        tool('google_calendar_create_event'),
        tool('google_calendar_update_event'),
      ],
      model: true,
      fence: { family: ['parent'] },
      messages: { numberId: 'n', templates: ['a', 'b'] },
    };
    expect(
      messageLines(grant, [{ operation: 'inbox_send_email', label: 'sends email from the inbox' }]),
    ).toEqual(['Sends email from the inbox', 'Sends 2 approved WhatsApp templates']);
    expect(messageLines({ tools: [] })).toEqual([]);
    expect(calendarText(grant, 'Maya Chen')).toBe(
      'Books and moves appointments in Maya Chen’s calendar',
    );
    expect(calendarText({ tools: [], calendar: true }, undefined)).toBe(
      'Checks free and busy times in the calendar',
    );
    expect(calendarText({ tools: [] }, undefined)).toBeNull();
    expect(recordsText(grant, objects, patients)).toBe(
      'Reads patients and tasks. Updates patients, and saves facts. Only the patient and their family.',
    );
    expect(perJobLimitsText(version.limits, version.rules, 'message', patients)).toBe(
      'Per patient: up to 40 messages, 150 runs and 180 days. Each run up to 10 minutes. At least 3 days between messages it starts itself.',
    );
    expect(
      stopEarlyText({ stopWhen: { objectTypeId: PATIENT, filter: { f2: 'consulted' } } }, objects),
    ).toBe('Stops early if the patient matches: Status is Consulted');
    expect(stopEarlyText(undefined, objects)).toBeNull();
    expect(versionLine(version, now, 'UTC')).toBe('Version 11, approved yesterday by Maya Chen');
    expect(versionLine({ ...version, approvedBy: null, approvedAt: null }, now)).toBe(
      'Version 11, not approved yet',
    );
  });

  it('says why each job waits, when it continues and how it ended', () => {
    const timer = { at: '2026-12-19T09:00:00Z', reason: 'No answer to the first reminder' };
    const live = { state: 'waiting' as const, stateReason: null, timer };
    expect(liveJobText(live, true)).toBe('No answer to the first reminder');
    expect(continuesText(live, true, now, 'UTC')).toBe('Continues tomorrow');
    expect(continuesText(live, false, now, 'UTC')).toBeNull();
    const stuck = { state: 'stuck' as const, stateReason: 'run_failed', timer };
    expect(liveJobText(stuck, true)).toBe(
      'Two runs failed in a row. Retry once the cause is fixed.',
    );
    expect(liveJobText(stuck, false)).toBe('Two runs failed in a row.');
    // A job stuck because it lost access says so, not that runs failed.
    expect(liveJobText({ ...stuck, stateReason: 'job_authority_lost' }, true)).toBe(
      'It lost access to an account or record it needs.',
    );
    expect(continuesText(stuck, true, now)).toBeNull();
    expect(
      endedJobText(
        {
          state: 'done',
          stateReason: null,
          outcome: 'All tasks are done',
          endedAt: now.toISOString(),
        },
        now,
        'UTC',
      ),
    ).toEqual({ reason: 'All tasks are done', when: 'Finished today' });
    expect(
      endedJobText(
        {
          state: 'stopped',
          stateReason: 'stop_rule',
          outcome: null,
          endedAt: '2026-12-03T10:00:00Z',
        },
        now,
        'UTC',
      ),
    ).toEqual({ reason: 'Matched a rule that stops the automation', when: 'Stopped Dec 3' });
  });
});
