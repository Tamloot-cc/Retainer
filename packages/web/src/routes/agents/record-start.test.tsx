import type { PresentedRecord, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { AgentRecordStart, useAgentStarts } from './record-start.js';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}));
beforeEach(() => navigate.mockReset());
afterEach(() => vi.restoreAllMocks());

const opened = (assignment: string) =>
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({ params: { id: 'agent' }, search: { assignment } }),
  );

function mount() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'w' } } as unknown as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <AgentRecordStart
          start={{
            agentId: 'agent',
            action: { objectTypeId: 'type', label: 'Start follow-up', goal: 'Follow up.' },
          }}
          record={{ id: 'dana', object: 'person', label: 'Dana', fields: {} } as PresentedRecord}
          onClose={onClose}
        />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return onClose;
}
const goal = () => screen.getByRole('textbox', { name: 'What to do' });
const start = () => userEvent.click(screen.getByRole('button', { name: 'Start' }));

it('starts with the edited goal, and trying again repeats the same start', async () => {
  const call = vi
    .spyOn(api, 'startAssignment')
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce({
      assignment: { id: 'one', goal: 'Call Dana.' },
      created: false,
    } as never);
  const onClose = mount();
  expect(screen.getByText('Dana')).toBeTruthy();
  await userEvent.clear(goal());
  await userEvent.type(goal(), 'Call Dana.');
  await start();
  expect(await screen.findByRole('alert')).toBeTruthy();
  await start();
  await vi.waitFor(() => opened('one'));
  expect(onClose).toHaveBeenCalled();
  expect(call.mock.calls[0]).toEqual(call.mock.calls[1]);
  expect(call.mock.calls[0]).toEqual([
    'agent',
    { goal: 'Call Dana.', about: 'dana', key: 'record', idempotencyKey: expect.any(String) },
  ]);
});

it('says that work is already open, and offers to send the text to it', async () => {
  const live = { id: 'live', goal: 'Something else.' };
  vi.spyOn(api, 'startAssignment').mockResolvedValue({ assignment: live, created: false } as never);
  const message = vi
    .spyOn(api, 'messageAssignment')
    .mockResolvedValue({ delivered: true, assignment: live } as never);
  mount();
  await start();
  expect(await screen.findByText(/already working on this/)).toBeTruthy();
  expect(message).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Open the work' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await vi.waitFor(() => opened('live'));
  expect(message).toHaveBeenCalledWith('live', {
    text: 'Follow up.',
    idempotencyKey: expect.any(String),
  });
});

function Buttons() {
  return useAgentStarts('person', true)?.map(({ agentId }) => <p key={agentId}>{agentId}</p>);
}

it('finds a button on any page of the list of agents', async () => {
  vi.spyOn(api, 'agentCapabilities').mockResolvedValue({
    recordTypes: [{ id: 'type', name: 'person' }],
  } as never);
  const action = { objectTypeId: 'type', label: 'Start follow-up', goal: 'Follow up.' };
  const list = vi
    .spyOn(api, 'agents')
    .mockResolvedValueOnce({ items: [{ id: 'a' }], nextCursor: 'two' } as never)
    .mockResolvedValueOnce({
      items: [{ id: 'b', recordAction: action }],
      nextCursor: null,
    } as never);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          session: {
            workspace: { id: 'w' },
            agentsAvailable: true,
            actor: { type: 'user', id: 'ada' },
            scopes: ['read', 'write'],
          } as unknown as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <Buttons />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  expect(await screen.findByText('b')).toBeTruthy();
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'two' }));
});
