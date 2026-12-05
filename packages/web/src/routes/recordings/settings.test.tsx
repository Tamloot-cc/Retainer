import type { RecordingSettings, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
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

function renderAs(session: Partial<Session>, notes?: RecordingSettings['notes']) {
  vi.spyOn(api, 'recordingConfig').mockResolvedValue({ available: true, enabled: false } as never);
  let saved = off;
  vi.spyOn(api, 'recordingSettings').mockImplementation(async () => saved);
  const update = vi.spyOn(api, 'updateRecordingSettings').mockImplementation(async () => {
    saved = {
      ...off,
      ...(notes ? { notes } : {}),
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
  it('turns Recording on with the notice and no routine offer', async () => {
    const update = renderAs({ agentAvailable: true, routinesAvailable: true });
    const toggle = await screen.findByRole('switch', { name: /Record meetings/ });
    expect(screen.getByText(/sent to ElevenLabs to be written out as text/)).toBeTruthy();
    await userEvent.click(toggle);
    expect(update).toHaveBeenCalledWith({
      enabled: true,
      eventType: 'conversation',
      keepAudioDays: null,
    });
    expect(screen.queryByText('A routine for recorded meetings')).toBeNull();
  });

  it('offers editable notes mappings and saves the decision to skip new people', async () => {
    vi.spyOn(api, 'recordingNotesPlan').mockResolvedValue({
      fields: [
        {
          typeId: 't1',
          label: 'Conversation',
          field: 'create',
          reason: 'Adds an AI notes field.',
          options: [],
        },
      ],
      people: [],
      person: 'create',
      personReason: 'Creates a Person type.',
    });
    const update = renderAs(
      {},
      { enabled: true, fields: {}, person: null, instructions: null, problems: [] },
    );
    await userEvent.click(await screen.findByRole('switch', { name: /Record meetings/ }));
    await userEvent.selectOptions(await screen.findByLabelText('Where new people go'), 'none');
    await userEvent.type(screen.getByLabelText('Instructions for notes'), 'Focus on decisions.');
    await userEvent.click(screen.getByRole('button', { name: 'Save AI notes' }));
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          notes: {
            enabled: true,
            fields: { t1: 'create' },
            person: null,
            instructions: 'Focus on decisions.',
          },
        }),
      ),
    );
  });
});
