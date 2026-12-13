import type { JobPlanDetail, PreparedJobBatch, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { JobRecordStart } from './record-start.js';

vi.mock('@tanstack/react-router', async (original) => {
  const { mockRouter } = await import('../extensions/test-router.js');
  return mockRouter(original);
});

afterEach(() => vi.restoreAllMocks());

function setup(hasInputs: boolean, single = false) {
  const action = { planId: 'plan', versionId: 'v2', objectTypeId: 'person', label: 'Follow up' };
  const recordIds = single ? ['a'] : ['a', 'b'];
  const plan: JobPlanDetail = {
    id: 'plan',
    kind: 'shared',
    status: 'active',
    activeVersionId: 'v2',
    name: 'Personal follow-up',
    description: null,
    goal: 'Follow up with each person',
    createdAt: '2026-12-09T00:00:00Z',
    triggers: [],
    versions: [
      {
        id: 'v2',
        planId: 'plan',
        number: 2,
        validation: { status: 'valid' },
        permissions: [],
        access: [],
        approvalDigest: 'approved',
        approvedAt: '2026-12-09T00:00:00Z',
        withdrawnAt: null,
        name: 'Personal follow-up',
        description: null,
        goal: 'Follow up with each person',
        completionCriteria: 'They confirm',
        grantCeiling: { records: [], model: false, tools: [] },
        limits: { maxDays: 10, maxRuns: 3, maxSends: 1 },
        intentSteps: {},
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: single
            ? { guidance: { type: 'string', description: 'What to keep in mind' } }
            : hasInputs
              ? { introduction: { type: 'string' }, urgent: { type: 'boolean' } }
              : {},
          required: hasInputs ? ['introduction'] : [],
        },
      },
    ],
  };
  vi.spyOn(api, 'jobPlan').mockResolvedValue(plan);
  const prepared: PreparedJobBatch = {
    planId: 'plan',
    versionId: 'v2',
    approvalProof: 'approval',
    name: 'Personal follow-up',
    description: null,
    goal: 'Follow up with each person',
    completionCriteria: 'They confirm',
    member: { id: 'me', name: 'Casey' },
    accounts: [{ label: 'casey@example.test', provider: 'gmail' }],
    permissions: ['Send Gmail email'],
    access: ['Send Gmail email'],
    limits: { maxRuns: 3, maxDays: 10, maxSends: 1 },
    input: hasInputs ? { introduction: 'Hi there', urgent: false } : {},
    records: [
      { requestedId: 'a', id: 'a', label: 'Dana' },
      ...(single ? [] : [{ requestedId: 'b', id: 'b', label: 'Ari' }]),
    ],
  };
  const prepare = vi.spyOn(api, 'prepareJobBulkStart').mockResolvedValue(prepared);
  const start = vi.spyOn(api, 'startJobsBulk');
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'ws' } } as Session,
          schema: { objects: [] } as never,
        }}
      >
        <JobRecordStart action={action} recordIds={recordIds} onClose={vi.fn()} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );

  return { prepare, start, prepared, recordIds, user };
}

it.each(['blank', 'edited', 'account changed'])(
  'starts from a single contact with optional guidance (%s)',
  async (scenario) => {
    const { prepare, start, prepared, user } = setup(false, true);
    start
      .mockRejectedValueOnce(new Error('Lost response'))
      .mockResolvedValueOnce({ items: [{ recordId: 'a', jobId: 'job-a', receiptId: 'receipt' }] });
    const field = await screen.findByRole('textbox', { name: 'Guidance (optional)' });
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review job' })).toBeNull();
    const button = screen.getByRole('button', { name: 'Start job' });
    const edited = scenario !== 'blank';
    const input: PreparedJobBatch['input'] = edited ? { guidance: 'Evenings' } : {};
    if (edited) {
      await user.type(field, 'Evenings');
      prepare.mockResolvedValueOnce({
        ...prepared,
        input,
        approvalProof: 'updated',
        ...(scenario === 'account changed'
          ? { accounts: [{ label: 'new@example.test', provider: 'gmail' }] }
          : {}),
      });
    }
    expect(start).not.toHaveBeenCalled();
    await user.click(button);
    if (scenario === 'account changed') {
      await screen.findByText('Job details changed. Check the updated details above.');
      expect(screen.getByText(/new@example.test/)).toBeTruthy();
      expect(field).toHaveProperty('value', 'Evenings');
      expect(start).not.toHaveBeenCalled();
      await user.click(button);
    }
    await screen.findByText('Lost response');
    expect(field.matches(':disabled')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Job started');
    expect(prepare).toHaveBeenCalledTimes(edited ? 2 : 1);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledWith(
      'plan',
      {
        recordIds: ['a'],
        expectedVersionId: 'v2',
        input,
        approvalProof: edited ? 'updated' : 'approval',
      },
      expect.any(String),
    );
    expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  },
);

it.each([false, true])(
  'reviews before Start and retries with the same request key (has inputs: %s)',
  async (hasInputs) => {
    const { prepare, start, prepared, user, recordIds } = setup(hasInputs);
    start.mockRejectedValueOnce(new Error('Connection interrupted')).mockResolvedValueOnce({
      items: [
        { jobId: 'job-a', recordId: 'a', receiptId: 'receipt-a' },
        { jobId: 'job-b', recordId: 'b', receiptId: 'receipt-b' },
      ],
    });
    if (hasInputs) {
      await user.type(await screen.findByRole('textbox', { name: 'Introduction' }), 'Hi there');
      await user.click(screen.getByRole('checkbox', { name: 'Urgent (optional)' }));
      await user.selectOptions(screen.getByRole('combobox', { name: 'Urgent value' }), 'false');
      await user.click(screen.getByRole('button', { name: 'Review 2 jobs' }));
      await user.click(await screen.findByRole('button', { name: 'Edit inputs' }));
      expect(screen.getByRole('textbox', { name: 'Introduction' })).toHaveProperty(
        'value',
        'Hi there',
      );
      expect(screen.getByRole('combobox', { name: 'Urgent value' })).toHaveProperty(
        'value',
        'false',
      );
      await user.click(screen.getByRole('button', { name: 'Review 2 jobs' }));
    } else {
      await screen.findByRole('button', { name: 'Start 2 jobs' });
      expect(screen.queryByRole('button', { name: 'Review 2 jobs' })).toBeNull();
    }
    const request = { expectedVersionId: 'v2', recordIds, input: prepared.input };
    expect(prepare).toHaveBeenCalledWith('plan', request);
    const confirm = await screen.findByRole('button', { name: 'Start 2 jobs' });
    const modal = within(screen.getByRole('dialog', { name: 'Follow up' }));
    expect(modal.getByText('Dana')).toBeTruthy();
    expect(modal.getByText('Ari')).toBeTruthy();
    expect(modal.getByText('casey@example.test')).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
    await user.click(confirm);
    expect((await modal.findByRole('alert')).textContent).toBe('Connection interrupted');
    await user.click(confirm);
    expect((await modal.findByRole('link', { name: 'Dana' })).getAttribute('href')).toBe(
      '/jobs/job-a',
    );
    expect(start).toHaveBeenNthCalledWith(
      1,
      'plan',
      { ...request, approvalProof: 'approval' },
      expect.any(String),
    );
    expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  },
);
