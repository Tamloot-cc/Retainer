import { RetainerApiError } from '@retainer/sdk';
import type { JobPlanDetail, PreparedJobBatch, Session } from '@retainer/shared';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { renderLocalized as render } from '../../test-render.js';
import { JobRecordStart } from './record-start.js';

vi.mock('@tanstack/react-router', async (original) => {
  const { mockRouter } = await import('../extensions/test-router.js');
  return mockRouter(original);
});

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
});

function setup(hasInputs: boolean, single = false) {
  const action = { planId: 'plan', versionId: 'v2', objectTypeId: 'person', label: 'Follow up' };
  const recordIds = single ? ['a'] : ['a', 'b'];
  const plan: JobPlanDetail = {
    id: 'plan',
    kind: 'shared',
    status: 'active',
    actions: { retry: { ok: true }, stop: { ok: true } },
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
    scopeProof: 'original-scope',
    name: 'Personal follow-up',
    description: null,
    goal: 'Follow up with each person',
    completionCriteria: 'They confirm',
    member: { id: 'me', name: 'Casey' },
    accounts: [{ label: 'casey@example.test', provider: 'gmail' }],
    permissions: ['Send Gmail email'],
    access: [
      {
        kind: 'tool',
        operation: 'gmail_send_email',
        role: 'email_send',
        registrationId: 'gmail',
        label: 'Send Gmail messages',
        account: null,
        text: 'Send Gmail email',
      },
    ],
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
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: 'always' } } })}
    >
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

it.each(['blank', 'edited', 'account changed', 'same account label'])(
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
    expect(screen.getByText(/^From/).textContent).toBe('From Casey’s account (casey@example.test)');
    expect(screen.getByRole('link', { name: 'How it works' }).getAttribute('href')).toBe(
      '/jobs/plans/plan?tab=how',
    );
    const edited = scenario !== 'blank';
    const scopeChanged = scenario === 'account changed' || scenario === 'same account label';
    const input: PreparedJobBatch['input'] = edited ? { guidance: 'Evenings' } : {};
    if (edited) {
      await user.type(field, 'Evenings');
      prepare.mockResolvedValueOnce({
        ...prepared,
        input,
        approvalProof: 'updated',
        scopeProof: scopeChanged ? 'new-scope' : prepared.scopeProof,
        ...(scenario === 'account changed'
          ? { accounts: [{ label: 'new@example.test', provider: 'gmail' }] }
          : {}),
      });
    }
    expect(start).not.toHaveBeenCalled();
    await user.click(button);
    if (scopeChanged) {
      await screen.findByText('This job changed. Check it again before you start it.');
      const label = scenario === 'account changed' ? 'new@example.test' : 'casey@example.test';
      expect(screen.getByText(new RegExp(label))).toBeTruthy();
      expect(field).toHaveProperty('value', 'Evenings');
      expect(start).not.toHaveBeenCalled();
      await user.click(button);
    }
    await screen.findByText(
      'The change could not be confirmed. Check its current state before trying again.',
    );
    expect(field.matches(':disabled')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Job started.');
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

it('keeps the contact review across window focus and refreshes a rejected proof on request', async () => {
  const { prepare, start, prepared, user } = setup(false, true);
  const input = { guidance: 'Evenings' };
  start
    .mockRejectedValueOnce(
      new RetainerApiError(409, 'job_approval_changed', 'Review this account again'),
    )
    .mockResolvedValueOnce({ items: [{ recordId: 'a', jobId: 'job-a', receiptId: 'receipt' }] });
  const guidance = await screen.findByRole('textbox', { name: 'Guidance (optional)' });
  prepare.mockResolvedValueOnce({ ...prepared, input, approvalProof: 'with-guidance' });
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  expect(prepare).toHaveBeenCalledTimes(1);
  await user.type(guidance, 'Evenings');
  await user.click(screen.getByRole('button', { name: 'Start job' }));
  await screen.findByText(
    'The item changed. Reload its current state and review the change again.',
  );
  prepare.mockResolvedValueOnce({
    ...prepared,
    input,
    approvalProof: 'refreshed',
    scopeProof: 'new-scope',
    accounts: [{ label: 'new@example.test', provider: 'gmail' }],
  });
  await user.click(screen.getByRole('button', { name: 'Review again' }));
  await screen.findByText('This job changed. Check it again before you start it.');
  expect(screen.getByText(/new@example.test/)).toBeTruthy();
  expect(guidance).toHaveProperty('value', 'Evenings');
  expect(guidance.matches(':disabled')).toBe(false);
  expect(start).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Start job' }));
  await screen.findByText('Job started.');
  expect(start).toHaveBeenLastCalledWith(
    'plan',
    { recordIds: ['a'], expectedVersionId: 'v2', input, approvalProof: 'refreshed' },
    start.mock.calls[0]?.[2],
  );
});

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
    expect(modal.getByText(`Start ${isolate('Personal follow-up')} for 2 records?`)).toBeTruthy();
    expect(
      modal.getByText(`Follow up with each person From ${isolate('Casey')}’s account.`, {
        exact: false,
      }),
    ).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
    await user.click(confirm);
    expect((await modal.findByRole('alert')).textContent).toBe(
      'The change could not be confirmed. Check its current state before trying again.',
    );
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
    const stop = vi
      .spyOn(api, 'stopJob')
      .mockRejectedValueOnce(new Error('Busy'))
      .mockResolvedValue({} as never);
    await user.click(modal.getByRole('button', { name: 'Undo' }));
    expect(await modal.findByText('1 job couldn’t be stopped. Try again.')).toBeTruthy();
    await user.click(modal.getByRole('button', { name: 'Undo' }));
    expect(await modal.findByText(/^Stopped all 2 jobs\./)).toBeTruthy();
    // Only the job that failed to stop is asked again.
    expect(stop.mock.calls.map(([id]) => id)).toEqual(['job-a', 'job-b', 'job-a']);
  },
);
