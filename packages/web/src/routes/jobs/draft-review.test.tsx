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
    objects: [],
    member: null,
    model: false,
    agent: false,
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
  expect(details('When').textContent).toBe('Sun–Thu at 09:00');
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
