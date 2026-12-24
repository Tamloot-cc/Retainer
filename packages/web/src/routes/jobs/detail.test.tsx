import { RetainerApiError } from '@retainer/sdk';
import type { JobDetail, SchemaDescription, Session } from '@retainer/shared';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { DeveloperContext } from '../../ui/view-level.js';
import { router } from '../extensions/test-router.js';
import { JobPage } from './detail.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
  router.reset();
});

it('refreshes a live job and its history through the final background settlement', async () => {
  focusManager.setFocused(true);
  router.params = { jobId: 'job-1' };
  const now = new Date().toISOString();
  const running: JobDetail = {
    id: 'job-1',
    planId: 'plan-1',
    versionId: 'version-1',
    name: 'Appointment confirmation',
    description: 'Asks Dana to confirm and stops when she does.',
    goal: 'Confirm the appointment',
    actions: { retry: { ok: false, code: 'job_not_failing' } },
    completionCriteria: 'Dana confirms',
    access: [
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
    state: 'running',
    focus: null,
    startedBy: { type: 'user', id: 'ada', name: 'Ada' },
    startedAt: now,
    outcome: null,
    stateReason: null,
    error: null,
    endedAt: null,
    expiresAt: now,
    timer: null,
    question: null,
    notes: {},
    limits: { maxRuns: 4, maxDays: 2, maxSends: 1 },
    runsStarted: 1,
    runsUsed: 1,
    calls: false,
    sendCount: 0,
    canControl: true,
  };
  let settled = false;
  vi.spyOn(api, 'job').mockImplementation(async () =>
    settled ? { ...running, state: 'done', endedAt: now, outcome: 'Dana confirmed' } : running,
  );
  vi.spyOn(api, 'jobRuns').mockImplementation(async () => ({
    items: settled
      ? [
          {
            id: 'run-1',
            number: 1,
            state: 'settled',
            claimedAt: now,
            finishedAt: now,
            logLine: 'Finished in the worker',
            changed: true,
            failureCode: null,
            woke: [{ kind: 'start', source: 'manual_start' }],
            settledState: 'done',
            ending: { kind: 'finish', outcome: 'Dana confirmed' },
            finalReason: null,
          },
        ]
      : [],
    nextCursor: null,
  }));
  vi.spyOn(api, 'jobActions').mockImplementation(async () => ({
    items: settled
      ? [
          {
            id: 'action-1',
            runId: 'run-1',
            operation: 'gmail_send_email',
            tool: { registrationId: 'gmail', role: 'email_send' },
            effectClass: 'send',
            status: 'done',
            createdAt: now,
            finishedAt: now,
            errorCode: null,
            retryRequestHash: null,
          },
        ]
      : [],
    nextCursor: null,
  }));
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue(capabilities);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <DeveloperContext.Provider value={{ level: 'off', set: () => {} }}>
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider
          value={{
            session: {
              workspace: { id: 'workspace' },
              actor: { type: 'user', id: 'ada' },
              scopes: ['write'],
            } as Session,
            schema: { objects: [] } as unknown as SchemaDescription,
          }}
        >
          <JobPage />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DeveloperContext.Provider>,
  );
  expect(await screen.findByText('Running')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Appointment confirmation' })).toBeTruthy();
  expect(screen.getByText('Asks Dana to confirm and stops when she does.')).toBeTruthy();
  expect(await screen.findByText('Nothing yet. It starts soon.')).toBeTruthy();

  settled = true;
  expect(await screen.findByText('Finished: Dana confirmed', {}, { timeout: 7000 })).toBeTruthy();
  expect(await screen.findByText('Finished in the worker')).toBeTruthy();
  expect(screen.getByText('Started by a person')).toBeTruthy();
  expect(screen.getByText('Sent an email')).toBeTruthy();
  expect(screen.getByText('Used 1 of 4 runs and 0 of 1 messages.')).toBeTruthy();
  expect(screen.queryByText('gmail_send_email')).toBeNull();
}, 10_000);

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

function renderJob() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <DeveloperContext.Provider value={{ level: 'off', set: () => {} }}>
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider
          value={{
            session: {
              workspace: { id: 'workspace' },
              actor: { type: 'user', id: 'ada' },
              scopes: ['write'],
            } as Session,
            schema: { objects: [] } as unknown as SchemaDescription,
          }}
        >
          <JobPage />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DeveloperContext.Provider>,
  );
}

it('tells one record’s story: what woke each run, what it sent, how it ended and the next look', async () => {
  router.params = { jobId: 'job-2' };
  const at = (day: number, hour = 9) => new Date(Date.UTC(2026, 11, day, hour)).toISOString();
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue(capabilities);
  vi.spyOn(api, 'job').mockResolvedValue({
    id: 'job-2',
    planId: 'plan-1',
    automationPlanId: 'plan-1',
    versionId: 'version-1',
    name: 'Pre-treatment follow-up',
    description: null,
    goal: 'Get Dana to book',
    actions: { retry: { ok: false, code: 'job_not_failing' } },
    completionCriteria: 'All tasks are done',
    access: [],
    state: 'waiting',
    stateReason: null,
    error: null,
    focus: { id: 'dana', label: 'Dana Levi' },
    startedBy: { type: 'agent', id: 'trigger' },
    startedAt: at(6),
    endedAt: null,
    outcome: null,
    expiresAt: at(30),
    timer: { at: at(13), reason: 'Hygienist still open' },
    question: null,
    notes: {},
    limits: { maxRuns: 40, maxDays: 45, maxSends: 10 },
    runsStarted: 2,
    runsUsed: 2,
    calls: false,
    sendCount: 2,
    canControl: false,
  });
  vi.spyOn(api, 'jobRuns').mockResolvedValue({
    items: [
      {
        id: 'run-2',
        number: 2,
        state: 'settled',
        claimedAt: at(8, 14),
        finishedAt: at(8, 14),
        logLine: null,
        changed: true,
        failureCode: null,
        woke: [{ kind: 'reply', source: null }],
        settledState: 'waiting',
        ending: { kind: 'wait', next: { at: at(13), reason: 'Hygienist still open' } },
        finalReason: null,
      },
      {
        id: 'run-1',
        number: 1,
        state: 'settled',
        claimedAt: at(6),
        finishedAt: at(6),
        logLine: null,
        changed: true,
        failureCode: null,
        woke: [{ kind: 'start', source: 'schedule' }],
        settledState: 'waiting',
        ending: { kind: 'wait', next: { at: at(9), reason: 'No answer to the first reminder' } },
        finalReason: null,
      },
    ],
    nextCursor: null,
  });
  const action = (id: string, runId: string, extra: object) => ({
    id,
    runId,
    operation: 'gmail_send_email',
    tool: { registrationId: 'gmail', role: 'email_send' as const },
    effectClass: 'send' as const,
    status: 'done' as const,
    createdAt: at(6),
    finishedAt: at(6),
    errorCode: null,
    retryRequestHash: null,
    ...extra,
  });
  vi.spyOn(api, 'jobActions').mockResolvedValue({
    items: [
      action('a3', 'run-2', {}),
      action('a2', 'run-2', {
        operation: 'google_calendar_create_event',
        tool: { registrationId: 'calendar', role: 'calendar_book' },
      }),
      action('a1', 'run-1', {}),
      action('a0', 'run-1', { status: 'failed', errorCode: 'send_gap' }),
    ],
    nextCursor: null,
  });
  renderJob();
  expect(await screen.findByRole('heading', { name: 'Dana Levi' })).toBeTruthy();
  for (const link of screen.getAllByRole('link', { name: 'Pre-treatment follow-up' }))
    expect(link.getAttribute('href')).toMatch(/^\/automations\/plan-1/);
  expect(await screen.findByText('A reply arrived')).toBeTruthy();
  expect(screen.getByText('Started because the record matched')).toBeTruthy();
  // What each run looked up stays folded until asked for.
  expect(screen.queryByText('Book a calendar entry')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show every step' }));
  expect(screen.getByText('Book a calendar entry')).toBeTruthy();
  expect(screen.getByText('Not sent: too soon after the last message')).toBeTruthy();
  expect(screen.queryByText('send_gap')).toBeNull();
  // The next look is said once, at the top, with why.
  expect(screen.getAllByText(/Hygienist still open/)).toHaveLength(1);
  expect(
    within(screen.getByRole('region', { name: 'What happened' }))
      .getAllByRole('heading', { level: 4 })
      .map(({ textContent }) => textContent),
  ).toEqual(['A reply arrived', 'Started because the record matched']);
  expect(screen.getByText('Booked a calendar entry')).toBeTruthy();
  expect(screen.getByText(/^Didn’t send an email/)).toBeTruthy();
  expect(screen.getByText(/No answer to the first reminder/)).toBeTruthy();
  const runs = screen.getByRole('list', { name: 'What run 1 did' });
  expect(runs.textContent).toContain('Not done');
});

it('answers a question on the job without navigating to the inbox', async () => {
  router.params = { jobId: 'job-3' };
  const now = new Date().toISOString();
  const question = {
    id: 'q',
    job: { id: 'job-3', name: 'Follow up', goal: 'Confirm', description: null },
    record: null,
    question: 'Which day?',
    options: ['Thursday', 'Friday'],
    createdAt: now,
  };
  const answer = vi
    .spyOn(api, 'answerAgentQuestion')
    .mockResolvedValue({ id: 'q', status: 'answered', answerId: 'receipt' });
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue(capabilities);
  vi.spyOn(api, 'job').mockImplementation(async () => ({
    ...question.job,
    planId: 'plan',
    versionId: 'v1',
    actions: { retry: { ok: false, code: 'job_not_failing' } },
    completionCriteria: 'Confirmed',
    access: [],
    state: 'needs_you',
    focus: null,
    startedBy: { type: 'user', id: 'ada' },
    startedAt: now,
    outcome: null,
    stateReason: null,
    error: null,
    endedAt: null,
    expiresAt: now,
    timer: null,
    question: answer.mock.calls.length ? null : question,
    notes: {},
    limits: { maxRuns: 2, maxDays: 1, maxSends: 0 },
    runsStarted: 1,
    runsUsed: 1,
    calls: false,
    sendCount: 0,
    canControl: true,
  }));
  vi.spyOn(api, 'jobRuns').mockResolvedValue({ items: [], nextCursor: null });
  vi.spyOn(api, 'jobActions').mockResolvedValue({ items: [], nextCursor: null });
  renderJob();
  expect(await screen.findByText('The agent asks you')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Friday' }));
  await waitFor(() => expect(answer).toHaveBeenCalledWith('q', { text: '', option: 'Friday' }));
  const given = await screen.findByText(/^You answered:/);
  expect(given.textContent).toBe('You answered: Friday. The agent continues now.');
  expect(given.getAttribute('role')).toBe('status');
  expect(screen.queryByText('Which day?')).toBeNull();
  // Taking it back asks the question again.
  const undo = vi.spyOn(api, 'withdrawAgentAnswer').mockImplementation(async () => {
    answer.mockClear();
  });
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(await screen.findByText('Which day?')).toBeTruthy();
  expect(undo).toHaveBeenCalledWith('q', 'receipt');
  // Own words open a box in place.
  fireEvent.click(screen.getByRole('button', { name: 'Answer in your own words' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
    target: { value: 'Sunday' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
  await waitFor(() => expect(answer).toHaveBeenCalledWith('q', { text: 'Sunday' }));
  // Once the agent has read it, there is nothing left to take back.
  undo.mockRejectedValue(new RetainerApiError(409, 'job_delivery_read', 'already read'));
  fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
  expect(await screen.findByText(/The agent already continued with it/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
});

it('sends a note, says when it is read, takes it back, and confirms a stop', async () => {
  router.params = { jobId: 'job-4' };
  const now = new Date().toISOString();
  vi.spyOn(api, 'jobCapabilities').mockResolvedValue(capabilities);
  const live: JobDetail = {
    id: 'job-4',
    planId: 'plan',
    automationPlanId: 'plan',
    versionId: 'v1',
    name: 'Follow up',
    description: null,
    goal: 'Confirm',
    actions: { retry: { ok: false, code: 'job_not_failing' } },
    completionCriteria: 'Confirmed',
    access: [],
    state: 'waiting',
    focus: { id: 'dana', label: 'Dana Levi' },
    startedBy: { type: 'user', id: 'ada' },
    startedAt: now,
    outcome: null,
    stateReason: null,
    error: null,
    endedAt: null,
    expiresAt: now,
    timer: null,
    question: null,
    notes: {},
    limits: { maxRuns: 2, maxDays: 1, maxSends: 0 },
    runsStarted: 1,
    runsUsed: 1,
    calls: false,
    sendCount: 0,
    canControl: true,
  };
  vi.spyOn(api, 'job').mockResolvedValue(live);
  vi.spyOn(api, 'jobRuns').mockResolvedValue({ items: [], nextCursor: null });
  vi.spyOn(api, 'jobActions').mockResolvedValue({ items: [], nextCursor: null });
  const send = vi.spyOn(api, 'deliverToJob').mockResolvedValue({ receiptId: 'receipt' });
  const back = vi.spyOn(api, 'withdrawJobNote').mockResolvedValue(undefined);
  const stop = vi.spyOn(api, 'stopJob').mockResolvedValue({ ...live, state: 'stopped' });
  renderJob();
  fireEvent.change(
    await screen.findByRole('textbox', { name: 'Tell it something about Dana Levi' }),
    { target: { value: 'She moved' } },
  );
  expect(screen.getByText('The agent reads it right away.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByText('Note sent. The agent reads it right away.')).toBeTruthy();
  expect(send).toHaveBeenCalledWith('job-4', 'She moved', expect.any(String));
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(await screen.findByText('Note taken back. The agent won’t read it.')).toBeTruthy();
  expect(back).toHaveBeenCalledWith('job-4', 'receipt');

  await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
  await userEvent.click(screen.getByRole('menuitem', { name: /^Stop .*…$/ }));
  expect(stop).not.toHaveBeenCalled();
  const dialog = within(await screen.findByRole('dialog', { name: /^Stop .*\?$/ }));
  await userEvent.click(dialog.getByRole('button', { name: /^Stop / }));
  await waitFor(() => expect(stop).toHaveBeenCalledWith('job-4'));
});
