import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import { gmailRegistrationId as GMAIL_REGISTRATION_ID } from '@retainer/extension/gmail-provider';
import type {
  JobCapabilities,
  JobDraftReference,
  JobPlanVersionInput,
  JobStartReceipt,
  JobTriggerInput,
} from '@retainer/shared';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { selectViewLevel } from './helpers.js';
import { chooseAccountLanguage, isolatedName } from './localization-helpers.js';
import { independentOfStructuredText } from './structured-text.js';

// The clinic plan of jobs-upgrade §15 with patients in every state the screens show.
test.use({ withMicrosoft: false, jobsAuthoring: true });

const profile = { name: 'Ada Front', email: 'ada@clinic.test', sub: 'jobs-screens-admin' };
const SLUG = 'clinic-jobs';
// Set to save the screenshots of §20 at phone and desktop width, light and dark.
const shots = process.env.JOBS_SCREENSHOTS_DIR;

test.beforeEach(async ({ accounts, context }) => {
  await accounts.signIn(context, profile);
  const org = await createOrganization(accounts.owner, { name: 'Clinic' });
  await setOrganizationMember(accounts.owner, {
    organization: org.id,
    email: profile.email,
    role: 'owner',
  });
  await createWorkspace(accounts.owner, {
    organization: org.id,
    name: 'Smile Clinic',
    slug: SLUG,
    template: 'clinic',
  });
});

function api(context: BrowserContext, url: string, workspaceId: string) {
  return async <T>(path: string, data?: unknown, headers: Record<string, string> = {}) => {
    const response = await context.request.fetch(`${url}${path}`, {
      headers: {
        origin: url,
        'x-retainer-client': 'web',
        'x-retainer-workspace': workspaceId,
        ...headers,
      },
      ...(data !== undefined ? { method: 'POST', data } : {}),
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as T;
  };
}

async function capture(page: Page, name: string) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [width, height, label] of [
      [1280, 900, 'desktop'],
      [390, 844, 'phone'],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      await page.screenshot({
        path: join(shots, `${name}-${label}-${scheme}.png`),
        fullPage: name !== '6-record-action',
      });
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
  if (['1-details', '3-plan-how', '4-job-page'].includes(name)) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate("document.documentElement.dir = 'rtl'");
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    await page.screenshot({ path: join(shots, `${name}-phone-rtl.png`), fullPage: true });
    await page.evaluate("document.documentElement.dir = 'ltr'");
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

test('the clinic plan reads plainly on the review card, the Jobs list, the plan, a job and a record', async ({
  accounts,
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const sql = accounts.owner;
  const [workspace] = await sql<{ id: string }[]>`select id from workspaces where slug=${SLUG}`;
  const [admin] = await sql<{ id: string }[]>`select id from users where email=${profile.email}`;
  if (!workspace || !admin) throw new Error('Missing the clinic workspace');
  const workspaceId = workspace.id;
  const request = api(context, accounts.url, workspaceId);
  const app = `${accounts.url}/app/w/${SLUG}`;

  // The clinic's fields: a patient's status and opt-out, and a task's kind.
  const options = (...pairs: [string, string][]) => ({
    options: pairs.map(([value, label]) => ({ value, label })),
  });
  await request('/v1/schema/changes', {
    operations: [
      {
        op: 'create_field',
        object: 'patient',
        field: {
          name: 'patientStatus',
          label: 'Status',
          type: 'select',
          settings: options(
            ['consulted', 'Consulted'],
            ['in_treatment', 'In treatment'],
            ['not_proceeding', 'Not proceeding'],
          ),
        },
      },
      {
        op: 'create_field',
        object: 'patient',
        field: { name: 'doNotContact', label: 'Do not contact', type: 'boolean' },
      },
      {
        op: 'create_field',
        object: 'task',
        field: {
          name: 'kind',
          label: 'Kind',
          type: 'select',
          settings: options(
            ['xray', 'X-ray'],
            ['dentist', 'Dentist'],
            ['hygienist', 'Hygienist'],
            ['gum', 'Gum specialist'],
          ),
        },
      },
    ],
  });
  const patients: Record<string, string> = {};
  for (const [first, last, email] of [
    ['Dana', 'Levi', 'dana@example.test'],
    ['Noa', 'Cohen', 'noa@example.test'],
    ['Avi', 'Mizrahi', 'avi@example.test'],
    ['Maya', 'Shapiro', 'maya@example.test'],
    ['Yoni', 'Katz', 'yoni@example.test'],
    ['Eli', 'Peretz', 'eli@example.test'],
    ['Rivka', 'Gold', 'rivka@example.test'],
  ] as const) {
    const { record } = await request<{ record: { id: string } }>('/v1/objects/patient/records', {
      values: { name: `${first} ${last}`, emails: email, patientStatus: 'consulted' },
    });
    patients[first] = record.id;
  }
  for (const [first, kind, label] of [
    ['Dana', 'xray', 'X-ray'],
    ['Dana', 'hygienist', 'Hygienist'],
    ['Noa', 'dentist', 'Dentist check'],
    ['Avi', 'gum', 'Gum specialist'],
    ['Eli', 'xray', 'X-ray'],
    ['Tamar', 'xray', 'X-ray'],
  ] as const) {
    if (!patients[first]) {
      const { record } = await request<{ record: { id: string } }>('/v1/objects/patient/records', {
        values: { name: `${first} Ben-David`, patientStatus: 'consulted' },
      });
      patients[first] = record.id;
    }
    await request('/v1/objects/task/records', {
      values: { title: `${label} for ${first}`, status: 'todo', kind, patient: patients[first] },
    });
  }

  const capabilities = await request<JobCapabilities>('/v1/jobs/capabilities');
  const object = (name: string) => {
    const found = capabilities.objects.find((entry) => entry.name === name);
    if (!found) throw new Error(`Missing ${name}`);
    const key = (field: string) => {
      const match = found.fields.find((entry) => entry.name === field);
      if (!match) throw new Error(`Missing ${name}.${field}`);
      return match.key;
    };
    return { id: found.id, key };
  };
  const person = object('patient');
  const task = object('task');
  const conversation = object('conversation');
  const version = {
    name: 'Pre-treatment follow-up',
    description:
      'Emails each consulted patient about their open pre-treatment tasks until they book. Stops on Do not contact or once treatment starts.',
    goal: 'Get every consulted patient to book and complete their pre-treatment tasks.',
    completionCriteria: 'All of the patient’s pre-treatment tasks are done.',
    source: `export async function main({ job }: JobContext): Promise<JobReport> {
      return { ending: { kind: 'finish', outcome: 'All pre-treatment tasks are done' }, notes: {}, log: String(job.id), changed: false };
    }`,
    inputSchema: {
      type: 'object',
      properties: {
        guidance: {
          type: 'string',
          description:
            'Anything to keep in mind for this patient, such as tone, pace or what to avoid.',
        },
        sendNow: { type: 'boolean', description: 'Send the first message at once.' },
      },
      additionalProperties: false,
    },
    grantCeiling: {
      fence: {
        family: [],
        outsideContacts: [{ name: 'Example Imaging', email: 'scans@example.com' }],
      },
      records: [
        { operation: 'records.get', objectTypeId: person.id },
        { operation: 'records.query', objectTypeId: task.id },
        { operation: 'records.patch', objectTypeId: person.id },
        { operation: 'records.remember', objectTypeId: person.id },
      ],
      tools: [],
      model: false,
      triggerMember: { userId: admin.id, accounts: [] },
    },
    limits: { maxRuns: 40, maxDays: 45, maxSends: 10, runSeconds: 300 },
    rules: {
      stopWhen: {
        objectTypeId: person.id,
        filter: {
          or: [
            { [person.key('doNotContact')]: true },
            { [person.key('patientStatus')]: { in: ['in_treatment', 'not_proceeding'] } },
          ],
        },
      },
      sendGapHours: 72,
    },
    recordAction: { objectTypeId: person.id, label: 'מעקב אחרי ייעוץ' },
    intentSteps: {},
  } satisfies JobPlanVersionInput;
  const triggers: Omit<JobTriggerInput, 'expectedVersionId'>[] = [
    {
      mode: 'start',
      keyMode: 'record',
      source: {
        kind: 'schedule',
        cron: '0 9 * * 0-4',
        records: {
          objectTypeId: task.id,
          filter: {
            [task.key('kind')]: { in: ['xray', 'dentist', 'hygienist', 'gum'] },
            [task.key('status')]: { neq: 'done' },
          },
          focusField: task.key('patient'),
          reenter: { afterDays: 30 },
          maxStarts: 100,
        },
      },
    },
    {
      mode: 'start',
      keyMode: 'record',
      source: {
        kind: 'record_event',
        objectTypeId: conversation.id,
        focus: { objectTypeId: person.id, filter: { [person.key('patientStatus')]: 'consulted' } },
      },
    },
  ];
  const draft = await request<JobDraftReference>('/v1/job-drafts', {
    kind: 'shared',
    version,
    triggers,
  });
  await accounts.checkJobDrafts(workspaceId);

  // The review card: the sweep in words with what it matches now, and the rules.
  await page.goto(new URL(draft.reviewPath, accounts.url).href);
  const decision = page.getByRole('region', {
    name: `Turn on ${isolatedName('Pre-treatment follow-up')}?`,
  });
  await expect(decision.getByRole('link', { name: 'Open decision' })).toBeVisible();
  await expect(decision.getByRole('button', { name: 'Turn on' })).toHaveCount(0);
  const startRules = page.getByRole('region', { name: 'When it starts' });
  await expect(startRules.getByText('Every Sun–Thu at 9:00', { exact: true })).toBeVisible();
  await expect(
    startRules.getByText(
      'Starts for each patient with a task where Kind is any of X-ray, Dentist, Hygienist or Gum specialist and Status is not Done. Up to 100 at a time; never twice for the same patient within 30 days.',
    ),
  ).toBeVisible();
  await expect(
    startRules.getByText(
      'When a patient where Status is Consulted has a new conversation, it continues with them, or starts.',
    ),
  ).toBeVisible();
  await expect(startRules.getByText('Matches 6 tasks now.')).toBeVisible();
  const examples = startRules.getByText(/X-ray for Dana/);
  await expect(examples).toBeHidden();
  await startRules.getByText('See examples').first().click();
  await expect(examples).toBeVisible();
  await startRules.getByText('See examples').first().click();
  await expect(
    page.getByText(
      'The patient’s Do not contact is Yes or Status is any of In treatment or Not proceeding.',
    ),
  ).toBeVisible();
  // A capability list is for the server, never for the reader.
  await expect(page.getByText(/Family only|Search Tasks|Read Patients|sweep/i)).toHaveCount(0);
  await independentOfStructuredText(page, '**/v1/job-drafts/*/review', decision);
  await capture(page, '1-details');
  await decision.getByRole('link', { name: 'Open decision' }).click();
  await expect(decision.getByRole('button', { name: 'Decline' })).toBeVisible();
  await decision.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText('On since just now.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open automation' })).toBeVisible();
  await capture(page, '1-details-on');
  const planId = draft.planId;
  const versionId = draft.versionId;
  const [sweepTrigger] = await sql<{ id: string }[]>`select id from job_triggers
    where plan_id=${planId} and source_kind='schedule'`;
  if (!sweepTrigger) throw new Error('Missing the sweep trigger');

  // Patients in every state: each starts as the sweep would, then the story is written down.
  const jobs: Record<string, string> = {};
  for (const first of ['Dana', 'Noa', 'Avi', 'Maya', 'Yoni', 'Eli', 'Rivka']) {
    const started = await request<JobStartReceipt>(
      `/v1/job-plans/${planId}/jobs`,
      { expectedVersionId: versionId, focusRecordId: patients[first], input: {} },
      { 'idempotency-key': randomUUID() },
    );
    jobs[first] = started.jobId;
  }
  await sql`update job_delivery_receipts set source_kind='schedule',source_scope=${sweepTrigger.id}
    where plan_id=${planId} and source_kind='manual_start'`;
  const actor = { type: 'agent', id: `job:${planId}` };
  let seq = 100;
  async function run(
    first: string,
    number: number,
    at: Date,
    woke: { kind: string; source?: string }[],
    ending: unknown,
    done: { operation: string; status?: string; error?: string }[] = [],
    failed?: string,
  ) {
    const jobId = jobs[first] as string;
    const [row] = await sql<
      { id: string }[]
    >`insert into job_runs(workspace_id,job_id,number,version_id,
        state,retry_until,available_at,claimed_at,finished_at,notes_at_claim,reported_ending,changed,failure_code,log_line)
      values(${workspaceId},${jobId},${number},${versionId},${failed ? 'failed' : 'settled'},${at},${at},${at},${at},
        '{}',${ending ? sql.json(ending as never) : null},${!failed},${failed ?? null},null) returning id`;
    const runId = row?.id as string;
    for (const { kind, source } of woke) {
      if (kind === 'start') {
        await sql`update job_inbox set run_id=${runId},handled_at=${at},received_at=${at}
          where job_id=${jobId} and kind='start'`;
        continue;
      }
      const [receipt] = await sql<{ id: string }[]>`insert into job_delivery_receipts(workspace_id,
          plan_id,source_kind,source_scope,source_id,request_hash,disposition,result_job_id)
        values(${workspaceId},${planId},${source ?? kind},'fixture',${randomUUID()},'fixture','delivered',${jobId})
        returning id`;
      await sql`insert into job_inbox(workspace_id,plan_id,job_id,receipt_id,seq,kind,payload,received_at,run_id,handled_at)
        values(${workspaceId},${planId},${jobId},${receipt?.id ?? ''},${seq++},${kind},'{}',${at},${runId},${at})`;
    }
    for (const [index, action] of done.entries())
      await sql`insert into job_actions(workspace_id,job_id,first_run_id,intent_key,kind,operation,request_hash,
          request,resolved_input,account_binding,status,effect_class,created_by,created_at,finished_at,error_code)
        values(${workspaceId},${jobId},${runId},${`${number}-${index}`},'tool',${action.operation},'fixture','{}',
          ${sql.json(action.operation === 'google_calendar_create_event' ? { start: '2026-12-20T08:00:00Z', end: '2026-12-20T09:00:00Z', title: 'X-ray' } : { to: [`${first.toLowerCase()}@clinic.test`], subject: 'Your visit summary' })},
          ${sql.json({ registrationId: action.operation === 'gmail_send_email' ? GMAIL_REGISTRATION_ID : GOOGLE_CALENDAR_REGISTRATION_ID })},
          ${action.status ?? 'done'},${action.operation === 'gmail_send_email' ? 'send' : 'write'},${sql.json(actor)},
          ${at},${at},${action.error ?? null})`;
  }
  const email = { operation: 'gmail_send_email' };
  const book = { operation: 'google_calendar_create_event' };
  const wait = (at: Date, reason: string) => ({
    kind: 'wait',
    next: { at: at.toISOString(), reason },
  });
  // Dana: reminded, replied, booked her X-ray; the hygienist is still open.
  await run(
    'Dana',
    1,
    hours(-50),
    [{ kind: 'start' }],
    wait(hours(22), 'No answer to the first reminder'),
    [email],
  );
  await run(
    'Dana',
    2,
    hours(-2),
    [{ kind: 'reply' }],
    wait(hours(70), 'X-ray on Thursday; hygienist still open'),
    [book, email],
  );
  // Noa: one reminder, waiting.
  await run(
    'Noa',
    1,
    hours(-26),
    [{ kind: 'start' }],
    wait(hours(46), 'No answer to the first reminder'),
    [email],
  );
  // Eli: an early look wanted a second reminder; the gap refused it.
  await run(
    'Eli',
    1,
    hours(-40),
    [{ kind: 'start' }],
    wait(hours(-1), 'No answer to the first reminder'),
    [email],
  );
  await run(
    'Eli',
    2,
    hours(-1),
    [{ kind: 'timer' }],
    wait(hours(32), 'Too soon for a second reminder'),
    [{ operation: 'gmail_send_email', status: 'failed', error: 'send_gap' }],
  );
  // Avi: two runs failed in a row, and it tries again by itself.
  await run('Avi', 1, hours(-6), [{ kind: 'start' }], null, [], 'run_failed');
  await run('Avi', 2, hours(-5), [], null, [], 'run_failed');
  // Maya: done in three runs.
  await run(
    'Maya',
    1,
    hours(-120),
    [{ kind: 'start' }],
    wait(hours(-50), 'No answer to the first reminder'),
    [email],
  );
  await run(
    'Maya',
    2,
    hours(-50),
    [{ kind: 'reply' }],
    wait(hours(-3), 'Hygienist booked for Monday'),
    [book, email],
  );
  await run('Maya', 3, hours(-3), [{ kind: 'timer' }], {
    kind: 'finish',
    outcome: 'All pre-treatment tasks are done',
  });
  // Rivka: four reminders and no answer.
  await run(
    'Rivka',
    1,
    hours(-300),
    [{ kind: 'start' }],
    { kind: 'finish', outcome: 'No answer after 4 reminders' },
    [email],
  );
  // Yoni started treatment, so the stop rule ended his job.
  await run(
    'Yoni',
    1,
    hours(-30),
    [{ kind: 'start' }],
    wait(hours(40), 'No answer to the first reminder'),
    [email],
  );
  const yoni = await context.request.fetch(`${accounts.url}/v1/records/${patients.Yoni}`, {
    method: 'PATCH',
    headers: {
      origin: accounts.url,
      'x-retainer-client': 'web',
      'x-retainer-workspace': workspaceId,
    },
    data: { values: { patientStatus: 'in_treatment' } },
  });
  expect(yoni.ok(), await yoni.text()).toBe(true);

  const set = (first: string, values: Record<string, unknown>) =>
    sql`update jobs set ${sql(values)} where id=${jobs[first] ?? ''}`;
  const timer = (at: Date, reason: string) => ({ timer_at: at, timer_reason: reason });
  await set('Dana', {
    state: 'waiting',
    runs_started: 2,
    send_count: 2,
    ...timer(hours(70), 'X-ray on Thursday; hygienist still open'),
  });
  await set('Noa', {
    state: 'waiting',
    runs_started: 1,
    send_count: 1,
    ...timer(hours(46), 'No answer to the first reminder'),
  });
  await set('Eli', {
    state: 'waiting',
    runs_started: 2,
    send_count: 1,
    ...timer(hours(32), 'Too soon for a second reminder'),
  });
  await set('Avi', {
    state: 'waiting',
    state_reason: 'run_failed',
    failing_since: hours(-6),
    next_run_at: hours(1),
    runs_started: 2,
    failure_streak: 2,
  });
  await set('Maya', {
    state: 'done',
    runs_started: 3,
    send_count: 2,
    ended_at: hours(-3),
    outcome: 'All pre-treatment tasks are done',
  });
  await set('Rivka', {
    state: 'done',
    runs_started: 4,
    send_count: 4,
    ended_at: hours(-280),
    outcome: 'No answer after 4 reminders',
  });
  await set('Yoni', {
    state: 'stopped',
    state_reason: 'stop_rule',
    runs_started: 1,
    send_count: 1,
    ended_at: hours(-4),
  });
  for (const first of ['Dana', 'Noa', 'Eli', 'Avi', 'Maya', 'Rivka', 'Yoni'])
    await sql`update jobs set started_at=(select min(claimed_at) from job_runs where job_id=${jobs[first] ?? ''})
      where id=${jobs[first] ?? ''}`;
  // The last three mornings' checks for matching records.
  for (const [ago, matched, started, live, stop, reentry] of [
    [2, 6, 2, 3, 1, 0],
    [26, 7, 1, 5, 0, 1],
    [50, 9, 4, 1, 0, 0],
  ] as const)
    await sql`insert into job_sweeps(workspace_id,plan_id,trigger_id,tick_at,matched,started,skipped_live,
        skipped_stop,skipped_reentry,capped,started_at,finished_at)
      values(${workspaceId},${planId},${sweepTrigger.id},${hours(-ago)},${matched},${started},${live},${stop},
        ${reentry},0,${hours(-ago)},${hours(-ago)})`;

  // The plan page: its facts, the patients in progress with errors first, then how it works.
  await page.goto(`${app}/jobs/plans/${planId}`);
  await expect(
    page.getByRole('heading', { name: 'Pre-treatment follow-up', level: 1 }),
  ).toBeVisible();
  const tabs = page.getByRole('navigation', { name: 'Show' });
  await expect(tabs.getByRole('button', { name: /^Patients\s*4$/ })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const people = page.getByRole('list', { name: 'In progress', exact: true });
  const [first] = await people.getByRole('listitem').all();
  await expect(first ?? people).toContainText('Avi Mizrahi');
  await expect(first ?? people).toContainText('Its last 2 runs failed');
  await expect(people.getByRole('button', { name: 'Retry' })).toHaveCount(1);
  await expect(people.getByRole('listitem').filter({ hasText: 'Dana Levi' })).toContainText(
    /X-ray on Thursday; hygienist still open/,
  );
  await capture(page, '3-plan-page');
  await page.getByRole('button', { name: 'Ended 3' }).click();
  await expect(page).toHaveURL(/show=ended/);
  const ended = page.getByRole('list', { name: 'Ended', exact: true });
  await expect(ended.getByRole('listitem').filter({ hasText: 'Maya Shapiro' })).toContainText(
    /All pre-treatment tasks are done/,
  );
  await expect(ended.getByRole('listitem').filter({ hasText: 'Yoni Katz' })).toContainText(
    'Matched a rule that stops the automation',
  );
  await expect(ended.getByRole('listitem')).toHaveCount(3);
  await capture(page, '3-plan-ended');
  await page.getByRole('button', { name: 'In progress 4' }).click();

  await tabs.getByRole('button', { name: 'Setup' }).click();
  const setup = page.getByRole('navigation', { name: 'Setup' });
  const open = async (section: string) => {
    await setup.getByRole('button', { name: section, exact: true }).click();
    const region = page.getByRole('region', { name: section, exact: true });
    await expect(region).toBeVisible();
    return region;
  };
  await expect(
    (await open('Goal and instructions')).getByText(version.goal, { exact: true }),
  ).toBeVisible();
  const starts = await open('Starts and ends');
  await expect(starts.getByText('Every Sun–Thu at 9:00', { exact: true })).toBeVisible();
  await expect(
    starts.getByText(
      'The patient’s Do not contact is Yes or Status is any of In treatment or Not proceeding.',
    ),
  ).toBeVisible();
  await expect(
    starts.getByText(
      'Anything to keep in mind for this patient, such as tone, pace or what to avoid.',
    ),
  ).toBeVisible();
  await starts.getByText('Recent checks', { exact: true }).click();
  const checks = page.getByRole('list', { name: 'Recent checks' });
  await expect(checks.getByText('Started 2', { exact: true })).toBeVisible();
  await expect(
    checks.getByText(
      '6 tasks matched. Skipped: 3 tasks already in progress; 1 task matched the stop rule.',
    ),
  ).toBeVisible();
  await expect(
    (await open('Limits')).getByText(
      'Per patient: up to 40 runs and 45 days. Each run up to 5 minutes.',
    ),
  ).toBeVisible();
  const can = await open('What the agent can do');
  await expect(
    can.getByText(
      'Reads patients and searches tasks. Updates patients and saves facts about them. Only the patient and their own records.',
    ),
  ).toBeVisible();
  await independentOfStructuredText(page, '**/v1/job-plans/*', can);
  const contact = `${isolatedName('Example Imaging')} (${isolatedName('scans@example.com')})`;
  await expect(can.getByText(`Approved for email only: ${contact}`)).toBeVisible();
  await capture(page, '3-plan-how');
  const how = page.url();
  await page.goto(`${accounts.url}/app/account`);
  await chooseAccountLanguage(page, 'he');
  await page.goto(how);
  await expect(page.getByText(`מאושר לדוא״ל בלבד: ${contact}`)).toBeVisible();
  await page.goto(`${accounts.url}/app/account`);
  await chooseAccountLanguage(page, 'en');
  await page.goto(how);
  await open('Changes');
  await expect(
    page.getByText(/run_failed|stop_rule|send_gap|records\.remember|0 9 \* \* 0-4/),
  ).toHaveCount(0);
  await page.getByRole('link', { name: 'Full plan and code' }).click();
  await expect(page.getByRole('region', { name: 'Dry run' })).toBeVisible();
  await expect(page.getByText(/Remember facts about|Family only/)).toHaveCount(0);
  await capture(page, '3-version');

  // The plan pauses itself after failures: the list and the plan say why.
  await request(`/v1/job-plans/${planId}/pause`, { expectedVersionId: versionId });
  await sql`update job_plans set paused_reason='failures' where id=${planId}`;
  await page.goto(`${app}/automations`);
  const group = page
    .getByRole('list', { name: 'Needs you' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Pre-treatment follow-up' }) });
  await expect(group.getByText('Paused after five failures')).toBeVisible();
  await expect(group.getByRole('link', { name: 'See what failed' })).toBeVisible();
  await expect(group.getByText(/Avi Mizrahi\s*has an error/)).toBeVisible();
  await capture(page, '2-jobs-list');
  await page.goto(`${app}/jobs/plans/${planId}`);
  await expect(page.getByText('It failed five times in a row, so it paused itself')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await expect(people.getByRole('button', { name: 'Retry' })).toHaveCount(1);
  await capture(page, '3-plan-page-paused');
  const planActions = page.getByRole('group', { name: 'Automation actions' });
  const more = planActions.getByRole('button', { name: 'More actions' });
  const sampleName = `Viewportproof ${'W'.repeat(70)}`;
  await request('/v1/objects/patient/records', { values: { name: sampleName } });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const planRow = await planActions.boundingBox();
    expect(planRow?.height).toBeLessThanOrEqual(44);
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);

    await more.click();
    await page.getByRole('menuitem', { name: 'Dry run' }).click();
    const preview = page.getByRole('region', { name: 'Dry run' });
    await preview.getByRole('textbox', { name: 'Sample record (optional)' }).fill('Viewportproof');
    const match = preview.getByRole('button', { name: new RegExp(sampleName) });
    await expect(match).toBeVisible();
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    await match.click();
    await expect(preview.getByText(sampleName, { exact: false })).toBeVisible();
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    await preview.getByRole('button', { name: 'Remove sample' }).click();
    await preview.getByRole('button', { name: 'Cancel' }).click();
    await expect(preview).toHaveCount(0);
  }
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Archive', exact: true })).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: 'Stop all 4 patients…', exact: true }),
  ).toBeVisible();
  await page.getByRole('menuitem', { name: 'Discard held work…' }).click();
  const confirmDiscard = page.getByRole('dialog', { name: 'Discard held work' });
  await expect(
    confirmDiscard.getByText(/History stays, and the automation stays paused/),
  ).toBeVisible();
  if (shots) await page.screenshot({ path: join(shots, '3-plan-discard-confirmation-phone.png') });
  await expect(confirmDiscard.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirmDiscard).toHaveCount(0);
  await expect(more).toBeFocused();
  const status = page.getByRole('main');
  await expect(status.getByText('Paused', { exact: true }).first()).toBeVisible();

  await more.click();
  await page.getByRole('menuitem', { name: 'Discard held work…' }).click();
  await expect(confirmDiscard).toBeVisible();
  // A plan resumed elsewhere no longer offers this confirmation.
  await request(`/v1/job-plans/${planId}/resume`, { expectedVersionId: versionId });
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await expect(status.getByText('On', { exact: true })).toBeVisible();
  await expect(confirmDiscard).toHaveCount(0);
  await expect(planActions.getByRole('button', { name: 'Run now' })).toHaveCount(0);
  const pause = planActions.getByRole('button', { name: 'Pause', exact: true });
  const pauseBox = await pause.boundingBox();
  await pause.click();
  await page
    .getByRole('dialog', { name: /^Pause / })
    .getByRole('button', { name: 'Pause', exact: true })
    .click();
  const applied = page.getByRole('region', { name: 'Automation change applied' });
  await expect(applied.getByText('Applied', { exact: true })).toBeVisible();
  await expect(applied.getByRole('button', { name: 'Undo' })).toBeVisible();
  await expect(status.getByText('Paused', { exact: true }).first()).toBeVisible();
  await expect(confirmDiscard).toHaveCount(0);
  // Pause and Resume share a place and a size, so a second click lands on the same control.
  const resumeBox = await planActions
    .getByRole('button', { name: 'Resume', exact: true })
    .boundingBox();
  expect(resumeBox?.x).toBe(pauseBox?.x);
  expect(resumeBox?.width).toBe(pauseBox?.width);

  await page.setViewportSize({ width: 1280, height: 900 });
  await planActions.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(applied.getByText('Applied', { exact: true })).toBeVisible();
  await expect(applied.getByRole('button', { name: 'Undo' })).toBeVisible();
  await expect(status.getByText('On', { exact: true })).toBeVisible();

  // Dana's job: one record's story.
  await sql`update workspaces set settings=settings || '{"timeZone":"Asia/Jerusalem"}'::jsonb where id=${workspaceId}`;
  await page.goto(`${app}/jobs/${jobs.Dana}`);
  await expect(page.getByRole('heading', { name: 'Dana Levi', level: 1 })).toBeVisible();
  const story = page.getByRole('region', { name: 'What happened' });
  await expect(story.getByText('A reply arrived')).toBeVisible();
  await expect(story.getByText('Started because the record matched')).toBeVisible();
  await expect(story.getByText('Booked Sun 10:00')).toBeVisible();
  await expect(
    story.getByText('Emailed dana@clinic.test · Your visit summary').first(),
  ).toBeVisible();
  await expect(story.getByRole('heading', { level: 3 }).first()).not.toBeEmpty();
  await expect(page.getByText(/^Used 2 of 40 runs and 2 of 10 messages\./)).toBeVisible();
  await expect(page.getByText(/X-ray on Thursday; hygienist still open/)).toBeVisible();
  await independentOfStructuredText(page, '**/v1/jobs/**', story);
  await capture(page, '4-job-page');
  await page.goto(`${app}/jobs/${jobs.Eli}`);
  await expect(
    page.getByText('Didn’t send an email: too soon after the last message'),
  ).toBeVisible();
  await capture(page, '4-job-page-gap');
  // Avi's job has an error. It says when it tries again, in both languages.
  await page.goto(`${app}/jobs/${jobs.Avi}`);
  await expect(page.getByText('Last run failed', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/^Its last 2 runs failed, since .* It tries again /)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry now' })).toBeVisible();
  await capture(page, '4-job-page-error');
  await page.goto(`${accounts.url}/app/account`);
  await chooseAccountLanguage(page, 'he');
  await page.goto(`${app}/jobs/${jobs.Avi}`);
  await expect(page.getByRole('button', { name: 'ניסיון נוסף עכשיו' })).toBeVisible();
  await capture(page, '4-job-page-error-he');
  await page.goto(`${accounts.url}/app/account`);
  await chooseAccountLanguage(page, 'en');

  // Dana's record: her jobs, with the next look and its reason.
  await page.goto(`${app}/r/${patients.Dana}`);
  const recordJobs = page.getByRole('list', { name: 'Automations on this record' });
  await expect(recordJobs.getByText('Pre-treatment follow-up')).toBeVisible();
  await expect(recordJobs.getByText('X-ray on Thursday; hygienist still open')).toBeVisible();
  await expect(page.getByRole('button', { name: 'מעקב אחרי ייעוץ' })).toBeVisible();
  await capture(page, '5-record-page');

  // Several jobs an agent asks to start, declined.
  const bulk = await request<{ path: string }>(`/v1/job-plans/${planId}/jobs/bulk-reviews`, {
    expectedVersionId: versionId,
    recordIds: [patients.Maya, patients.Rivka],
    input: { guidance: 'Keep it short.' },
  });
  await page.goto(new URL(bulk.path, accounts.url).href);
  const several = page.getByRole('region', {
    name: `Start ${isolatedName('Pre-treatment follow-up')} for 2 patients?`,
  });
  await expect(several.getByRole('button', { name: 'Start 2', exact: true })).toBeVisible();
  await expect(page.getByText('Maya Shapiro')).toBeVisible();
  await capture(page, '7-bulk-review');
  await several.getByRole('button', { name: 'Decline' }).click();
  await expect(page.getByText('Declined. Nothing started.')).toBeVisible();

  // A revision says how many live jobs move to it.
  const revision = await request<JobDraftReference>('/v1/job-drafts', {
    kind: 'shared',
    target: { planId, expectedActiveVersionId: versionId },
    version: { ...version, rules: { ...version.rules, sendGapHours: 96 } },
  });
  await accounts.checkJobDrafts(workspaceId);
  await page.goto(new URL(revision.reviewPath, accounts.url).href);
  const edit = page.getByRole('region', { name: '1 change from version 1' });
  const changed =
    'Waits 4 days between messages instead of 3 days. Applies to the 4 patients in progress at their next look.';
  await expect(edit.getByText(changed)).toBeVisible();
  await expect(page.getByText('Was: 3 days')).toBeVisible();
  await capture(page, '1-details-revision');
  await page.goto(`${app}/jobs/plans/${planId}`);
  const changes = page.getByRole('region', { name: 'Changes to approve' });
  await expect(changes.getByText(changed)).toBeVisible();
  await expect(changes.getByRole('link', { name: 'Review changes' })).toHaveAttribute(
    'href',
    new RegExp(`/automations/decide/${revision.draftId}\\?kind=job$`),
  );
  await capture(page, '3-plan-changes');
  await page.goto(`${app}/jobs/plans/${planId}?version=${revision.versionId}`);
  const proposed = page.getByRole('region', { name: 'Changes to approve' });
  await expect(proposed.getByRole('link', { name: 'Review changes' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply changes' })).toHaveCount(0);
  await expect(page.getByText(/At least 4 days between/)).toBeVisible();
  await expect(page.getByText('Changed', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Version 1 is live')).toBeVisible();
  const versions = page.getByRole('region', { name: 'Versions' });
  await expect(
    versions.getByText(`Version 1 · approved today by ${isolatedName('Ada Front')}`),
  ).toBeVisible();
  await capture(page, '3-version-proposed');
  await proposed.getByRole('link', { name: 'Review changes' }).click();
  await expect(edit.getByRole('button', { name: 'Decline' })).toBeVisible();
  await edit.getByRole('button', { name: 'Apply changes' }).click();
  await expect(page.getByText('Applied just now.')).toBeVisible();
  await capture(page, '3-version-applied');
  await page.goto(`${app}/jobs/plans/${planId}?version=${revision.versionId}`);
  await page.getByRole('button', { name: /^Version/ }).click();
  await page.getByRole('option', { name: 'Version 1 · Past' }).click();
  await expect(page.getByRole('region', { name: 'Restore this version?' })).toBeVisible();

  await page.goto(`${app}/jobs/${jobs.Dana}`);
  const note = page.getByRole('textbox', { name: 'Tell it something about Dana Levi' });
  await note.fill('Dana confirmed her appointment for Tuesday.');
  await note.press('Enter');
  await expect(note).toHaveValue('Dana confirmed her appointment for Tuesday.\n');
  await capture(page, '4-job-note');
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await send.hover();
  const keysHint = page.getByRole('tooltip').filter({ hasText: 'Enter' });
  await expect(keysHint.locator('kbd')).toHaveCount(2);
  await expect(keysHint).not.toContainText('Send note');
  const shortcutShots = process.env.RETAINER_SHORTCUT_SCREENSHOTS;
  if (shortcutShots)
    await page.screenshot({ path: join(shortcutShots, 'desktop-job-note-tooltip.png') });
  await note.press('ControlOrMeta+Enter');
  await expect(page.getByText(/^Note sent\./)).toBeVisible();
  await expect(note).toHaveValue('');

  const question =
    'Dana hasn’t answered two emails. Should I call again or wait for Dana to reply?';
  const jobId = jobs.Dana;
  const patientId = patients.Dana;
  if (!jobId || !patientId) throw new Error('Missing the seeded job or patient');
  await set('Dana', { state: 'needs_you' });
  await sql`insert into job_questions(workspace_id,job_id,record_id,recipient_user_id,question,options)
    values (${workspaceId},${jobId},${patientId},${admin.id},${question},
      ${sql.json(['Call again', 'Wait for a reply'])})`;
  await page.reload();
  const ask = page.getByRole('region', { name: /^Should I call again/ });
  await expect(
    ask.getByText('Should I call again or wait for Dana to reply?', { exact: true }),
  ).toBeVisible();
  await expect(ask.getByText('Dana hasn’t answered two emails.')).toBeVisible();
  await capture(page, '4-job-question');
  // The same question on Home, answered and taken back without leaving it.
  await page.goto(`${app}/review`);
  await expect(page.getByText(/Should I call again or wait/)).toBeVisible();
  await capture(page, '4-home-question');
  await page.getByRole('button', { name: 'Call again' }).click();
  await expect(page.getByText(/You answered:\s*Call again/)).toBeVisible();
  await capture(page, '4-home-answered');
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Call again' })).toBeVisible();
  await selectViewLevel(page, 'Simple');
  await page.goto(`${app}/`);
  await expect(page.getByRole('heading', { name: /Needs you ·/ })).toBeVisible();
  await page.getByRole('button', { name: 'Call again' }).click();
  await expect(page.getByText(/You answered:\s*Call again/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Call again' })).toBeVisible();
  await selectViewLevel(page, 'Standard');
  await page.goto(`${app}/jobs/${jobs.Dana}`);
  await ask.getByRole('button', { name: 'Answer in your own words' }).click();
  await expect(page.getByRole('textbox', { name: 'Your answer' })).toBeFocused();
  await ask.getByRole('button', { name: 'Wait for a reply' }).click();
  await expect(page.getByText(/You answered:\s*Wait for a reply/)).toBeVisible();
  await capture(page, '4-job-answered');
  expect(await sql`select answer from job_questions where job_id=${jobId}`).toEqual([
    { answer: { option: 'Wait for a reply' } },
  ]);

  const { record } = await request<{ record: { id: string } }>('/v1/objects/patient/records', {
    values: { name: 'Dana Amir', patientStatus: 'consulted' },
  });
  await page.goto(`${app}/r/${record.id}`);
  const followUp = page.getByRole('button', { name: 'מעקב אחרי ייעוץ' });
  await followUp.click();
  const modal = page.getByRole('dialog', { name: 'מעקב אחרי ייעוץ' });
  const guidance = modal.getByRole('textbox', { name: 'Guidance (optional)' });
  await expect(guidance).toBeVisible();
  await expect(modal.getByText('Dana Amir')).toBeVisible();
  await expect(modal.getByRole('button', { name: 'Review job' })).toHaveCount(0);
  await modal.getByRole('button', { name: 'Cancel' }).click();
  await expect(followUp).toBeFocused();
  await followUp.click();
  const startJob = modal.getByRole('button', { name: 'Start', exact: true });
  await expect(startJob).toBeVisible();
  await modal.getByRole('checkbox', { name: 'Send Now' }).check();
  await expect(modal.getByRole('combobox')).toHaveCount(0);
  await expect(modal.getByRole('link', { name: 'How it works' })).toBeVisible();
  await capture(page, '6-record-action');
  await page.setViewportSize({ width: 320, height: 760 });
  await page.evaluate("document.documentElement.dir = 'rtl'");
  if (shots)
    await page.screenshot({
      path: join(shots, '6-record-action-phone-rtl.png'),
      animations: 'disabled',
    });
  await modal.getByRole('button', { name: `About ${isolatedName('Guidance')}` }).click();
  await expect(page.getByRole('tooltip')).toContainText('tone, pace');
  await page.keyboard.press('Escape');
  await expect(guidance).toBeVisible();
  await guidance.fill('עדיף בבוקר');
  await expect(startJob).toBeInViewport();
  expect(
    await page.evaluate(
      `(() => {const el = document.querySelector('[role="dialog"]'); return el.scrollWidth <= el.clientWidth})()`,
    ),
  ).toBe(true);
  await startJob.click();
  await expect(modal.getByText('Started.')).toBeVisible();
  expect(await sql`select input from jobs where focus_record_id=${record.id}`).toEqual([
    { input: { guidance: 'עדיף בבוקר', sendNow: true } },
  ]);

  await request(`/v1/jobs/${jobId}/stop`, {});
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app}/jobs/${jobId}`);
  await expect(page.getByText(/Stopped on request/).first()).toBeVisible();
  if (process.env.RETAINER_CLI_SCREENSHOT_DIR)
    await page.screenshot({
      path: join(process.env.RETAINER_CLI_SCREENSHOT_DIR, 'job-stopped-on-request.png'),
    });
});
