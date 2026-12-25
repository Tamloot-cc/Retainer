import type { VoiceAgentDetail } from '@retainer/sdk';
import type { SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { BuildPreview } from './preview.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../extensions/test-router.js')).mockRouter(original),
);

afterEach(() => vi.restoreAllMocks());

it('checks the exact saved proposal before reporting an agent as published', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
  const cached: VoiceAgentDetail = {
    capabilities: [],
    agent: { id: 'agent', name: 'Bookings', active_version_id: 'v1', pause_reason: null },
    phoneNumbers: [],
    calls: { total: 0, last30Days: 0 },
    whatsappNumbers: [],
    webLinks: [],
    webLinksAvailable: true,
    versions: [],
    proposals: [],
    members: {},
    memberFields: {},
    warnings: [],
  };
  client.setQueryData(['workspace', 'voice-agents', 'agent'], cached);
  const keptAt = '2026-12-12T00:00:00Z';
  const review = {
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
    voicePublication: { state: 'awaiting_publication' },
  } as const;
  const read = vi.spyOn(api, 'featureBuild').mockResolvedValue(review);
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
  await screen.findByText('Ready for review');
  expect(read).toHaveBeenCalledOnce();
  expect(screen.queryByText('Voice published')).toBeNull();
  read.mockResolvedValue({ ...review, voicePublication: { state: 'published', versionId: 'v2' } });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['workspace', 'build', 'draft'] });
  });
  await screen.findByText('Voice published');
});
