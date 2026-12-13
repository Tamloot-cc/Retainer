import type {
  JobPlan,
  JobPlanDetail,
  JobPlanStats,
  JobView,
  SchemaDescription,
  Session,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { router } from '../extensions/test-router.js';
import { JobsPage } from './list.js';
import { JobPlanPage } from './plan.js';
import { JobPlanControls } from './plan-controls.js';
import { RecordJobs } from './record-start.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

const now = Date.now();
const iso = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
const admin = {
  workspace: { id: 'workspace' },
  actor: { type: 'user', id: 'ada' },
  scopes: ['read', 'write', 'admin'],
  jobsAvailable: true,
} as Session;

function show(children: ReactNode, session: Session = admin) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{ session, schema: { objects: [] } as unknown as SchemaDescription }}
      >
        {children}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

const plan = (id: string, extra: Partial<JobPlan> = {}): JobPlan => ({
  id,
  kind: 'shared',
  status: 'active',
  pausedReason: null,
  activeVersionId: `${id}-v1`,
  name: `Plan ${id}`,
  description: null,
  goal: 'Help',
  createdAt: iso(-100),
  ...extra,
});

const job = (id: string, extra: Partial<JobView> = {}): JobView => ({
  id,
  planId: 'clinic',
  versionId: 'clinic-v1',
  name: 'Pre-treatment follow-up',
  description: null,
  goal: 'Get every consulted patient to book',
  focus: { id: `${id}-record`, label: `Patient ${id}` },
  state: 'waiting',
  stateReason: null,
  startedBy: { type: 'agent', id: 'trigger' },
  startedAt: iso(-48),
  endedAt: null,
  outcome: null,
  timer: { at: iso(30), reason: 'No answer to the first reminder' },
  ...extra,
});

const stats = (live: Partial<JobPlanStats['live']>, ended: JobPlanStats['ended'] = []) => ({
  live: { running: 0, waiting: 0, needs_you: 0, stuck: 0, ...live },
  ended,
  sendsLast30Days: 31,
});

beforeEach(() => {
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue({
    objects: [],
    member: null,
    model: false,
    agent: false,
    calendar: true,
    calls: null,
    tools: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  router.reset();
});

it('lists plans first with live jobs by state, Stuck jobs under their plan, and one-offs apart', async () => {
  const plans = vi.spyOn(api, 'jobPlans').mockImplementation(async ({ kind } = {}) => ({
    items: [
      plan('quiet'),
      plan('clinic', {
        name: 'Pre-treatment follow-up',
        status: 'paused',
        pausedReason: 'failures',
      }),
      plan('solo', { kind: 'one_off' }),
    ].filter((entry) => !kind || entry.kind === kind),
    nextCursor: null,
  }));
  vi.spyOn(api, 'jobPlanStats').mockImplementation(async (id) =>
    id === 'clinic'
      ? stats({ waiting: 12, stuck: 1 }, [{ state: 'done', outcome: 'Booked', count: 9 }])
      : stats({}),
  );
  const jobs = vi.spyOn(api, 'jobs').mockImplementation(async (options = {}) => {
    if (options.planKind === 'one_off')
      return { items: [job('once', { name: 'One-off check', focus: null })], nextCursor: null };
    if (options.planId !== 'clinic') return { items: [], nextCursor: null };
    if (options.state === 'stuck')
      return {
        items: [job('noa', { state: 'stuck', timer: null, stateReason: 'run_failed' })],
        nextCursor: null,
      };
    return { items: [job('dana'), job('noa', { state: 'stuck', timer: null })], nextCursor: null };
  });
  show(<JobsPage />);
  const clinic = await screen.findByRole('region', { name: 'Pre-treatment follow-up' });
  // A plan that paused itself comes first and says why.
  const groups = screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'));
  expect(groups.indexOf('Pre-treatment follow-up')).toBeLessThan(groups.indexOf('Plan quiet'));
  expect(within(clinic).getByText('Paused after failures')).toBeTruthy();
  expect(await within(clinic).findByText('1 stuck')).toBeTruthy();
  expect(within(clinic).getByText('12 waiting')).toBeTruthy();
  // The Stuck job is listed first, once, with its reason.
  const rows = within(await within(clinic).findByRole('list', { name: /Jobs of/ })).getAllByRole(
    'listitem',
  );
  expect(rows[0]?.textContent).toContain('Patient noa');
  expect(rows[0]?.textContent).toContain('Its runs failed twice in a row');
  expect(clinic.textContent).not.toContain('run_failed');
  expect(rows).toHaveLength(1);
  expect(
    jobs.mock.calls
      .filter(([options]) => options?.planId === 'clinic')
      .map(([options]) => options?.state),
  ).toEqual(['stuck']);
  expect(within(clinic).getByRole('link', { name: 'See all 22 jobs' })).toBeTruthy();
  expect(await screen.findByText('One-off check')).toBeTruthy();
  expect(screen.queryByText('Plan solo')).toBeNull();
  expect(jobs).toHaveBeenCalledWith(expect.objectContaining({ planKind: 'one_off' }));
  expect(plans).toHaveBeenCalledWith(expect.objectContaining({ kind: 'shared' }));
});

const detail = (extra: Partial<JobPlanDetail> = {}): JobPlanDetail => ({
  ...plan('clinic', { name: 'Pre-treatment follow-up' }),
  canEdit: true,
  versions: [
    {
      id: 'clinic-v1',
      planId: 'clinic',
      number: 1,
      name: 'Pre-treatment follow-up',
      description: null,
      goal: 'Get every consulted patient to book',
      completionCriteria: 'Every pre-treatment task is done',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      grantCeiling: { records: [], tools: [], model: false },
      limits: { maxRuns: 40, maxDays: 45, maxSends: 10 },
      rules: { sendGapHours: 72 },
      intentSteps: {},
      validation: { status: 'valid' },
      permissions: [],
      access: ['Read Patients'],
      approvalDigest: 'digest',
      approvedAt: iso(-200),
      withdrawnAt: null,
    },
  ],
  triggers: [
    {
      id: 'sweep',
      status: 'enabled',
      mode: 'start',
      keyMode: 'record',
      source: {
        kind: 'schedule',
        cron: '0 9 * * 0-4',
        records: { objectTypeId: 'task', reenter: 'never' },
      },
    },
  ],
  ...extra,
});

it('shows why a plan paused, its rules, its last checks and the controls over all its jobs', async () => {
  router.params = { planId: 'clinic' };
  vi.spyOn(api, 'jobPlan').mockResolvedValue(
    detail({ status: 'paused', pausedReason: 'failures' }),
  );
  vi.spyOn(api, 'jobPlanStats').mockResolvedValue(
    stats({ waiting: 3, stuck: 2 }, [
      { state: 'done', outcome: 'All pre-treatment tasks are done', count: 4 },
      { state: 'stopped', outcome: null, count: 1 },
    ]),
  );
  vi.spyOn(api, 'previewJobTrigger').mockResolvedValue({ matched: 7, wouldStart: 2, sample: [] });
  vi.spyOn(api, 'jobPlanSweeps').mockResolvedValue({
    items: [
      {
        id: 's1',
        triggerId: 'sweep',
        tickAt: iso(-2),
        matched: 60,
        started: 3,
        skippedLive: 20,
        skippedStop: 1,
        skippedReentry: 0,
        capped: 0,
        startedAt: iso(-2),
        finishedAt: iso(-2),
      },
    ],
    nextCursor: null,
  });
  vi.spyOn(api, 'jobs').mockImplementation(async (options = {}) => ({
    items:
      options.state === 'stuck'
        ? [job('noa', { state: 'stuck', timer: null, stateReason: 'run_failed' })]
        : [job('dana')],
    nextCursor: null,
  }));
  const retry = vi
    .spyOn(api, 'retryJobPlanJobs')
    .mockResolvedValue({ planId: 'clinic', affectedJobs: 2 });
  show(<JobPlanPage />);
  expect(await screen.findByText('Paused after five failed runs.')).toBeTruthy();
  expect(
    screen.getByText(/ask the agent to fix the plan, approve the fix, then resume/i),
  ).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Details' }).getAttribute('href')).toBe(
    '/jobs/plans/clinic?version=clinic-v1',
  );
  fireEvent.click(screen.getByText(/Triggers and recent checks/));
  expect(
    await screen.findByText('Matches 7 records now. The next run would start 2 jobs.'),
  ).toBeTruthy();
  expect(await screen.findByText('Started 3 jobs')).toBeTruthy();
  expect(
    screen.getByText(
      '60 records matched. Skipped: 20 records already had a live job; 1 record matched the stop rule.',
    ),
  ).toBeTruthy();
  expect(await screen.findByText('4 done: All pre-treatment tasks are done')).toBeTruthy();
  const stuck = await screen.findByRole('list', { name: 'Stuck jobs' });
  expect(within(stuck).getByText(/Its runs failed twice in a row/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry 2 stuck jobs' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByText('2 jobs put back in line')).toBeTruthy();
  expect(retry).toHaveBeenCalledWith('clinic', 'clinic-v1');
  expect(screen.getByRole('button', { name: 'Stop 5 live jobs' })).toBeTruthy();
  expect(screen.queryByText(/sweep|send_gap|0 9 \* \* 0-4/i)).toBeNull();
});

it('lists a record’s jobs with live ones first, each with its plan and next look', async () => {
  const jobs = vi.spyOn(api, 'jobs').mockImplementation(async ({ ended } = {}) => ({
    items: ended
      ? [
          job('old', {
            name: 'Lead chase',
            state: 'done',
            timer: null,
            endedAt: iso(-24),
            outcome: 'Converted: call booked by the rep',
          }),
        ]
      : [job('now', { name: 'Pre-treatment follow-up' })],
    nextCursor: null,
  }));
  show(<RecordJobs recordId="dana" />);
  const rows = within(
    await screen.findByRole('list', { name: 'Jobs on this record' }),
  ).getAllByRole('listitem');
  expect(rows[0]?.textContent).toContain('Pre-treatment follow-up');
  expect(rows[0]?.textContent).toContain('Next look tomorrow');
  expect(rows[0]?.textContent).toContain('No answer to the first reminder');
  expect(rows[1]?.textContent).toContain('Converted: call booked by the rep');
  expect(jobs).toHaveBeenCalledWith(
    expect.objectContaining({ focusRecordId: 'dana', ended: false }),
  );
});

it('promises no next look for a Stuck job, whose timer waits for a retry', async () => {
  vi.spyOn(api, 'jobs').mockImplementation(async ({ ended } = {}) => ({
    items: ended ? [] : [job('stuck', { name: 'Pre-treatment follow-up', state: 'stuck' })],
    nextCursor: null,
  }));
  show(<RecordJobs recordId="dana" />);
  const [row] = within(
    await screen.findByRole('list', { name: 'Jobs on this record' }),
  ).getAllByRole('listitem');
  expect(row?.textContent).toContain('Stuck');
  expect(row?.textContent).not.toContain('Next look');
});

it('lists live jobs whose plan the list no longer shows, and stops loading when one-offs fail', async () => {
  vi.spyOn(api, 'jobPlans').mockResolvedValue({ items: [], nextCursor: null });
  vi.spyOn(api, 'jobs').mockImplementation(async (options = {}) => {
    if (options.planKind === 'one_off') throw new Error('Server unavailable');
    return {
      items: [job('kept', { name: 'Archived follow-up', planId: 'gone' })],
      nextCursor: null,
    };
  });
  show(<JobsPage />);
  const other = await screen.findByRole('list', { name: 'Other live jobs' });
  expect(within(other).getByText('Archived follow-up')).toBeTruthy();
  expect(screen.queryByText('Loading jobs…')).toBeNull();
  expect(screen.queryByText('No jobs yet')).toBeNull();
  expect(api.jobs).toHaveBeenCalledWith(
    expect.objectContaining({ planHidden: true, ended: false }),
  );
});

it('opens only the requested version and scopes its dry run to that version', async () => {
  router.params = { planId: 'clinic' };
  router.search = { version: 'clinic-v2' };
  const first = detail().versions[0];
  if (!first) throw new Error('Missing fixture version');
  vi.spyOn(api, 'jobPlan').mockResolvedValue(
    detail({
      versions: [
        first,
        { ...first, id: 'clinic-v2', number: 2, goal: 'New instructions', approvedAt: null },
      ],
    }),
  );
  show(<JobPlanPage />);
  expect(await screen.findByRole('button', { name: 'Dry run v2' })).toBeTruthy();
  expect(screen.queryByText(first.goal)).toBeNull();
  expect(screen.getByText('New instructions')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Dry run v1' })).toBeNull();
  expect(
    within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('link', {
      name: 'Jobs',
    }),
  ).toBeTruthy();
  expect(
    screen.getAllByText(
      'At least 3 days between messages it sends on its own. An answer to a reply goes out at once.',
    ).length,
  ).toBeGreaterThan(0);
});

it.each([
  { canGrant: true, granted: false },
  { canGrant: false, granted: false },
  { canGrant: true, granted: true },
])(
  'approves a version only with account access ($canGrant, $granted)',
  async ({ canGrant, granted }) => {
    router.params = { planId: 'clinic' };
    router.search = { version: 'clinic-v2' };
    const first = detail().versions[0];
    if (!first) throw new Error('Missing fixture version');
    const version = {
      ...first,
      id: 'clinic-v2',
      number: 2,
      approvedAt: null,
      consent: { canGrant, granted, member: 'Ada', accounts: [], bindingDigest: 'reviewed' },
    };
    vi.spyOn(api, 'jobPlan').mockResolvedValue(detail({ versions: [first, version] }));
    const consent = vi.spyOn(api, 'consentJobPlanVersion').mockResolvedValue(version);
    const approve = vi.spyOn(api, 'approveJobPlanVersion').mockResolvedValue(version);
    show(<JobPlanPage />);
    const button = await screen.findByRole('button', {
      name: canGrant && !granted ? 'Allow account access and approve' : 'Approve version',
    });
    if (!canGrant && !granted) {
      expect(button.hasAttribute('disabled')).toBe(true);
      expect(screen.getByText('Waiting for account access from Ada')).toBeTruthy();
      fireEvent.click(button);
      expect(approve).not.toHaveBeenCalled();
      expect(consent).not.toHaveBeenCalled();
      return;
    }
    fireEvent.click(button);
    await waitFor(() => expect(approve).toHaveBeenCalledWith('clinic', 'clinic-v2', 'clinic-v1'));
    if (granted) expect(consent).not.toHaveBeenCalled();
    else {
      expect(consent).toHaveBeenCalledWith('clinic', 'clinic-v2', 'reviewed');
      expect(consent).toHaveBeenCalledBefore(approve);
    }
  },
);

it('runs an approved schedule with no inputs in one click, retaining its key across a retry', async () => {
  const run = vi
    .spyOn(api, 'runJobScheduleNow')
    .mockRejectedValueOnce(new Error('Connection interrupted'))
    .mockResolvedValue({ jobId: 'job', receiptId: 'receipt' });
  const plan = detail({
    triggers: [
      {
        id: 'daily',
        mode: 'start',
        status: 'enabled',
        source: { kind: 'schedule', cron: '0 9 * * *' },
      },
    ],
  });
  show(<JobPlanControls plan={plan} />);
  const button = screen.getByRole('button', { name: 'Run now' });
  fireEvent.click(button);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByText('Connection interrupted')).toBeTruthy();
  fireEvent.click(button);
  expect((await screen.findByRole('link', { name: 'Open job' })).getAttribute('href')).toBe(
    '/jobs/job',
  );
  expect(run).toHaveBeenCalledWith(
    'clinic',
    { expectedVersionId: 'clinic-v1', input: {} },
    expect.any(String),
  );
  expect(run.mock.calls[1]).toEqual(run.mock.calls[0]);
  fireEvent.click(button);
  await waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  expect(run.mock.calls[2]?.[2]).not.toBe(run.mock.calls[0]?.[2]);
});

it('replays the same schedule inputs and key after closing an uncertain run', async () => {
  const run = vi
    .spyOn(api, 'runJobScheduleNow')
    .mockRejectedValueOnce(new Error('Connection interrupted'))
    .mockResolvedValueOnce({ jobId: 'job', receiptId: 'receipt' });
  const [version] = detail().versions;
  if (!version) throw new Error('Missing fixture version');
  show(
    <JobPlanControls
      plan={detail({
        triggers: [
          {
            id: 'daily',
            mode: 'start',
            status: 'enabled',
            source: { kind: 'schedule', cron: '0 9 * * *' },
          },
        ],
        versions: [
          {
            ...version,
            consent: {
              canGrant: true,
              granted: true,
              member: 'Ada',
              accounts: [],
              bindingDigest: 'reviewed',
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: { guidance: { type: 'string' } },
            },
          },
        ],
      })}
    />,
  );
  const actions = within(screen.getByRole('group', { name: 'Plan actions' }));
  fireEvent.click(actions.getByRole('button', { name: 'Run now' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByRole('textbox', { name: 'Guidance (optional)' }), {
    target: { value: 'Evenings' },
  });
  fireEvent.click(dialog.getByRole('button', { name: 'Run now' }));
  await dialog.findByText('Connection interrupted');
  fireEvent.click(dialog.getByRole('button', { name: 'Close for now' }));
  fireEvent.click(actions.getByRole('button', { name: 'Check previous run' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try again' }));
  await screen.findByRole('link', { name: 'Open job' });
  expect(run).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenNthCalledWith(
    1,
    'clinic',
    {
      expectedVersionId: 'clinic-v1',
      input: { guidance: 'Evenings' },
    },
    expect.any(String),
  );
  expect(run.mock.calls[1]).toEqual(run.mock.calls[0]);
});
