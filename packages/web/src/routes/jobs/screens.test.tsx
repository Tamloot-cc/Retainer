import type {
  AutomationChangeReceipt,
  AutomationDetail,
  AutomationOverview,
  AutomationStatus,
  JobBulkReview,
  JobDraftReview,
  JobPlan,
  JobPlanDetail,
  JobPlanStats,
  JobPlanVersion,
  JobView,
  SchemaDescription,
  Session,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { renderLocalized as render } from '../../test-render.js';
import { DeveloperContext } from '../../ui/view-level.js';
import { AutomationPage } from '../automations/one-page.js';
import { AutomationsPage } from '../automations/page.js';
import { router } from '../extensions/test-router.js';
import { JobBulkReviewPage } from './bulk-review.js';
import { StoredJobDraftCard } from './draft-review.js';
import { focusWords } from './plain.js';
import { JobPlanPage } from './plan.js';
import { usePlanControls } from './plan-controls.js';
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
  return render(
    <DeveloperContext.Provider value={{ level: 'off', set: () => {} }}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <WorkspaceContext.Provider
          value={{ session, schema: { objects: [] } as unknown as SchemaDescription }}
        >
          {children}
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DeveloperContext.Provider>,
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
  actions: extra.error
    ? { retry: { ok: true } }
    : { retry: { ok: false, code: 'job_not_failing' } },
  stateReason: null,
  error: null,
  startedBy: { type: 'agent', id: 'trigger' },
  startedAt: iso(-48),
  endedAt: null,
  outcome: null,
  timer: { at: iso(30), reason: 'No answer to the first reminder' },
  ...extra,
});

const runFailed = { code: 'run_failed', since: iso(-1), failedRuns: 2, nextTryAt: iso(1) };

const stats = (live: Partial<JobPlanStats['live']>, ended: JobPlanStats['ended'] = []) => ({
  live: { running: 0, waiting: 0, needs_you: 0, ...live },
  failing: 0,
  ended,
  sendsLast30Days: 31,
  lastSendAt: iso(-1),
});

function JobPlanControls({ plan, live = 0 }: { plan: JobPlanDetail; live?: number }) {
  const { controls, feedback } = usePlanControls({
    plan,
    live,
    focus: focusWords(new Map(), undefined),
  });
  return (
    <>
      {controls}
      {feedback}
    </>
  );
}

beforeEach(() => {
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue({
    timeZone: 'UTC',
    objects: [],
    member: null,
    model: false,
    agent: false,
    calendar: true,
    calls: null,
    inboundCalls: null,
    pages: [],
    tools: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  router.reset();
});

it('groups what needs attention by automation, one action per line', async () => {
  const failingPlan = {
    ref: { kind: 'plan' as const, id: 'clinic' },
    usage: { phone: false, agent: false, llm: false },
    name: 'Pre-treatment follow-up',
    description: null,
    recordLabel: null,
    state: 'active' as const,
    start: { kind: 'schedule' as const, at: iso(30) },
    attention: ['failing' as const],
    attentionCounts: { failing: 1 },
    activeVersionId: 'clinic-v1',
    actions: { retry: { ok: true as const }, stop: { ok: true as const } },
    exceptions: [
      {
        ref: { kind: 'job' as const, id: 'noa' },
        recordLabel: 'Patient Noa',
        jobId: 'noa',
        actions: { retry: { ok: true as const } },
        attention: ['failing' as const],
      },
    ],
    counts: { active: 13, attention: 1 },
    lastRunAt: iso(-1),
  };
  const list = vi.spyOn(api, 'listAutomations').mockImplementation(async ({ view } = {}) => ({
    items:
      view === 'attention'
        ? [failingPlan]
        : [{ ...failingPlan, attention: [], attentionCounts: {}, exceptions: [] }],
    nextCursor: null,
    unavailable: [],
    attentionCount: view === 'attention' ? 1 : undefined,
  }));
  const retry = vi.spyOn(api, 'retryJob').mockResolvedValue({} as never);
  const jobs = vi.spyOn(api, 'jobs');
  show(<AutomationsPage />);
  const group = await screen.findByRole('list', { name: 'Needs you' });
  expect(within(group).getByRole('link', { name: 'Pre-treatment follow-up' })).toBeTruthy();
  expect(within(group).getByText(/has an error/).textContent).toBe('Patient Noa has an error');
  expect(within(group).getByRole('link', { name: 'Patient Noa' }).getAttribute('href')).toBe(
    '/jobs/noa',
  );
  fireEvent.click(within(group).getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(retry).toHaveBeenCalledWith('noa'));
  const rows = await screen.findByRole('list', { name: 'Automations' });
  expect(within(rows).getByRole('link', { name: 'Pre-treatment follow-up' })).toBeTruthy();
  expect(within(rows).getByText('13')).toBeTruthy();
  expect(jobs).not.toHaveBeenCalled();
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ view: 'attention' }));
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ view: 'active' }));
});

it('says how many a bulk retry put back, keeps Retry for the rest, and answers questions where they are', async () => {
  const two = ['noa', 'eli'].map((id) => ({
    ref: { kind: 'job' as const, id },
    recordLabel: `Patient ${id}`,
    attention: ['failing' as const],
  }));
  const asked = {
    ref: { kind: 'question' as const, id: 'q1' },
    recordLabel: 'Patient dan',
    attention: ['external_action' as const],
  };
  const failingPlan = {
    ref: { kind: 'plan' as const, id: 'clinic' },
    usage: { phone: false, agent: false, llm: false },
    name: 'Pre-treatment follow-up',
    description: null,
    recordLabel: null,
    state: 'active' as const,
    start: { kind: 'schedule' as const },
    attention: ['failing' as const, 'external_action' as const],
    attentionCounts: { failing: 2, external_action: 1 },
    activeVersionId: 'clinic-v1',
    actions: { retry: { ok: true as const }, stop: { ok: true as const } },
    exceptions: [...two, asked],
    counts: { active: 5, attention: 3 },
  };
  vi.spyOn(api, 'listAutomations').mockImplementation(async ({ view } = {}) => ({
    items: view === 'attention' ? [failingPlan] : [],
    nextCursor: null,
    unavailable: [],
  }));
  vi.spyOn(api, 'jobPlan').mockResolvedValue(detail());
  const bulk = vi
    .spyOn(api, 'retryJobPlanJobs')
    .mockResolvedValue({ planId: 'clinic', affectedJobs: 1 });
  show(<AutomationsPage />);
  const group = await screen.findByRole('list', { name: 'Needs you' });
  // An uncertain send behind a question opens that job's plan, not the question.
  expect(within(group).getByRole('link', { name: 'Check message' }).getAttribute('href')).toBe(
    '/automations/clinic',
  );
  fireEvent.click(within(group).getByRole('button', { name: 'Retry all 2' }));
  await waitFor(() => expect(bulk).toHaveBeenCalledWith('clinic', 'clinic-v1'));
  expect((await within(group).findByRole('status')).textContent).toBe('1 is back in line.');
  expect(within(group).getByRole('button', { name: 'Retry all 2' })).toBeTruthy();
});

it('shows exact attention counts even when a reason has no sampled jobs', async () => {
  const item = {
    ref: { kind: 'plan' as const, id: 'clinic' },
    usage: { phone: false, agent: false, llm: false },
    name: 'Pre-treatment follow-up',
    description: null,
    recordLabel: null,
    state: 'active' as const,
    start: { kind: 'schedule' as const },
    attention: ['failing' as const, 'question' as const],
    attentionCounts: { failing: 30, question: 5 },
    activeVersionId: 'clinic-v1',
    actions: { retry: { ok: true as const }, stop: { ok: true as const } },
    exceptions: Array.from({ length: 5 }, (_, i) => ({
      ref: { kind: 'job' as const, id: String(i) },
      jobId: String(i),
      recordLabel: `Patient ${i}`,
      attention: ['failing' as const],
    })),
  };
  vi.spyOn(api, 'listAutomations').mockImplementation(async ({ view } = {}) => ({
    items: view === 'attention' ? [item] : [],
    nextCursor: null,
    unavailable: [],
  }));
  show(<AutomationsPage />);
  const group = await screen.findByRole('list', { name: 'Needs you' });
  expect(group.textContent).toContain('30 in progress');
  expect(group.textContent).toContain('5 in progress have questions for you');
});

it.each([
  { allowed: false, jobs: 1, bulk: true, label: null },
  { allowed: true, jobs: 2, bulk: false, label: 'Retry 2' },
])(
  'respects individual retry permissions for $jobs jobs with errors',
  async ({ allowed, jobs, bulk, label }) => {
    const failingPlan = {
      ref: { kind: 'plan' as const, id: 'clinic' },
      usage: { phone: false, agent: false, llm: false },
      name: 'Pre-treatment follow-up',
      description: null,
      recordLabel: null,
      state: 'active' as const,
      start: { kind: 'schedule' as const },
      attention: ['failing' as const],
      attentionCounts: { failing: jobs },
      activeVersionId: 'clinic-v1',
      actions: {
        retry: bulk ? { ok: true as const } : { ok: false as const, code: 'forbidden' },
        stop: { ok: false as const, code: 'forbidden' },
      },
      exceptions: Array.from({ length: jobs }, (_, i) => ({
        ref: { kind: 'job' as const, id: String(i) },
        jobId: String(i),
        recordLabel: `Patient ${i}`,
        attention: ['failing' as const],
        actions: {
          retry: allowed ? { ok: true as const } : { ok: false as const, code: 'job_time_limit' },
        },
      })),
    };
    vi.spyOn(api, 'listAutomations').mockImplementation(async ({ view } = {}) => ({
      items: view === 'attention' ? [failingPlan] : [],
      nextCursor: null,
      unavailable: [],
    }));
    const individual = vi.spyOn(api, 'retryJob').mockResolvedValue({} as never);
    const bulkRetry = vi.spyOn(api, 'retryJobPlanJobs');
    show(<AutomationsPage />);
    const group = await screen.findByRole('list', { name: 'Needs you' });
    if (!label) {
      expect(within(group).queryByRole('button', { name: /Retry/ })).toBeNull();
    } else {
      fireEvent.click(within(group).getByRole('button', { name: label }));
      await waitFor(() => expect(individual).toHaveBeenCalledTimes(jobs));
      expect(bulkRetry).not.toHaveBeenCalled();
    }
  },
);

const detail = (extra: Partial<JobPlanDetail> = {}): JobPlanDetail => ({
  ...plan('clinic', { name: 'Pre-treatment follow-up' }),
  canEdit: true,
  actions: { retry: { ok: true }, stop: { ok: true } },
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
      access: [
        {
          kind: 'records',
          objectTypeId: 'patients',
          object: 'Patients',
          actions: ['read'],
          text: 'Read Patients',
        },
      ],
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

const overview = (extra: Partial<AutomationOverview> = {}): AutomationOverview => ({
  id: 'clinic',
  agentId: null,
  planId: 'clinic',
  name: 'Pre-treatment follow-up',
  description: null,
  state: 'on',
  pausedBy: null,
  follows: null,
  channels: [],
  jobs: { active: 4, needsYou: 0, ended: 0 },
  conversations: { email: 0, whatsapp: 0, phone: 0 },
  ...extra,
});

it('shows why an automation paused and what waits, with the controls over all of it', async () => {
  router.params = { id: 'clinic' };
  vi.spyOn(api, 'automationOverview').mockResolvedValue(
    overview({
      state: 'paused',
      pausedBy: 'failures',
      jobs: { active: 5, needsYou: 0, ended: 5 },
    }),
  );
  vi.spyOn(api, 'jobPlan').mockResolvedValue(
    detail({ status: 'paused', pausedReason: 'failures' }),
  );
  vi.spyOn(api, 'jobPlanStats').mockResolvedValue({
    ...stats({ waiting: 5 }, [
      { state: 'done', outcome: 'All pre-treatment tasks are done', count: 4 },
      { state: 'stopped', outcome: null, count: 1 },
    ]),
    failing: 2,
  });
  vi.spyOn(api, 'jobs').mockImplementation(async (options = {}) => ({
    items: options.failing ? [job('noa', { error: runFailed })] : [job('dana')],
    nextCursor: null,
  }));
  const retry = vi
    .spyOn(api, 'retryJobPlanJobs')
    .mockResolvedValue({ planId: 'clinic', affectedJobs: 2 });
  show(<AutomationPage />);
  expect(
    await screen.findByText('It failed five times in a row, so it paused itself'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Runs\s*5$/ }).getAttribute('aria-current')).toBe(
    'page',
  );
  const people = await screen.findByRole('list', { name: 'In progress' });
  await waitFor(() => expect(within(people).getAllByRole('listitem')).toHaveLength(2));
  const [first, second] = within(people).getAllByRole('listitem');
  expect(first?.textContent).toContain('Patient noa');
  expect(first?.textContent).toContain('Last run failed');
  expect(within(first as HTMLElement).getByRole('button', { name: 'Retry' })).toBeTruthy();
  // It holds the others, so it promises them no next step.
  expect(second?.textContent).toContain('Waits until you resume');
  expect(screen.getByRole('button', { name: 'In progress 5' }).getAttribute('aria-pressed')).toBe(
    'true',
  );
  expect(screen.getByRole('button', { name: 'Ended 5' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
  expect(await screen.findByRole('menuitem', { name: 'Stop all 5 records…' })).toBeTruthy();
  expect(retry).not.toHaveBeenCalled();
});

it('confirms before stopping every live job when the workspace uses accounts', async () => {
  vi.spyOn(api, 'getAutomation').mockResolvedValue({ revision: 'current' } as AutomationDetail);
  const request = vi.spyOn(api, 'requestAutomationChange').mockResolvedValue({
    requestId: 'request',
    revision: 'revision',
    change: { digest: 'digest', impact: { live: 2 } },
  } as AutomationStatus);
  const decide = vi
    .spyOn(api, 'decideAutomationChange')
    .mockResolvedValue({ stopped: 2 } as AutomationChangeReceipt);
  render(
    <DeveloperContext.Provider value={{ level: 'off', set: () => {} }}>
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider
          value={{
            session: admin,
            schema: { objects: [] } as unknown as SchemaDescription,
            accounts: {} as never,
          }}
        >
          <JobPlanControls plan={detail()} live={2} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DeveloperContext.Provider>,
  );
  const open = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Stop all 2 records…' }));
  };
  await open();
  await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(request).not.toHaveBeenCalled();
  await open();
  await userEvent.click(await screen.findByRole('button', { name: 'Stop all 2 records' }));
  expect(await screen.findByText('2 records stopped')).toBeTruthy();
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'stop', component: { kind: 'plan' } }),
  );
  expect(decide).toHaveBeenCalledWith(
    'request',
    expect.objectContaining({ decision: 'approve', impact: 'digest' }),
  );

  // More jobs started while the dialog was open: the person reviews the new count.
  request.mockResolvedValue({
    requestId: 'grown',
    revision: 'revision',
    change: { digest: 'digest', impact: { live: 22 } },
  } as AutomationStatus);
  const status = vi.spyOn(api, 'getAutomationStatus').mockReturnValue(new Promise(() => {}));
  await open();
  await userEvent.click(await screen.findByRole('button', { name: 'Stop all 2 records' }));
  await waitFor(() => expect(status.mock.lastCall?.[0]).toBe('grown'));
  expect(decide).toHaveBeenCalledTimes(1);
});

it('says what starts it, what each check did and its limits, from its own data', async () => {
  router.params = { id: 'clinic' };
  router.search = { tab: 'setup', section: 'starts' };
  vi.spyOn(api, 'automationOverview').mockResolvedValue(overview());
  vi.spyOn(api, 'jobPlan').mockResolvedValue(detail());
  vi.spyOn(api, 'jobPlanStats').mockResolvedValue(stats({ waiting: 3 }));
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
  const starts = show(<AutomationPage />);
  const section = await screen.findByRole('region', { name: 'Starts and ends' });
  expect(within(section).getByText('Every pre-treatment task is done')).toBeTruthy();
  expect(within(section).getByText('Every Sun–Thu at 9:00')).toBeTruthy();
  expect(
    within(section).getByText(
      'Starts for each record. Up to 100 at a time; never twice for the same record.',
    ),
  ).toBeTruthy();
  expect(within(section).getByRole('button', { name: 'Turn off' })).toBeTruthy();
  fireEvent.click(within(section).getByText('Recent checks'));
  expect(
    await screen.findByText('Matches 7 records now. The next run would start 2.'),
  ).toBeTruthy();
  expect(await screen.findByText('Started 3')).toBeTruthy();
  expect(
    screen.getByText(
      '60 records matched. Skipped: 20 records already in progress; 1 record matched the stop rule.',
    ),
  ).toBeTruthy();
  starts.unmount();

  router.search = { tab: 'setup', section: 'limits' };
  const limits = show(<AutomationPage />);
  expect(await screen.findByText('Per record: up to 40 runs and 45 days.')).toBeTruthy();
  expect(
    screen.getByText(
      'At least 3 days between its own messages. Answers to a reply go out at once.',
    ),
  ).toBeTruthy();
  limits.unmount();

  router.search = { tab: 'setup', section: 'changes' };
  show(<AutomationPage />);
  expect(
    (await screen.findByRole('link', { name: 'Full plan and code' })).getAttribute('href'),
  ).toBe('/jobs/plans/clinic?version=clinic-v1');
});

it('names a waiting version’s changes and how many it applies to', async () => {
  router.params = { id: 'clinic' };
  vi.spyOn(api, 'automationOverview').mockResolvedValue(overview());
  const first = detail().versions[0];
  if (!first) throw new Error('Missing fixture version');
  vi.spyOn(api, 'jobPlan').mockResolvedValue(
    detail({
      versions: [
        first,
        {
          ...first,
          id: 'clinic-v2',
          number: 2,
          approvedAt: null,
          rules: { sendGapHours: 96 },
          reviewDraftId: 'draft-2',
        },
      ],
    }),
  );
  vi.spyOn(api, 'jobPlanStats').mockResolvedValue(stats({ waiting: 4 }));
  vi.spyOn(api, 'jobs').mockResolvedValue({
    items: [job('dana', { timer: { at: iso(12), reason: 'No answer to the first reminder' } })],
    nextCursor: null,
  });
  show(<AutomationPage />);
  const strip = await screen.findByRole('region', { name: 'Changes to approve' });
  expect(
    await within(strip).findByText(
      'Waits 4 days between messages instead of 3 days. Applies to the 4 records in progress at their next look.',
    ),
  ).toBeTruthy();
  expect(within(strip).getByRole('link', { name: 'Review changes' }).getAttribute('href')).toBe(
    '/automations/decide/draft-2?kind=job',
  );
  const people = await screen.findByRole('list', { name: 'In progress' });
  expect(people.textContent).toContain('No answer to the first reminder');
  expect(people.textContent).toMatch(/[Tt]oday|[Tt]omorrow/);
});

it('offers no review of a version a newer one replaced while it is still checked', async () => {
  router.params = { id: 'clinic' };
  vi.spyOn(api, 'automationOverview').mockResolvedValue(overview());
  const first = detail().versions[0];
  if (!first) throw new Error('Missing fixture version');
  const waiting = { ...first, approvedAt: null, rules: { sendGapHours: 96 } };
  vi.spyOn(api, 'jobPlan').mockResolvedValue(
    detail({
      versions: [
        first,
        { ...waiting, id: 'clinic-v2', number: 2, reviewDraftId: 'draft-2' },
        { ...waiting, id: 'clinic-v3', number: 3, validation: { status: 'pending' } },
      ],
    }),
  );
  vi.spyOn(api, 'jobPlanStats').mockResolvedValue(stats({ waiting: 4 }));
  vi.spyOn(api, 'jobs').mockResolvedValue({ items: [job('dana')], nextCursor: null });
  show(<AutomationPage />);
  await screen.findByRole('list', { name: 'In progress' });
  expect(screen.queryByRole('region', { name: 'Changes to approve' })).toBeNull();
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
    await screen.findByRole('list', { name: 'Automations on this record' }),
  ).getAllByRole('listitem');
  expect(rows[0]?.textContent).toContain('Pre-treatment follow-up');
  expect(rows[0]?.textContent).toContain('Next look tomorrow');
  expect(rows[0]?.textContent).toContain('No answer to the first reminder');
  expect(rows[1]?.textContent).toContain('Converted: call booked by the rep');
  expect(jobs).toHaveBeenCalledWith(
    expect.objectContaining({ focusRecordId: 'dana', ended: false }),
  );
});

it('shows a job’s error and its next try instead of its next look', async () => {
  vi.spyOn(api, 'jobs').mockImplementation(async ({ ended } = {}) => ({
    items: ended ? [] : [job('failing', { error: runFailed })],
    nextCursor: null,
  }));
  show(<RecordJobs recordId="dana" />);
  const [row] = within(
    await screen.findByRole('list', { name: 'Automations on this record' }),
  ).getAllByRole('listitem');
  expect(row?.textContent).toContain('Waiting');
  expect(row?.textContent).toContain('Last run failed');
  expect(row?.textContent).toContain('It tries again');
  expect(row?.textContent).not.toContain('Next look');
});

it('keeps the selected filter and shows a retry when the automation read fails', async () => {
  router.search = { filter: 'active', q: 'handoff' };
  vi.spyOn(api, 'listAutomations').mockRejectedValue(new Error('Server unavailable'));
  show(<AutomationsPage />);
  expect(await screen.findByText('Couldn’t load automations')).toBeTruthy();
  expect(screen.queryByText('No active automations')).toBeNull();
  expect(api.listAutomations).toHaveBeenCalledWith(
    expect.objectContaining({ view: 'active', q: 'handoff' }),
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
  expect(await screen.findByText('New instructions')).toBeTruthy();
  expect(screen.queryByText(first.goal)).toBeNull();
  const versions = within(screen.getByRole('region', { name: 'Versions' }));
  expect(versions.getByText('Version 2').getAttribute('aria-current')).toBe('true');
  expect(versions.getByRole('link', { name: 'Version 1' }).getAttribute('href')).toBe(
    '/jobs/plans/clinic?version=clinic-v1',
  );
  expect(versions.getByText('Live')).toBeTruthy();
  expect(screen.getByText('Version 1 is live')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Dry run' }));
  expect(
    screen.getByText('Shows what version 2 would do with sample data. Nothing is sent or changed.'),
  ).toBeTruthy();
  expect(
    within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('link', {
      name: 'Automations',
    }),
  ).toBeTruthy();
  expect(
    screen.getAllByText(
      'At least 3 days between its own messages. Answers to a reply go out at once.',
    ).length,
  ).toBeGreaterThan(0);
});

it.each([
  { canGrant: true, granted: false },
  { canGrant: false, granted: false },
  { canGrant: true, granted: true },
])(
  'shows a version read-only regardless of account access ($canGrant, $granted)',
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
    await screen.findByRole('region', { name: 'What it can do' });
    expect(screen.queryByRole('button', { name: /approve|allow account access/i })).toBeNull();
    expect(approve).not.toHaveBeenCalled();
    expect(consent).not.toHaveBeenCalled();
  },
);

it('shows a proposed version read-only and applies it from its decision card with Undo', async () => {
  router.params = { planId: 'clinic' };
  router.search = { version: 'clinic-v2' };
  const [first] = detail().versions;
  if (!first) throw new Error('Missing fixture version');
  const second = {
    ...first,
    id: 'clinic-v2',
    number: 2,
    approvedAt: null as string | null,
    createdAt: iso(0),
    createdBy: { type: 'agent' as const, name: null },
    rules: { sendGapHours: 96 },
    reviewDraftId: 'draft-2',
  };
  const review = {
    draftId: 'draft-2',
    planId: 'clinic',
    versionId: second.id,
    validation: { status: 'valid' },
    reviewPath: '',
    state: 'pending',
    kind: 'shared',
    version: second,
    baseVersionId: first.id,
    activeVersionId: first.id,
    automationRequestId: 'request',
    stale: false,
    liveJobs: 4,
    member: { id: 'ada', name: 'Ada' },
    accounts: [],
    start: null,
    startedJobId: null,
    triggers: [],
    proposals: [],
    canStart: false,
    canApprove: true,
    canActivate: false,
    canPreview: false,
    canDecline: true,
    canUndo: false,
  } as unknown as JobDraftReview;
  let active = first.id;
  vi.spyOn(api, 'jobPlan').mockImplementation(async () =>
    detail({ activeVersionId: active, versions: [first, second] }),
  );
  vi.spyOn(api, 'jobDraftReview').mockImplementation(async () => ({ ...review }));
  vi.spyOn(api, 'publishJobDraft').mockImplementation(async () => {
    active = second.id;
    second.approvedAt = iso(0);
    Object.assign(review, { state: 'approved', activeVersionId: second.id, canUndo: true });
    return {} as never;
  });
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({} as never);
  const details = show(<JobPlanPage />);
  const readOnly = within(await screen.findByRole('region', { name: 'Changes to approve' }));
  expect(readOnly.getByRole('link', { name: 'Review changes' }).getAttribute('href')).toBe(
    '/automations/decide/request',
  );
  expect(readOnly.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  expect(screen.getByText('Proposed by the agent today')).toBeTruthy();
  expect(screen.getByText('Changed')).toBeTruthy();
  expect(screen.getByText('Was: 3 days')).toBeTruthy();
  details.unmount();
  show(<StoredJobDraftCard draftId="draft-2" />);
  const strip = within(await screen.findByRole('region', { name: '1 change from version 1' }));
  expect(
    strip.getByText(
      'Waits 4 days between messages instead of 3 days. Applies to the 4 records in progress at their next look.',
    ),
  ).toBeTruthy();
  expect(strip.getByRole('button', { name: 'Decline' })).toBeTruthy();
  fireEvent.click(strip.getByRole('button', { name: 'Apply changes' }));
  expect(await screen.findByText('Applied just now.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(await screen.findByText(/^Undone\. The version before it is live again/)).toBeTruthy();
  expect(undo).toHaveBeenCalledWith('request');
});

it('asks to start several jobs by name, and closes the question on Decline', async () => {
  router.params = { planId: 'clinic' };
  router.search = { bulkReview: 'review' };
  vi.spyOn(api, 'jobPlan').mockResolvedValue(detail());
  vi.spyOn(api, 'jobBulkReview').mockResolvedValue({
    planId: 'clinic',
    reviewId: 'review',
    input: { expectedVersionId: 'clinic-v1', recordIds: ['a', 'b'], input: {} },
    expiresAt: iso(2),
    status: 'pending',
    receipt: null,
  } as unknown as JobBulkReview);
  vi.spyOn(api, 'prepareJobBulkStart').mockResolvedValue({
    planId: 'clinic',
    versionId: 'clinic-v1',
    approvalProof: 'proof',
    name: 'Pre-treatment follow-up',
    description: 'Emails each patient until they book.',
    goal: 'Book',
    completionCriteria: 'Booked',
    member: { id: 'ada', name: 'Ada' },
    accounts: [{ label: 'ada@example.test', provider: 'gmail' }],
    permissions: [],
    access: [],
    limits: { maxRuns: 40, maxDays: 45, maxSends: 10 },
    input: {},
    records: [
      { requestedId: 'a', id: 'a', label: 'Lior' },
      { requestedId: 'b', id: 'b', label: 'Shira' },
    ],
  });
  const decline = vi.spyOn(api, 'declineJobBulkReview').mockResolvedValue(undefined);
  show(<JobPlanPage />);
  const strip = within(
    await screen.findByRole('region', {
      name: `Start ${isolate('Pre-treatment follow-up')} for 2 records?`,
    }),
  );
  expect(
    strip.getByText(`Emails each patient until they book. From ${isolate('Ada')}’s account.`),
  ).toBeTruthy();
  expect(strip.getByRole('button', { name: 'Start 2' })).toBeTruthy();
  expect(
    within(screen.getByRole('list', { name: 'Records' }))
      .getAllByRole('listitem')
      .map(({ textContent }) => textContent),
  ).toEqual(['LiorStarts at once', 'ShiraStarts at once']);
  expect(await screen.findByRole('region', { name: 'What each one can do' })).toBeTruthy();
  fireEvent.click(strip.getByRole('button', { name: 'Decline' }));
  expect(await screen.findByText('Declined. Nothing started.')).toBeTruthy();
  expect(decline).toHaveBeenCalledWith('clinic', 'review');
});

it('starts nothing while what the jobs can do is unread, and can still decline', async () => {
  router.params = { planId: 'clinic' };
  router.search = { bulkReview: 'review' };
  vi.spyOn(api, 'jobPlan').mockRejectedValue(new Error('Connection lost'));
  vi.spyOn(api, 'jobBulkReview').mockResolvedValue({
    planId: 'clinic',
    reviewId: 'review',
    input: { expectedVersionId: 'clinic-v1', recordIds: ['a'], input: {} },
    expiresAt: iso(2),
    status: 'pending',
    receipt: null,
  } as unknown as JobBulkReview);
  vi.spyOn(api, 'prepareJobBulkStart').mockResolvedValue({
    versionId: 'clinic-v1',
    approvalProof: 'proof',
    records: [{ requestedId: 'a', id: 'a', label: 'Lior' }],
  } as never);
  vi.spyOn(api, 'declineJobBulkReview').mockResolvedValue(undefined);
  show(<JobBulkReviewPage planId="clinic" reviewId="review" />);
  expect(await screen.findByText('Couldn’t load what each one can do')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
  expect(await screen.findByText('Declined. Nothing started.')).toBeTruthy();
});

it('shows the new start rule wherever an edit can be applied', async () => {
  const first = { ...detail().versions[0], source: 'same' } as JobPlanVersion;
  const second = {
    ...first,
    id: 'clinic-v2',
    number: 2,
    approvedAt: null,
    reviewDraftId: 'draft-2',
  } as JobPlanVersion;
  const rule = (id: string, cron: string) => ({
    id,
    mode: 'start' as const,
    status: 'enabled' as const,
    source: { kind: 'schedule' as const, cron },
  });
  const triggers = [rule('weekly', '0 9 * * 1')];
  vi.spyOn(api, 'jobPlan').mockResolvedValue(
    detail({ activeVersionId: first.id, versions: [first, second], triggers }),
  );
  vi.spyOn(api, 'jobDraftReview').mockResolvedValue({
    draftId: 'draft-2',
    planId: 'clinic',
    versionId: second.id,
    validation: { status: 'valid' },
    state: 'pending',
    kind: 'shared',
    version: second,
    baseVersionId: first.id,
    activeVersionId: first.id,
    stale: false,
    member: { id: 'ada', name: 'Ada' },
    accounts: [],
    start: null,
    startedJobId: null,
    triggers,
    proposals: [
      {
        index: 0,
        input: { mode: 'start', source: { kind: 'schedule', cron: '0 * * * *' } },
        triggerId: null,
      },
    ],
    routing: {
      kind: 'replace',
      pending: 'drain',
      work: { captured: 0, sweeps: 0, lateCalls: 0, unread: false },
    },
    canStart: false,
    canApprove: true,
    canActivate: false,
    canPreview: false,
    canDecline: true,
    canUndo: false,
  } as unknown as JobDraftReview);
  router.params = { planId: 'clinic' };
  router.search = { version: second.id };
  show(<JobPlanPage />);
  const starts = within(await screen.findByRole('region', { name: 'When it starts' }));
  expect(starts.getByText(/Every hour/)).toBeTruthy();
  expect(starts.queryByText(/Mon at 9:00/)).toBeNull();
  // The code is the same, so nothing claims its steps changed.
  expect(await screen.findByText('New start rules replace the current ones.')).toBeTruthy();
  cleanup();
  show(<StoredJobDraftCard draftId="draft-2" />);
  const label = await screen.findByText('Starts', { selector: 'dt' });
  expect(label.nextElementSibling?.textContent).toContain('Every hour');
});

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
  expect(
    await screen.findByText(
      'The change could not be confirmed. Check its current state before trying again.',
    ),
  ).toBeTruthy();
  fireEvent.click(button);
  expect((await screen.findByRole('link', { name: 'Open' })).getAttribute('href')).toBe(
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
  const actions = within(screen.getByRole('group', { name: 'Automation actions' }));
  fireEvent.click(actions.getByRole('button', { name: 'Run now' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByRole('textbox', { name: 'Guidance (optional)' }), {
    target: { value: 'Evenings' },
  });
  fireEvent.click(dialog.getByRole('button', { name: 'Run now' }));
  await dialog.findByText(
    'The change could not be confirmed. Check its current state before trying again.',
  );
  fireEvent.click(dialog.getByRole('button', { name: 'Close for now' }));
  fireEvent.click(actions.getByRole('button', { name: 'Check previous run' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try again' }));
  await screen.findByRole('link', { name: 'Open' });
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
