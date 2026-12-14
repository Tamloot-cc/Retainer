import type { JobDraftReview, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { router } from '../extensions/test-router.js';
import { StoredJobDraftCard } from './draft-review.js';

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
    access: ['Search Tasks', 'Read Patients', 'Send Gmail messages from clinic@example.test'],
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
};

it('titles the review card with the plan name and lists its schedule, limits and access plainly', async () => {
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
            scopes: ['read', 'write', 'admin'],
          } as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <StoredJobDraftCard draftId={draft.draftId} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole('heading', { name: 'Pre-treatment reminders' })).toBeTruthy();
  expect(screen.getByText('Shared job plan')).toBeTruthy();
  expect(
    screen.getByText('Emails patients two days before treatment and stops after the visit.'),
  ).toBeTruthy();
  const details = (term: string) => {
    const dt = screen.getByText(term, { selector: 'dt' });
    const dd = dt.nextElementSibling;
    if (!(dd instanceof HTMLElement)) throw new Error(`no value for ${term}`);
    return dd;
  };
  expect(details('When').textContent).toBe('Sun–Thu at 09:00: starts one job each time.');
  expect(screen.queryByText('Rules')).toBeNull();
  expect(details('Instructions').textContent).toBe(draft.version.goal);
  expect(details('Limits').textContent).toBe('Up to 300 emails, 40 runs, 120 days');
  expect(
    within(details('Access'))
      .getAllByRole('listitem')
      .map(({ textContent }) => textContent),
  ).toEqual(['Search Tasks', 'Read Patients', 'Send Gmail messages from clinic@example.test']);
  expect(screen.queryByText('Connected accounts')).toBeNull();
  expect(screen.queryByText(/0 9 \* \* 0-4/)).toBeNull();
});

const patient = 'b1d6f7a0-8f1e-4f53-9f1a-2a8d9c3e4b51';
const task = 'c2e7a8b1-9a2f-4a64-8b2b-3b9e0d4f5c62';

it('says a sweep, its live match count, the rules and the jobs that move, in plain words', async () => {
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
  expect(await screen.findByText(/Matches 60 tasks now/)).toBeTruthy();
  const when = await dd('When');
  expect(when).toContain(
    'Sun–Thu at 09:00, for each task that matches: Kind is any of X-ray or Dentist and Status is not Done: one job for the task’s patient.',
  );
  expect(when).toContain('A patient can get a new job 30 days after the last one ended.');
  expect(when).toContain('At most 100 new jobs each time.');
  // A draft's card counts what matches; how many would start depends on the active rules.
  expect(when).toContain('For example: X-ray for Dana.');
  expect(when).not.toContain('The next run would start');
  expect(preview).toHaveBeenCalledWith(planId, expect.objectContaining({ kind: 'schedule' }));
  expect(await dd('Rules')).toBe(
    'A job stops, and none starts, when its patient matches: Do not contact is Yes or Status is any of In treatment or Not proceeding.' +
      'At least 3 days between emails it sends on its own. An answer to a reply goes out at once.',
  );
  expect(await dd('Live jobs')).toBe('37 live jobs continue on this version at their next run.');
  expect(screen.queryByText(/sweep/i)).toBeNull();
  expect(screen.queryByText(/k_kind|xray|send_gap/)).toBeNull();
});
