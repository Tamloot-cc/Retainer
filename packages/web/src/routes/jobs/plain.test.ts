import type {
  JobActionView,
  JobGrantCeiling,
  JobPlanVersion,
  JobRecordFilter,
  JobState,
  JobTriggerSource,
  SchemaDescription,
} from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { isolate } from '../../locales/format.js';
import { createUiI18n } from '../../locales/i18n.js';
import {
  actionErrorText,
  actionText,
  calendarText,
  changedRows,
  continuesText,
  dayText,
  didText,
  dryRunText,
  endedJobText,
  focusWords,
  inputQuestions,
  jobErrorLabel,
  jobObjects,
  liveJobText,
  messageLines,
  paceText,
  perJobLimitsText,
  planFacts,
  planFocus,
  powerText,
  questionParts,
  recordsText,
  scheduleText,
  sendNoun,
  startText,
  stopsWhenText,
  triggerText,
  turnOnText,
  usageText,
  versionChangeText,
  versionLine,
  versionOrigin,
  versionRows,
  weekdayText,
  whenText,
  wokeText,
} from './plain.js';

describe('scheduleText', () => {
  it.each([
    ['0 9 * * 0-4', 'Sun–Thu at 9:00'],
    ['0 9 * * SUN-THU', 'Sun–Thu at 9:00'],
    ['0 9 * * *', 'Every day at 9:00'],
    ['0 9 * * 0-6', 'Every day at 9:00'],
    ['30 8 * * 1-5', 'Mon–Fri at 8:30'],
    ['0 9 * * 1,3', 'Mon, Wed at 9:00'],
    ['0 9 * * 5,6,0', 'Sun, Fri, Sat at 9:00'],
    ['0 9 * * 7', 'Sun at 9:00'],
    ['0 9,14 * * *', 'Every day at 9:00 and 14:00'],
    ['0 9 1 * *', 'On day 1 of each month at 9:00'],
    ['0 9 1,15 * *', 'On days 1 and 15 of each month at 9:00'],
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

describe('sendNoun', () => {
  const tool = (operation: string, effectClass: 'read' | 'write' | 'send') =>
    ({
      operation,
      effectClass,
      role: operation === 'gmail_send_email' ? 'email_send' : null,
    }) as Parameters<typeof sendNoun>[0]['tools'][number];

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

describe('startText and triggerText', () => {
  it('reads a sweep as who gets a job, how many at a time and who is left out', () => {
    const source: JobTriggerSource & { kind: 'schedule' } = {
      kind: 'schedule',
      cron: '0 9 * * 0-4',
      records: {
        objectTypeId: TASK,
        filter: { f3: { in: ['xray', 'dentist', 'hygienist'] } },
        focusField: 'f4',
        reenter: { afterDays: 30 },
        maxStarts: 50,
      },
    };
    expect(startText(source, objects)).toEqual({
      title: 'Every Sun–Thu at 9:00',
      text: 'Starts a job for each patient with a task where Kind is any of X-ray, Dentist or Hygienist. Up to 50 at a time; never twice for the same patient within 30 days.',
    });
    expect(
      startText({ ...source, records: { objectTypeId: PATIENT, reenter: 'always' } }, objects).text,
    ).toBe(
      'Starts a job for each patient. Up to 100 at a time; again for the same patient once the last job ends.',
    );
  });

  it('reads a plain schedule, an event start and a field entering a value', () => {
    expect(triggerText({ kind: 'schedule', cron: '0 8 * * 1' }, objects)).toBe(
      'Every Mon at 8:00 · Starts one job each time.',
    );
    expect(
      triggerText(
        {
          kind: 'record_event',
          objectTypeId: EMAIL,
          focus: { objectTypeId: PATIENT, filter: { f2: 'consulted' } },
        },
        objects,
      ),
    ).toBe(
      'A new conversation · When a patient where Status is Consulted has a new conversation, it joins their job or starts one.',
    );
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
    ).toBe('Patient Status becomes In treatment · Wakes the patient’s job.');
    expect(
      triggerText({ kind: 'record_change', objectTypeId: PATIENT, operation: 'create' }, objects),
    ).toBe('A new patient · Starts a job for the patient.');
    const changed = { kind: 'record_change', objectTypeId: PATIENT, operation: 'update' } as const;
    expect(triggerText(changed, objects, 'start', 'occurrence')).toBe(
      'A patient changes · Starts a new job each time, even while the patient has one.',
    );
  });

  it('never shows field keys or option values', () => {
    expect(
      triggerText(
        { kind: 'record_change', objectTypeId: 'gone', operation: 'create', filter: { f9: 1 } },
        objects,
      ),
    ).toBe(
      'A new record · Starts a job for the record, if a filter on fields this workspace no longer has.',
    );
  });
});

describe('rules in words', () => {
  it('says when a job stops and how often it writes', () => {
    const stopWhen = (filter: JobRecordFilter) =>
      stopsWhenText({ stopWhen: { objectTypeId: PATIENT, filter } }, objects);
    expect(stopWhen({ f2: 'in_treatment' })).toBe('The patient’s Status is In treatment.');
    expect(stopWhen({ or: [{ f1: true }, { f2: 'in_treatment' }] })).toBe(
      'The patient’s Do not contact is Yes or Status is In treatment.',
    );
    expect(stopsWhenText(null, objects)).toBeNull();
    expect(paceText({ sendGapHours: 72 }, 'email')).toBe(
      'At least 3 days between its own emails. Answers to a reply go out at once.',
    );
    expect(paceText({ sendGapHours: 5 }, null)).toBe(
      'At least 5 hours between its own messages. Answers to a reply go out at once.',
    );
    expect(paceText({}, 'email')).toBeNull();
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
    expect(
      actionText({
        operation: 'gmail_send_email',
        effectClass: 'send',
        tool: { registrationId: 'gmail', role: 'email_send' },
      }),
    ).toBe('Send an email');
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

describe('one job in words', () => {
  const now = new Date('2026-12-18T20:00:00Z');
  const action = (operation: string, extra: object = {}) =>
    ({
      operation,
      effectClass: 'send',
      status: 'done',
      ...(operation === 'gmail_send_email'
        ? { tool: { registrationId: 'gmail', role: 'email_send' } }
        : {}),
      ...extra,
    }) as JobActionView;

  it('lists what a run did once per kind, leaving out reads', () => {
    expect(
      didText([
        action('gmail_send_email'),
        action('gmail_send_email'),
        action('records.patch', { effectClass: 'write' }),
        action('crm_lookup', { effectClass: 'read' }),
        action('whatsapp.send', { status: 'failed', errorCode: 'send_gap' }),
        action('calls.place', { call: { outcome: 'no_answer' } }),
        action('whatsapp.send', { whatsapp: { status: 'failed' } }),
      ]),
    ).toEqual([
      'Sent an email (2 times)',
      'Updated a record',
      'Didn’t send a WhatsApp template: too soon after the last message',
      'Placed a call · No answer',
      'Sent a WhatsApp message · It wasn’t delivered',
    ]);
    expect(didText([action('gmail_send_email', { status: 'unknown' })])).toEqual([
      'May have tried to send an email; it isn’t known whether it went through',
    ]);
  });

  it('shows the booked time in the workspace zone and the email details', () => {
    expect(
      didText(
        [
          action('google_calendar_create_event', {
            tool: { registrationId: 'calendar', role: 'calendar_book' },
            detail: {
              kind: 'calendar_book',
              text: 'x',
              start: '2026-12-20T08:00:00Z',
              end: '2026-12-20T09:00:00Z',
              title: 'Visit',
            },
          }),
          action('gmail_send_email', {
            detail: {
              kind: 'email_send',
              text: 'x',
              to: ['dana@example.test'],
              subject: 'Your visit summary',
            },
          }),
        ],
        [],
        'Asia/Jerusalem',
      ),
    ).toEqual(['Booked Sun 10:00', 'Emailed dana@example.test · Your visit summary']);
  });

  it('does not describe a calendar edit with an unchanged or missing start as a move', () => {
    const from = '2026-12-20T08:00:00Z';
    const move = (to: string | null) =>
      action('google_calendar_update_event', {
        tool: { registrationId: 'calendar', role: 'calendar_move' },
        detail: { kind: 'calendar_move', text: 'x', title: 'Visit', from, to },
      });
    expect(didText([move(null), move(from)], [], 'Asia/Jerusalem')).toEqual([
      'Updated a calendar entry (2 times)',
    ]);
    expect(didText([move('2026-12-20T09:00:00Z')], [], 'Asia/Jerusalem')).toEqual([
      'Moved Sun 10:00 to Sun 11:00',
    ]);
    expect(didText([move('2026-12-20T09:00:00Z')], [])).toEqual(['Moved a calendar entry']);
    const he = createUiI18n('he');
    expect(didText([move('2026-12-20T09:00:00Z')], [], 'Asia/Jerusalem', he)).toEqual([
      'הועבר מ־יום א׳ 10:00 ל־יום א׳ 11:00',
    ]);
    const missingFrom = action('google_calendar_update_event', {
      tool: { registrationId: 'calendar', role: 'calendar_move' },
      detail: {
        kind: 'calendar_move',
        text: 'x',
        title: 'Visit',
        from: null,
        to: '2026-12-20T09:00:00Z',
      },
    });
    expect(didText([missingFrom], [], 'Asia/Jerusalem', he)).toEqual(['הועבר ל־יום א׳ 11:00']);
  });

  it('says when, in words and with a weekday', () => {
    expect(whenText('2026-12-18T17:31:00Z', now, 'UTC')).toBe('Today, 5:31 PM');
    expect(whenText('2026-12-16T17:31:00Z', now, 'UTC')).toBe('Wed, Dec 16, 5:31 PM');
    expect(weekdayText('2026-12-21T09:00:00Z', now, 'UTC')).toBe('Mon, Dec 21');
  });

  it('says what a job used, and when it ends while it is live', () => {
    const job = {
      runsUsed: 2,
      sendCount: 2,
      limits: { maxRuns: 40, maxDays: 45, maxSends: 10 },
      calls: false,
      endedAt: null,
      expiresAt: '2027-01-30T09:00:00Z',
    };
    expect(usageText(job, new Date('2027-01-02T09:00:00Z'), 'UTC')).toBe(
      'Used 2 of 40 runs and 2 of 10 messages. Ends by Jan 30 at the latest.',
    );
    expect(
      usageText({ ...job, limits: { ...job.limits, maxSends: 0 }, endedAt: 'x' }, now, 'UTC'),
    ).toBe('Used 2 of 40 runs.');
  });

  it.each([
    ['Which day?', 'Which day?', null],
    ['Call Dana?\nShe confirmed the X-ray.', 'Call Dana?', 'She confirmed the X-ray.'],
    ['Dana hasn’t answered. Should I call her?', 'Should I call her?', 'Dana hasn’t answered.'],
    ['Should I call? She confirmed.', 'Should I call?', 'She confirmed.'],
    ['Tell me the day. Thanks.', 'Tell me the day. Thanks.', null],
  ])('splits the question out of %j', (text, ask, context) => {
    expect(questionParts(text)).toEqual({ ask, context });
  });

  it('says what a dry run would do without naming operations', () => {
    const report = (extra: object) => ({ status: 'passed', problems: [], ...extra }) as never;
    expect(
      dryRunText(
        report({
          evidence: {
            operations: [
              { operation: 'records.get', disposition: 'sample_read' },
              { operation: 'gmail_send_email', disposition: 'requires_live_result' },
            ],
          },
        }),
        [{ operation: 'gmail_send_email', role: 'email_send', label: 'Send Gmail messages' }],
      ),
    ).toBe('Would send an email. Nothing was sent.');
    expect(dryRunText(report({ evidence: { operations: [], ending: 'finish' } }))).toBe(
      'Ran without sending or changing anything. Then it would finish. Nothing was sent.',
    );
    expect(dryRunText(report({ status: 'queued', evidence: null }))).toBe('Trying it now…');
    expect(dryRunText(report({ status: 'failed', problems: ['No main.'] }))).toBe(
      'It didn’t work: Ask the agent to review the dry run and correct the draft.',
    );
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
      live: { running: 0, waiting: 4, needs_you: 0 },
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
      'Waits 4 days between messages instead of 3 days. Applies to the 4 patients in progress at their next look.',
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
    const he = createUiI18n('he');
    const draft = {
      ...version,
      goal: 'New goal',
      completionCriteria: 'New criteria',
      limits: { ...version.limits, maxSends: 50, maxRuns: 151 },
    };
    expect(versionChangeText(version, draft, { ...words, live: 0 }, he)).toContain(
      'ועוד 2 שינויים.',
    );
    expect(
      versionChangeText(version, { ...draft, goal: version.goal }, { ...words, live: 0 }, he),
    ).toContain('ועוד שינוי אחד.');
    // The order grants were stored in is no change.
    const read = { operation: 'records.get' as const, objectTypeId: PATIENT };
    const find = { operation: 'records.query' as const, objectTypeId: TASK };
    const grant = { ...version.grantCeiling, records: [read, find] };
    expect(
      versionChangeText(
        { ...version, grantCeiling: grant },
        { ...version, grantCeiling: { ...grant, records: [find, read] } },
        { ...words, live: 0 },
      ),
    ).toBe('Changes its settings.');
    const still = { ...words, live: 0 };
    const coded = { ...version, source: 'a' };
    expect(versionChangeText(coded, { ...coded, source: 'b' }, still)).toBe(
      'Changes its steps, which the plan code shows.',
    );
    expect(versionChangeText(coded, { ...coded, description: 'New' }, still)).toBe(
      'Changes its description.',
    );
    expect(versionChangeText(coded, coded, { ...still, startRules: true })).toBe('');
    expect(versionChangeText(version, { ...version }, { ...words, live: 1 })).toBe(
      'Changes its settings. Applies to the 1 patient in progress at its next look.',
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
      ({
        operation,
        effectClass,
        role:
          (
            {
              google_calendar_create_event: 'calendar_book',
              google_calendar_update_event: 'calendar_move',
              google_calendar_cancel_event: 'calendar_cancel',
              gmail_send_email: 'email_send',
            } as Record<string, string>
          )[operation] ?? null,
      }) as JobGrantCeiling['tools'][number];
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
    for (const operation of ['gmail_send_email', 'inbox_send_email']) {
      const lines = messageLines(
        {
          ...grant,
          tools: [tool(operation)],
          fence: {
            family: ['parent'],
            outsideContacts: [{ name: 'Example Imaging', email: 'scans@example.com' }],
          },
        },
        [],
        patients,
      );
      expect(lines).toContain(
        'Approved for email only: \u2068Example Imaging\u2069 (\u2068scans@example.com\u2069)',
      );
      expect(lines).toContain(
        'Sends 2 approved WhatsApp templates, only to the patient and their family',
      );
      expect(lines.join(' ')).not.toContain('Emails only');
    }
    expect(calendarText(grant, 'Maya Chen')).toBe(
      'Books and moves appointments in Maya Chen’s calendar',
    );
    expect(calendarText({ tools: [], calendar: true }, undefined)).toBe(
      'Checks free and busy times in the calendar',
    );
    expect(calendarText({ tools: [] }, undefined)).toBeNull();
    expect(calendarText({ tools: [tool('calendar_sync')] }, undefined)).toBeNull();
    expect(messageLines({ tools: [tool('calendar_sync')] })).toEqual(['calendar_sync']);
    expect(calendarText({ tools: [tool('google_calendar_cancel_event')] }, undefined)).toBe(
      'Cancels appointments in the calendar',
    );
    expect(recordsText(grant, objects, patients)).toBe(
      'Reads patients and searches tasks. Updates patients and saves facts about them. Only the patient and their family.',
    );
    expect(perJobLimitsText(version.limits, 'message', patients)).toBe(
      'Per patient: up to 40 messages, 150 runs and 180 days. Each run up to 10 minutes.',
    );
    expect(
      messageLines({ ...grant, tools: [tool('gmail_send_email')] }, [], patients, [
        {
          kind: 'whatsapp_sender',
          numberId: 'n',
          number: '+1',
          agentName: 'Front desk',
          text: 'x',
        },
        {
          kind: 'whatsapp_template',
          templateId: 'a',
          name: 'visit',
          language: 'en',
          body: 'See you soon',
          variables: [],
          buttons: [],
          text: 'x',
        },
        {
          kind: 'whatsapp_template',
          templateId: 'b',
          name: 'recall',
          language: 'en',
          body: 'Time for a check-up',
          variables: [],
          buttons: [],
          text: 'x',
        },
      ]),
    ).toEqual([
      'Emails only the patient and their family',
      'Sends WhatsApp messages from +1 (Front desk), only to the patient and their family',
      'visit (en)\nSee you soon',
      'recall (en)\nTime for a check-up',
    ]);
    expect(versionLine(version, now, 'UTC')).toBe(
      `Version 11, approved yesterday by ${isolate('Maya Chen')}`,
    );
    expect(versionOrigin(version, now, 'UTC', createUiI18n('he'))).toBe(
      `אושרה אתמול על ידי ${isolate('Maya Chen')}`,
    );
    const waiting = { ...version, approvedBy: null, approvedAt: null };
    expect(versionLine(waiting, now)).toBe('Version 11, not approved yet');
    const prepared = {
      ...waiting,
      createdAt: '2026-12-18T07:00:00Z',
      createdBy: { type: 'agent' as const, name: null },
    };
    expect(versionLine(prepared, now, 'UTC')).toBe('Version 11, prepared by the agent today');
    expect(versionOrigin(prepared, now, 'UTC')).toBe('proposed by the agent today');
  });

  it('names the pages a version may link to', () => {
    const page = (title: string | null) => ({
      kind: 'page' as const,
      pageId: 'p',
      title,
      text: 'x',
    });
    const lines = (access: ReturnType<typeof page>[], locale: 'en' | 'he') =>
      versionRows(
        { ...version, access },
        { objects, tools: [], focus: patients },
        createUiI18n(locale),
      ).find(({ key }) => key === 'pages')?.lines;
    expect(lines([page('Quote'), page(null)], 'en')).toEqual([
      `Makes links to the page ${isolate('Quote')}`,
      'Makes links to a removed page',
    ]);
    expect(lines([page('Quote')], 'he')).toEqual([`יוצר קישורים לדף ${isolate('Quote')}`]);
    expect(lines([], 'en')).toBeUndefined();
  });

  it('marks the rows a version changes, with what each was', () => {
    const rows = (extra: Partial<JobPlanVersion>) =>
      versionRows({ ...version, ...extra }, { objects, tools: [], focus: patients });
    const changed = changedRows(
      rows({}),
      rows({
        rules: { sendGapHours: 96, stopWhen: { objectTypeId: PATIENT, filter: { f1: true } } },
      }),
    );
    expect([...changed]).toEqual([
      ['stops', { label: 'Stops when', group: 'does', was: 'nothing' }],
      ['pace', { label: 'Pace', group: 'does', was: '3 days' }],
    ]);
    expect(changedRows(rows({}), rows({})).size).toBe(0);
    expect(rows({}).map(({ label }) => label)).toEqual([
      'Goal',
      'Done when',
      'Pace',
      'Acts for',
      'Messages',
      'Records',
      'Limits',
    ]);
  });

  it('says what turning it on starts, and from whose account', () => {
    const grant = {
      tools: [{ operation: 'gmail_send_email', role: 'email_send', effectClass: 'send' }],
    } as never;
    expect(
      turnOnText({
        starts: [{ source: { kind: 'schedule', cron: '0 9 * * 0-4' } }],
        grant,
        focus: patients,
        member: 'Maya Chen',
      }),
    ).toBe('It starts Sun–Thu at 9:00 and emails patients from Maya Chen’s account.');
    expect(
      turnOnText({
        starts: [{ source: { kind: 'schedule', cron: '0 9 * * 0-4' } }],
        grant: { tools: [] },
        focus: patients,
        member: 'Maya Chen',
      }),
    ).toBe('It starts Sun–Thu at 9:00 and acts for Maya Chen.');
    expect(turnOnText({ starts: [], grant: { tools: [] }, focus: patients, member: null })).toBe(
      'It starts by hand.',
    );
  });

  it('says why each job waits, when it continues and how it ended', () => {
    const timer = { at: '2026-12-19T09:00:00Z', reason: 'No answer to the first reminder' };
    const live = { state: 'waiting' as const, error: null, timer };
    expect(liveJobText(live, now)).toBe('No answer to the first reminder');
    expect(continuesText(live, true, now, 'UTC')).toBe('Continues tomorrow');
    expect(continuesText(live, false, now, 'UTC')).toBeNull();
    const error = {
      code: 'run_failed',
      since: '2026-12-18T08:00:00Z',
      failedRuns: 1,
      nextTryAt: '2026-12-19T09:00:00Z',
    };
    const failing = { ...live, error };
    const text = (
      extra: Partial<typeof error> | { nextTryAt: null },
      state: JobState = 'waiting',
    ) => liveJobText({ ...live, state, error: { ...error, ...extra } }, now, 'UTC');
    expect(text({})).toBe('Its last run failed today, 8:00 AM. It tries again tomorrow, 9:00 AM.');
    expect(text({ failedRuns: 3, code: 'invalid_job_artifact' })).toBe(
      'Its last 3 runs failed, since today, 8:00 AM. Its plan needs a new approved version. It tries again tomorrow, 9:00 AM.',
    );
    expect(text({ nextTryAt: null }, 'running')).toBe(
      'Its last run failed today, 8:00 AM. It is trying again now.',
    );
    // A paused plan holds the next try, and a due one waits for its turn.
    expect(text({ nextTryAt: null })).toBe('Its last run failed today, 8:00 AM.');
    expect(text({ nextTryAt: error.since })).toBe('Its last run failed today, 8:00 AM.');
    // Lost access says so, not that runs failed.
    expect(text({ code: 'job_authority_lost', failedRuns: 0 })).toBe(
      'It lost access to an account or record it needs, since today, 8:00 AM. It continues once access is back.',
    );
    expect(jobErrorLabel(error)).toBe('Last run failed');
    expect(jobErrorLabel({ code: 'job_authority_lost' })).toBe('Lost access');
    // A change nobody approved is not lost access, and earlier failures are not its news.
    expect(text({ code: 'job_version_refused', failedRuns: 4 })).toBe(
      'Its automation was changed, and the person it works for hasn’t approved the change. It continues once they publish a version.',
    );
    expect(jobErrorLabel({ code: 'job_version_refused' })).toBe('Change not approved');
    expect(jobErrorLabel(error, createUiI18n('he'))).toBe('ההרצה האחרונה נכשלה');
    expect(continuesText(failing, true, now)).toBeNull();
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
    ).toEqual({ reason: 'All tasks are done', verb: 'Finished', when: 'Finished today' });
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
    ).toEqual({
      reason: 'Matched a rule that stops the automation',
      verb: 'Stopped',
      when: 'Stopped Dec 3',
    });
    expect(
      endedJobText(
        { state: 'expired', stateReason: null, outcome: null, endedAt: now.toISOString() },
        now,
        'UTC',
        createUiI18n('he'),
      ),
    ).toMatchObject({ verb: 'פג תוקף', when: 'פג תוקף היום' });
  });
});

it('words a raised limit with its data in English and Hebrew', () => {
  const change = {
    code: 'limit' as const,
    key: 'maxSends' as const,
    before: 40,
    after: 60,
    text: 'x',
  };
  expect(powerText(change)).toBe('Raises the limit from 40 to 60 sends');
  expect(powerText(change, createUiI18n('he'))).toBe('מעלה את המגבלה מ-40 ל-60 שליחות');
});
