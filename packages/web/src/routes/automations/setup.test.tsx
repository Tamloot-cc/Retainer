import type { AutomationStatus } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { TemplatePreview } from '../../ui/whatsapp-message.js';
import { AutomationSetup } from './setup.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => vi.fn(),
  useLocation: () => undefined,
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
}));
afterEach(() => vi.restoreAllMocks());

const agent = { kind: 'voice_agent' as const, id: 'voice' };
const voice = { kind: 'voice_agent', state: 'active', ref: agent, proposalId: 'proposal' };
const job = { kind: 'job', state: 'checking', draftId: 'draft' };
const base = {
  requestId: 'request',
  revision: 'r1',
  title: 'Reception',
  intent: 'create',
  ownerId: 'me',
  target: null,
  steps: [voice],
  decisions: [],
  receipts: [],
  preview: null,
  complete: false,
};

function show(change: object) {
  vi.spyOn(api, 'getAutomationStatus').mockResolvedValue({
    ...base,
    ...change,
  } as unknown as AutomationStatus);
  vi.spyOn(api, 'getAutomation').mockResolvedValue({ controls: [] } as never);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext
        value={
          {
            session: { workspace: { id: 'w', slug: 'w' }, actor: { type: 'user', id: 'me' } },
          } as never
        }
      >
        <AutomationSetup requestId="request" inline />
      </WorkspaceContext>
    </QueryClientProvider>,
  );
}

const combined = { jobSetup: { combined: true }, steps: [voice, job] };

it.each([
  ['an Admin', { ...combined, waitingFor: 'admin' }, /waiting for an Admin/],
  ['a number', { ...combined, waitingFor: 'phone_number' }, /needs a phone number/],
  [
    'another member',
    { ...combined, waitingFor: { userId: 'dana', name: 'Dana' } },
    /Waiting for .*Dana/,
  ],
])('says a half-live setup waits for %s', async (_name, change, text) => {
  show(change);
  await screen.findByText(text);
  expect(screen.queryByText(/no longer open/)).toBeNull();
});

it('asks about the plan while an Admin still has to choose the number', async () => {
  const review = vi.spyOn(api, 'jobDraftReview').mockReturnValue(new Promise(() => {}) as never);
  show({
    steps: [voice, { ...job, state: 'needs_approval' }],
    waitingFor: 'admin',
    needsDecision: { path: '/automations/decide/request', summary: 'Call' },
  });
  await vi.waitFor(() => expect(review).toHaveBeenCalled());
  expect(screen.queryByText(/waiting for an Admin/)).toBeNull();
});

it('shows what went wrong instead of a decision that cannot be made', async () => {
  show({
    steps: [{ ...job, state: 'needs_approval' }],
    problem: { code: 'dry_run_failed', message: 'The dry run failed.' },
  });
  await screen.findByText('The dry run failed.');
});

it('says a paused automation is paused, not on', async () => {
  show({ applied: true, complete: true, steps: [{ ...voice, state: 'paused' }] });
  await screen.findByText('Paused');
  expect(screen.queryByText('On')).toBeNull();
});

it('names who answered a moved number before', async () => {
  show({
    applied: true,
    complete: true,
    movedNumber: { number: '+12025550100', from: { agentId: 'b', name: 'Night desk' } },
  });
  await screen.findByText(/Night desk.* answered before/);
});

it('lets each WhatsApp template part choose its own reading direction and keeps repeated replies', () => {
  render(
    <TemplatePreview
      template={{
        kind: 'whatsapp_template',
        templateId: 'reminder',
        name: 'reminder',
        language: 'he',
        text: 'Reminder',
        header: 'Appointment',
        body: 'שלום {{1}}',
        footer: 'Clinic',
        variables: ['1'],
        buttons: [
          { type: 'reply', text: 'אגיע' },
          { type: 'reply', text: 'אגיע' },
        ],
      }}
    />,
  );
  for (const part of ['Appointment', 'שלום {{1}}', 'Clinic', 'אגיע']) {
    expect(screen.getAllByText(part).every((element) => element.dir === 'auto')).toBe(true);
  }
  expect(screen.getAllByText('אגיע')).toHaveLength(2);
});
