import type { VoiceAgentDetail } from '@retainer/sdk';
import type { SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { BuildPreview } from './preview.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

afterEach(() => vi.restoreAllMocks());

it('checks the exact saved proposal before reporting an agent as published', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
  const cached: VoiceAgentDetail = {
    agent: { id: 'agent', name: 'Bookings', active_version_id: 'v1', pause_reason: null },
    phoneNumbers: [],
    whatsappNumbers: [],
    webLinks: [],
    webLinksAvailable: true,
    versions: [],
    proposals: [],
  };
  client.setQueryData(['workspace', 'voice-agents', 'agent'], cached);
  const keptAt = '2026-12-12T00:00:00Z';
  vi.spyOn(api, 'featureBuild').mockResolvedValue({
    draftId: 'draft',
    feature: 'voice_agent',
    status: 'kept',
    title: 'Bookings',
    expiresAt: keptAt,
    receipt: {
      action: 'propose',
      draftId: 'draft',
      savedId: 'agent',
      revision: 'proposal',
      keptAt,
    },
  });
  let finish: (value: VoiceAgentDetail) => void = () => {};
  const read = vi.spyOn(api, 'voiceAgent').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'workspace' } } as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <BuildPreview draftId="draft" feature="voice_agent" />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  await screen.findByText('Proposal saved');
  expect(read).toHaveBeenCalledOnce();
  expect(screen.queryByText('Agent published')).toBeNull();
  await act(async () => finish({ ...cached, agent: { ...cached.agent, active_version_id: 'v2' } }));
  await screen.findByText('Agent published');
});
