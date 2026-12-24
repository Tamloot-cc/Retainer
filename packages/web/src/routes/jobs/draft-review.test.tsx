import type { JobDraftReview, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { renderLocalized as render } from '../../test-render.js';
import { router } from '../extensions/test-router.js';
import { JobDraftReviewPage, StoredJobDraftCard } from './draft-review.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

afterEach(() => {
  vi.restoreAllMocks();
  router.reset();
});

const planId = '6b0f1c55-4c55-4b1f-8f0d-2c4f8a3e7d10';
const versionId = '0d2f4f6e-2a8c-4f0a-9d65-7f1b0f3c9e21';
const gmail = '5e3d2c1b-0a9f-4e8d-b7c6-a5f4e3d2c1b0';

const draft: JobDraftReview = {
  draftId: 'a3c9e0d4-62f1-4f5c-9a07-7c2e9f0d1b33',
  planId,
  versionId,
  validation: { status: 'valid' },
  reviewPath: '/app/w/clinic/jobs/drafts/a3c9e0d4-62f1-4f5c-9a07-7c2e9f0d1b33',
  state: 'pending',
  kind: 'shared',
  version: {
    id: versionId,
    planId,
    number: 1,
    name: 'Pre-treatment reminders',
    description: 'Emails patients two days before treatment and stops after the visit.',
    goal: 'Remind each patient with a treatment in the next two days how to prepare.',
    completionCriteria: 'Every patient due this week has been reminded once.',
    source: 'export async function main() {}',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    grantCeiling: {
      records: [],
      model: false,
      tools: [
        {
          operation: 'gmail_send_email',
          role: 'email_send' as const,
          functionId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
          effectClass: 'send',
          inputDigest: 'in',
          outputDigest: 'out',
          registrationId: gmail,
          connection: 'member',
          model: false,
        },
      ],
    },
    limits: { maxRuns: 40, maxDays: 120, maxSends: 300 },
    intentSteps: {},
    validation: { status: 'valid' },
    permissions: ['Search Tasks', 'Read Patients', 'Send Gmail messages'],
    access: [
      {
        kind: 'records',
        objectTypeId: 'tasks',
        object: 'Tasks',
        actions: ['search'],
        text: 'Search Tasks',
      },
      {
        kind: 'records',
        objectTypeId: 'patients',
        object: 'Patients',
        actions: ['read'],
        text: 'Read Patients',
      },
      {
        kind: 'tool',
        operation: 'gmail_send_email',
        role: 'email_send',
        registrationId: 'gmail',
        label: 'Send Gmail messages',
        account: 'clinic@example.test',
        text: 'Send Gmail messages from clinic@example.test',
      },
    ],
    consent: {
      canGrant: true,
      granted: true,
      member: 'Dana',
      accounts: ['clinic@example.test'],
      bindingDigest: 'bound',
    },
    approvalDigest: 'digest',
    approvedAt: null,
    withdrawnAt: null,
  },
  baseVersionId: null,
  activeVersionId: null,
  stale: false,
  member: { id: 'dana', name: 'Dana' },
  accounts: ['clinic@example.test'],
  start: null,
  startedJobId: null,
  triggers: [],
  proposals: [
    {
      index: 0,
      input: { mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 0-4' } },
      triggerId: null,
    },
  ],
  canStart: false,
  canApprove: true,
  canActivate: false,
  canPreview: false,
  canDecline: true,
  canUndo: false,
};

const capabilities = {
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
};

it('asks to turn a draft on, with when it starts, whose account it uses and its limits', async () => {
  vi.spyOn(api, 'jobDraftReview').mockResolvedValue(draft);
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
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: {
            workspace: { id: 'workspace' },
            actor: { type: 'user', id: 'ada' },
            scopes: ['read', 'write', 'admin'],
          } as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <StoredJobDraftCard draftId={draft.draftId} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );

  const card = await screen.findByRole('region', {
    name: `Turn on ${isolate('Pre-treatment reminders')}?`,
  });
  expect(
    within(card).getByText('Emails patients two days before treatment and stops after the visit.'),
  ).toBeTruthy();
  expect(
    within(card).getByText('It starts Sun–Thu at 9:00 and emails records from Dana’s account.'),
  ).toBeTruthy();
  const details = (term: string) =>
    within(card).getByText(term, { selector: 'dt' }).nextElementSibling?.textContent;
  expect(details('Starts')).toBe('Every Sun–Thu at 9:00 · Starts one job each time.');
  expect(details('Uses')).toBe('Dana (clinic@example.test)');
  expect(details('Each record')).toBe('Up to 300 emails over 120 days.');
  expect(within(card).getByRole('button', { name: 'Turn on' })).toBeTruthy();
  expect(within(card).getByRole('button', { name: 'Decline' })).toBeTruthy();
  // A permission list is the server's words, never the reader's.
  expect(within(card).queryByText(/Search Tasks|Read Patients|0 9 \* \* 0-4/)).toBeNull();
});

function showPage(
  review: JobDraftReview,
  extra: Partial<typeof capabilities> = {},
  details = false,
) {
  router.params = { draftId: review.draftId };
  vi.spyOn(api, 'jobDraftReview').mockResolvedValue(review);
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue({ ...capabilities, ...extra });
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: {
            workspace: { id: 'workspace' },
            actor: { type: 'user', id: 'ada' },
            scopes: ['read', 'write', 'admin'],
          } as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        {details ? <JobDraftReviewPage /> : <StoredJobDraftCard draftId={review.draftId} />}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

it('keeps Details read-only and opens the single decision card', async () => {
  showPage(draft, {}, true);
  await screen.findByRole('region', { name: `Turn on ${isolate('Pre-treatment reminders')}?` });
  for (const title of ['When it starts', 'What it does', 'What it can do'])
    expect(screen.getByRole('region', { name: title })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Open decision' }).getAttribute('href')).toBe(
    `/automations/decide/${draft.draftId}?kind=job`,
  );
});

it('turns a first version on from the decision card, then offers Pause', async () => {
  const review = { ...draft };
  const publish = vi.spyOn(api, 'publishJobDraft').mockImplementation(async () => {
    Object.assign(review, { state: 'approved', activeVersionId: versionId });
    return {} as never;
  });
  const pause = vi.spyOn(api, 'pauseJobPlan').mockResolvedValue({} as never);
  showPage(review);
  vi.mocked(api.jobDraftReview).mockImplementation(async () => ({ ...review }));
  const strip = await screen.findByRole('region', {
    name: `Turn on ${isolate('Pre-treatment reminders')}?`,
  });
  fireEvent.click(within(strip).getByRole('button', { name: 'Turn on' }));
  expect(await screen.findByText('On since just now.')).toBeTruthy();
  expect(publish).toHaveBeenCalledOnce();
  expect(screen.getByRole('link', { name: 'Open automation' }).getAttribute('href')).toBe(
    `/jobs/plans/${planId}`,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  expect(await screen.findByText('Paused. It starts nothing until you resume it.')).toBeTruthy();
  expect(pause).toHaveBeenCalledWith(planId, versionId);
});

it('declines the draft it shows', async () => {
  const review = { ...draft };
  const withdraw = vi.spyOn(api, 'declineJobDraft').mockImplementation(async () => {
    Object.assign(review, { state: 'withdrawn', canDecline: false });
  });
  showPage(review);
  vi.mocked(api.jobDraftReview).mockImplementation(async () => ({ ...review }));
  fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
  expect(await screen.findByText('Declined. Nothing changed.')).toBeTruthy();
  expect(withdraw).toHaveBeenCalledWith(draft.draftId);
  expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
});

it('asks the account’s owner before anyone can turn it on', async () => {
  const request = vi.spyOn(api, 'decideJobDraftAccess').mockResolvedValue({} as never);
  showPage({
    ...draft,
    version: {
      ...draft.version,
      consent: {
        canGrant: false,
        granted: false,
        member: 'Dana',
        accounts: ['clinic@example.test'],
        bindingDigest: 'bound',
      },
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: `Ask ${isolate('Dana')} for access` }));
  await waitFor(() => expect(request).toHaveBeenCalledWith(draft.draftId, 'request'));
  expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
});

const patient = 'b1d6f7a0-8f1e-4f53-9f1a-2a8d9c3e4b51';
const task = 'c2e7a8b1-9a2f-4a64-8b2b-3b9e0d4f5c62';

it('says who a sweep starts for and how many match now, in plain words', async () => {
  vi.spyOn(api, 'jobDraftReview').mockResolvedValue({
    ...draft,
    version: {
      ...draft.version,
      rules: {
        stopWhen: {
          objectTypeId: patient,
          filter: {
            or: [{ k_dnc: true }, { k_status: { in: ['in_treatment', 'not_proceeding'] } }],
          },
        },
        sendGapHours: 72,
      },
    },
    liveJobs: 37,
    proposals: [
      {
        index: 0,
        input: {
          mode: 'start',
          source: {
            kind: 'schedule',
            cron: '0 9 * * 0-4',
            records: {
              objectTypeId: task,
              filter: { k_kind: { in: ['xray', 'dentist'] }, k_state: { neq: 'done' } },
              focusField: 'k_person',
              reenter: { afterDays: 30 },
            },
          },
        },
        triggerId: null,
      },
    ],
  });
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue({
    timeZone: 'UTC',
    objects: [
      {
        id: patient,
        name: 'person',
        event: false,
        fields: [
          { key: 'k_dnc', name: 'doNotContact', type: 'boolean' },
          { key: 'k_status', name: 'patientStatus', type: 'select' },
        ],
      },
      {
        id: task,
        name: 'task',
        event: false,
        fields: [
          { key: 'k_kind', name: 'kind', type: 'select' },
          { key: 'k_state', name: 'status', type: 'select' },
          { key: 'k_person', name: 'person', type: 'relation' },
        ],
      },
    ],
    member: null,
    model: false,
    agent: false,
    calendar: true,
    calls: null,
    inboundCalls: null,
    pages: [],
    tools: [],
  });
  const preview = vi.spyOn(api, 'previewJobTrigger').mockResolvedValue({
    matched: 60,
    wouldStart: 23,
    sample: [{ id: 't1', label: 'X-ray for Dana' }],
  });
  const field = (name: string, label: string, type: string, options?: [string, string][]) => ({
    name,
    label,
    type,
    settings: {
      ...(options ? { options: options.map(([value, label]) => ({ value, label })) } : {}),
      ...(type === 'relation' ? { targetObject: 'person' } : {}),
    },
  });
  const schema = {
    objects: [
      {
        nameSingular: 'person',
        labelSingular: 'Patient',
        labelPlural: 'Patients',
        fields: [
          field('doNotContact', 'Do not contact', 'boolean'),
          field('patientStatus', 'Status', 'select', [
            ['in_treatment', 'In treatment'],
            ['not_proceeding', 'Not proceeding'],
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
          ]),
          field('status', 'Status', 'select', [['done', 'Done']]),
          field('person', 'Patient', 'relation'),
        ],
      },
    ],
  } as unknown as SchemaDescription;
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: {
            workspace: { id: 'workspace' },
            actor: { type: 'user', id: 'ada' },
            scopes: ['read', 'write', 'admin'],
          } as Session,
          schema,
        }}
      >
        <StoredJobDraftCard draftId={draft.draftId} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  const dd = async (term: string) => {
    const dt = await screen.findByText(term, { selector: 'dt' });
    return dt.nextElementSibling?.textContent ?? '';
  };
  expect(await screen.findByText(/60 tasks match now/)).toBeTruthy();
  expect(await dd('Starts')).toBe(
    'Every Sun–Thu at 9:00 · Starts a job for each patient with a task where Kind is any of X-ray or Dentist and Status is not Done. Up to 100 at a time; never twice for the same patient within 30 days.',
  );
  expect(preview).toHaveBeenCalledWith(planId, expect.objectContaining({ kind: 'schedule' }));
  expect(screen.queryByText(/sweep/i)).toBeNull();
  expect(screen.queryByText(/k_kind|xray|send_gap/)).toBeNull();
});

it('renders a draft decision from structured access and power even if all English text changes', async () => {
  const review: JobDraftReview = {
    ...draft,
    newPower: [
      {
        code: 'limit',
        key: 'maxSends',
        before: 40,
        after: 60,
        text: 'Raises the limit from 40 to 60 sends',
      },
    ],
  };
  const original = showPage(review);
  expect(await screen.findByText('Raises the limit from 40 to 60 sends')).toBeTruthy();
  const before = original.container.textContent;
  original.unmount();
  const rewritten = showPage({
    ...review,
    version: {
      ...review.version,
      access: review.version.access.map((item) => ({ ...item, text: 'x' })),
    },
    newPower: review.newPower?.map((item) => ({ ...item, text: 'x' })),
  });
  expect(await screen.findByText('Raises the limit from 40 to 60 sends')).toBeTruthy();
  expect(rewritten.container.textContent).toBe(before);
});
