import type {
  VoiceAgentDefinition,
  VoiceDefinitionWarning,
  WorkspaceMember,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { ListedMembers, MemberWarnings } from './listed-members.js';

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => navigate,
}));
afterEach(() => vi.restoreAllMocks());

const [levi, cohen, third] = [1, 2, 3].map((n) =>
  `${n}`.repeat(8).concat('-1111-4111-8111-111111111111'),
) as [string, string, string];
const definition = {
  name: 'Front desk',
  actions: [
    {
      kind: 'create',
      name: 'book',
      values: { practitioner: { source: 'member', argument: 'who', members: [levi, cohen] } },
    },
  ],
} as unknown as VoiceAgentDefinition;
const data = {
  agent: { id: 'agent', name: 'Front desk', active_version_id: 'version', pause_reason: null },
  members: {
    [levi]: { id: levi, name: 'Dr Levi', status: 'left' as const },
    [cohen]: { id: cohen, name: 'Dr Cohen', status: 'active' as const },
  },
  memberFields: { practitioner: 'Practitioner' },
  warnings: [] as VoiceDefinitionWarning[],
};
const person = (id: string, name: string): WorkspaceMember =>
  ({ id, name, email: `${name}@example.test`, image: null, status: 'active' }) as WorkspaceMember;

const show = (editable = true) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext value={{ session: { workspace: { id: 'w' } } } as never}>
        <MemberWarnings data={data} active={definition} />
        <ListedMembers id="agent" definition={definition} data={data} editable={editable} />
      </WorkspaceContext>
    </QueryClientProvider>,
  );

it('names who can be assigned and warns about someone who left', () => {
  vi.spyOn(api, 'members').mockResolvedValue({ members: [], nextCursor: null } as never);
  show(false);
  screen.getByText('Dr Cohen');
  screen.getByText(/can no longer assign.*Dr Levi/);
  expect(screen.queryByRole('button')).toBeNull();
});

it('lets a person choose other members, as a proposal', async () => {
  const user = userEvent.setup();
  vi.spyOn(api, 'members').mockResolvedValue({
    members: [person(cohen, 'Dr Cohen'), person(third, 'Dr Third')],
    nextCursor: null,
  } as never);
  const prepare = vi
    .spyOn(api, 'prepareBuild')
    .mockResolvedValue({ ok: true, draftId: 'draft' } as never);
  const keep = vi
    .spyOn(api, 'keepFeatureBuild')
    .mockResolvedValue({ savedId: 'agent', revision: 'proposal' } as never);
  show();
  await user.click(screen.getByRole('button', { name: /Change who/ }));
  expect(await screen.findByRole('checkbox', { name: 'Dr Cohen' })).toHaveProperty('checked', true);
  await user.click(screen.getByRole('checkbox', { name: 'Dr Third' }));
  await user.click(screen.getByRole('button', { name: 'Save as a proposal' }));
  await waitFor(() => expect(navigate).toHaveBeenCalled());
  // Dr Levi left, so editing the list drops them.
  expect(prepare).toHaveBeenCalledWith({
    feature: 'voice_agent',
    definition: expect.objectContaining({
      actions: [
        expect.objectContaining({
          values: { practitioner: { source: 'member', argument: 'who', members: [cohen, third] } },
        }),
      ],
    }),
    target: { id: 'agent', expectedVersionId: 'version' },
  });
  expect(keep).toHaveBeenCalledWith('draft', 'propose');
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({ search: { proposal: 'proposal' } }),
  );
});

it('shows a warning by name when a records-only member has since connected a calendar', () => {
  render(
    <MemberWarnings
      data={{
        ...data,
        warnings: [
          {
            path: 'actions.0',
            message: 'Calendar ignored',
            calendar: { member: cohen, reason: 'ignored' },
          },
          {
            path: 'actions.1',
            message: 'Calendar ignored',
            calendar: { member: cohen, reason: 'ignored' },
          },
        ],
      }}
      active={definition}
    />,
  );
  expect(screen.getAllByText(/Dr Cohen.*: the connected calendar is not being read/)).toHaveLength(
    1,
  );
});
