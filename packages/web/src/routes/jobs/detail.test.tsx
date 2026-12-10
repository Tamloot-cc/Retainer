import type { JobDetail, SchemaDescription, Session } from '@retainer/shared';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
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
    completionCriteria: 'Dana confirms',
    access: ['Read Patients', 'Send Gmail messages from clinic@example.test'],
    state: 'running',
    focus: null,
    startedBy: { type: 'user', id: 'ada', name: 'Ada' },
    startedAt: now,
    outcome: null,
    stateReason: null,
    endedAt: null,
    expiresAt: now,
    timer: null,
    question: null,
    notes: {},
    limits: { maxRuns: 4, maxDays: 2, maxSends: 1 },
    runsStarted: 1,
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
            operation: 'gmail_send_email',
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
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'workspace' } } as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <JobPage />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  expect(await screen.findByText('Running')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Appointment confirmation' })).toBeTruthy();
  expect(screen.getByText('Asks Dana to confirm and stops when she does.')).toBeTruthy();
  expect(screen.getByText('Confirm the appointment', { selector: 'dd' })).toBeTruthy();
  expect(screen.getByText('Send Gmail messages from clinic@example.test')).toBeTruthy();
  expect(screen.getByText('Read Patients')).toBeTruthy();
  expect(await screen.findByText('No runs yet')).toBeTruthy();
  expect(await screen.findByText('No actions yet')).toBeTruthy();

  settled = true;
  expect(await screen.findByText('Dana confirmed', {}, { timeout: 7000 })).toBeTruthy();
  expect(await screen.findByText('Finished in the worker')).toBeTruthy();
  expect(await screen.findByText('gmail_send_email')).toBeTruthy();
}, 10_000);
