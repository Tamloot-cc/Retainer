import type { RecordingSettings, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { firstMessages } from '../agent/first-message.js';
import { RecordingSettingsPanel } from './settings.js';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}));
afterEach(() => vi.restoreAllMocks());

const off: RecordingSettings = {
  enabled: false,
  eventType: null,
  eventTypeProblem: null,
  keepAudioDays: null,
  transcription: true,
  provider: 'ElevenLabs',
};

function renderAs(session: Partial<Session>) {
  vi.spyOn(api, 'recordingConfig').mockResolvedValue({ available: true, enabled: false } as never);
  let saved = off;
  vi.spyOn(api, 'recordingSettings').mockImplementation(async () => saved);
  const update = vi.spyOn(api, 'updateRecordingSettings').mockImplementation(async () => {
    saved = {
      ...off,
      enabled: true,
      eventType: { id: 't1', name: 'conversation', label: 'Conversation' },
    };
    return saved;
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          session: {
            workspace: { id: 'w1' },
            actor: { type: 'user', id: 'dana' },
            scopes: ['admin'],
            ...session,
          } as unknown as Session,
          schema: {
            objects: [
              { nameSingular: 'conversation', labelSingular: 'Conversation', class: 'event' },
              { nameSingular: 'company', labelSingular: 'Company', class: 'entity' },
            ],
          } as unknown as SchemaDescription,
        }}
      >
        <RecordingSettingsPanel canEdit />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return update;
}

describe('Settings → Recording (§6.3, §8.1)', () => {
  it('turns Recording on with the notice, then offers the notes routine in the chat', async () => {
    const update = renderAs({ agentAvailable: true, routinesAvailable: true });
    const toggle = await screen.findByRole('switch', { name: /Record meetings/ });
    expect(screen.getByText(/sent to ElevenLabs to be written out as text/)).toBeTruthy();
    await userEvent.click(toggle);
    expect(update).toHaveBeenCalledWith({
      enabled: true,
      eventType: 'conversation',
      keepAudioDays: null,
    });
    const chat = vi.spyOn(api, 'createAgentChat').mockResolvedValue({ id: 'chat1' } as never);
    await userEvent.click(await screen.findByRole('button', { name: 'Set it up' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(chat).toHaveBeenCalledWith(undefined, 'web');
    expect(firstMessages.get('chat1')).toContain('retainer.events.content');
    expect(firstMessages.get('chat1')).toContain('Conversation record (conversation)');
  });

  it('offers no routine without the workspace agent', async () => {
    renderAs({});
    await userEvent.click(await screen.findByRole('switch', { name: /Record meetings/ }));
    await waitFor(() => expect(api.updateRecordingSettings).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Set it up' })).toBeNull();
  });
});
