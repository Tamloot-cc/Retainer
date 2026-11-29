import { describe, expect, it } from 'vitest';
import {
  describeCron,
  describeFilter,
  isReservedRoutineName,
  routineFacts,
  routineFactsStart,
  routineManifestSchema,
} from './routines.js';

const names = {
  object: (id: string) =>
    id === 'deal'
      ? { singular: 'deal', plural: 'deals', isEvent: false }
      : { singular: 'meeting', plural: 'meetings', isEvent: true },
  field: (_object: string, key: string) =>
    ({ f_stage: 'Stage', f_amount: 'Amount', f_close: 'Close date' })[key] ?? key,
  tool: (name: string) =>
    name === 'send_email' ? { title: 'Send an email', effect: 'send' as const } : undefined,
};

describe('reserved names', () => {
  it('reserve the SDK services and then, which the sandbox never exposes', () => {
    for (const name of ['files', 'events', 'tools', 'ai', 'remember', 'then'])
      expect(isReservedRoutineName(name)).toBe(true);
    expect(isReservedRoutineName('company')).toBe(false);
  });
});

describe('routine facts', () => {
  it("states a manifest's trigger, condition, reach and limits in fixed words", () => {
    const manifest = routineManifestSchema.parse({
      when: {
        kind: 'record',
        object: 'deal',
        on: ['updated'],
        fields: ['f_stage'],
        oncePerRecord: true,
      },
      if: { f_stage: { eq: 'won' }, f_amount: { gt: 100 } },
      expiry: { field: 'f_close' },
      uses: { tools: ['send_email'], model: true },
    });
    expect(routineFacts(manifest, names)).toEqual([
      "Runs when a deal's Stage changes.",
      'Only when the deal matches: Stage is "won" and Amount is greater than 100.',
      'Acts at most once for each deal, ever.',
      "A run stops acting once the deal's Close date has passed, and 24 hours after it starts at the latest.",
      'Calls a model, so the record content its code passes is sent to the model provider.',
      'May call these tools: "Send an email" (acts outside Retainer).',
      'It can send things outside Retainer without anyone reviewing them first.',
      'Writes as an agent: its values never replace what a person or a sync set without review.',
    ]);
  });

  it('describes schedules, buttons and nested filters', () => {
    expect(
      routineFacts(
        routineManifestSchema.parse({
          when: { kind: 'schedule', cron: '0 9 * * 1', object: 'deal' },
          uses: { tools: [], model: false },
        }),
        names,
      ).slice(0, 1),
    ).toEqual([
      "Runs every Monday at 09:00 (the workspace's time zone), once for each deal, up to 200.",
    ]);
    expect(
      routineFacts(
        routineManifestSchema.parse({
          when: { kind: 'manual', object: 'deal', label: 'Send quote' },
          uses: { tools: [], model: false },
        }),
        names,
      )[0],
    ).toContain('presses "Send quote" on a deal');
    expect(
      describeFilter(
        { or: [{ f_stage: { in: ['a', 'b'] } }, { not: { f_amount: { isNull: true } } }] },
        (key) => names.field('deal', key),
      ),
    ).toBe('(Stage is one of ["a","b"] or not (Amount is empty))');
  });

  it('picks the trigger and condition out of the facts', () => {
    const manifest = routineManifestSchema.parse({
      when: { kind: 'record', object: 'deal', on: ['updated'], fields: ['f_stage'] },
      if: { f_stage: { eq: 'Won' } },
      uses: { tools: [], model: false },
    });
    expect(routineFactsStart(manifest, routineFacts(manifest, names))).toEqual([
      { kind: 'Trigger', label: "Runs when a deal's Stage changes." },
      { kind: 'Condition', label: 'Only when the deal matches: Stage is "Won".' },
    ]);
    expect(routineFactsStart(manifest, [])).toBeUndefined();

    const schedule = routineManifestSchema.parse({
      when: { kind: 'schedule', cron: '0 8 * * *' },
      uses: { tools: [], model: false },
    });
    const facts = routineFacts(schedule, names);
    expect(routineFactsStart(schedule, facts)).toEqual([{ kind: 'Trigger', label: facts[0] }]);
  });

  it('refuses manifests outside the grammar', () => {
    expect(
      routineManifestSchema.safeParse({
        when: { kind: 'relative', object: 'deal' },
        uses: { tools: [], model: false },
      }).success,
    ).toBe(false);
    expect(
      routineManifestSchema.safeParse({
        when: { kind: 'record', object: 'deal', on: [] },
        uses: { tools: [], model: false },
      }).success,
    ).toBe(false);
  });
});

describe('describeCron', () => {
  it('says common schedules in words', () => {
    expect(describeCron('0 9 * * 0')).toBe('every Sunday at 09:00');
    expect(describeCron('0 9 * * 7')).toBe('every Sunday at 09:00');
    expect(describeCron('30 8 * * 1-5')).toBe('every weekday (Monday to Friday) at 08:30');
    expect(describeCron('0 17 * * 1,4')).toBe('every Monday and Thursday at 17:00');
    expect(describeCron('0 9 * * 6,0')).toBe('every Saturday and Sunday at 09:00');
    expect(describeCron('15 6 * * *')).toBe('every day at 06:15');
    expect(describeCron('0 9 1 * *')).toBe('on day 1 of every month at 09:00');
    expect(describeCron('*/15 * * * *')).toBe('every 15 minutes');
    expect(describeCron('5 * * * *')).toBe('every hour at 5 minutes past');
    expect(describeCron('0 */6 * * *')).toBe('every 6 hours, at 0 minutes past');
  });

  it('quotes a shape it does not know, rather than guessing', () => {
    expect(describeCron('0 9 1 6 *')).toBe('on the schedule "0 9 1 6 *"');
    expect(describeCron('0 9 1 * 1')).toBe('on the schedule "0 9 1 * 1"');
    expect(describeCron('0 9 * * MON')).toBe('on the schedule "0 9 * * MON"');
    // Not every month has a 29th, 30th or 31st.
    expect(describeCron('0 9 31 * *')).toBe('on the schedule "0 9 31 * *"');
    expect(describeCron('0 9 29 * *')).toBe('on the schedule "0 9 29 * *"');
    expect(describeCron('0 9 28 * *')).toBe('on day 28 of every month at 09:00');
    expect(describeCron('0 9-17 * * *')).toBe('on the schedule "0 9-17 * * *"');
    // A step that doesn't divide the hour or the day is not an even interval:
    // */45 fires at :00 and :45, and */5 hours leaves a 4-hour gap at midnight.
    expect(describeCron('*/45 * * * *')).toBe('on the schedule "*/45 * * * *"');
    expect(describeCron('*/40 * * * *')).toBe('on the schedule "*/40 * * * *"');
    expect(describeCron('0 */5 * * *')).toBe('on the schedule "0 */5 * * *"');
    expect(describeCron('*/20 * * * *')).toBe('every 20 minutes');
    expect(describeCron('0 */8 * * *')).toBe('every 8 hours, at 0 minutes past');
  });
});

describe('enrollment manifests', () => {
  const manifest = {
    when: { kind: 'enrollment', object: 'deal', events: ['meeting'] },
    uses: { tools: ['send_email'], model: false },
  };

  it('shows enrollment limits, member accounts and linked events in approval facts', () => {
    const parsed = routineManifestSchema.parse({
      ...manifest,
      if: { f_stage: { eq: 'won' } },
      limits: { tools: { send_email: { max: 6, gapHours: 24 } } },
    });
    const facts = routineFacts(parsed, names);
    expect(routineFactsStart(parsed, facts)?.map(({ kind }) => kind)).toEqual([
      'Trigger',
      'Condition',
    ]);
    expect(facts).toEqual(
      expect.arrayContaining([
        'Linked events can wake it: meeting.',
        'Each enrollment runs at most 50 times over 30 days.',
        'Calls "send_email" at most 6 times per enrollment.',
        'Waits at least 24 hours between calls to "send_email".',
      ]),
    );
  });

  it('refuses manual flags and limits that cannot be enforced', () => {
    for (const invalid of [
      { when: { ...manifest.when, oncePerRecord: true } },
      { expiry: { field: 'f_close' } },
      { limits: { runs: 201 } },
      { limits: { days: 366 } },
      { limits: { tools: { unlisted: { max: 1 } } } },
      { when: { ...manifest.when, input: { type: 'string' } } },
      { when: { kind: 'manual', object: 'deal' }, limits: { runs: 1 } },
    ])
      expect(routineManifestSchema.safeParse({ ...manifest, ...invalid }).success).toBe(false);
  });
});
