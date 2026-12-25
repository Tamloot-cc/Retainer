import type { RecordingSettings, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { RecordingSettingsPanel } from './settings.js';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}));
afterEach(() => vi.restoreAllMocks());

const off: RecordingSettings = {
  enabled: false,
  eventType: { id: 't1', name: 'consultation', label: 'Consultation' },
  eventTypeProblem: null,
  keepAudioDays: null,
  transcription: true,
  provider: 'ElevenLabs',
};

function renderAs(
  session: Partial<Session>,
  notes?: RecordingSettings['notes'],
  beforeSave?: Promise<void>,
  locale: 'en' | 'he' = 'en',
  { canEdit = true, available = true } = {},
) {
  vi.spyOn(api, 'recordingConfig').mockResolvedValue({ available, enabled: false } as never);
  let saved = { ...off, ...(notes ? { notes } : {}) };
  vi.spyOn(api, 'recordingSettings').mockImplementation(async () => saved);
  const update = vi.spyOn(api, 'updateRecordingSettings').mockImplementation(async (input) => {
    await beforeSave;
    saved = {
      ...off,
      ...(notes ? { notes } : {}),
      enabled: input.enabled,
      keepAudioDays: input.keepAudioDays ?? null,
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
        <RecordingSettingsPanel canEdit={canEdit} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
    { locale },
  );
  return update;
}

describe('Settings → Recording (§6.3, §8.1)', () => {
  it('turns Recording on with the notice', async () => {
    const update = renderAs({ agentAvailable: true });
    const toggle = await screen.findByRole('switch', { name: /Record meetings/ });
    expect(
      screen.getByText(
        'Audio is sent to ElevenLabs for transcription. Your workspace can read the text.',
      ),
    ).toBeTruthy();
    await userEvent.click(toggle);
    expect(update).toHaveBeenCalledWith({
      enabled: true,
      keepAudioDays: null,
    });
  });

  it.each([
    ['a member who cannot edit', { canEdit: false }],
    ['an admin on a server without file storage', { available: false }],
  ])('explains what deleting an event does to %s', async (_who, options) => {
    renderAs({}, undefined, undefined, 'en', options);
    await userEvent.click(await screen.findByRole('button', { name: /^About .*Keep audio/ }));
    expect((await screen.findByRole('tooltip')).textContent).toContain(
      'Deleting a recording’s event deletes its audio too.',
    );
    const choice = screen.queryByRole('button', { name: '30 days' });
    if (choice) expect(choice.matches(':disabled')).toBe(true);
  });

  it('shows the workspace destination read-only', async () => {
    const update = renderAs({});
    expect(await screen.findByText('Consultation')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Recordings become/ })).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps focus on the retention choice while its save is pending', async () => {
    let finishSave = () => {};
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const update = renderAs({}, undefined, pending);
    const choice = await screen.findByRole('button', { name: '30 days' });
    await userEvent.click(choice);
    expect(document.activeElement).toBe(choice);
    await userEvent.keyboard('{Enter}');
    expect(update).toHaveBeenCalledOnce();
    finishSave();
    await waitFor(() => expect(choice.getAttribute('aria-pressed')).toBe('true'));
  });

  it('shows the mapped notes field and persists explicit guest opt-in', async () => {
    vi.spyOn(api, 'recordingNotesPlan').mockResolvedValue({
      fields: [
        {
          typeId: 't1',
          label: 'Consultation',
          field: 'f1',
          fieldLabel: 'Visit notes',
          workspaceBinding: true,
          options: [],
        },
      ],
      contact: { label: 'Patient', companies: [] },
    });
    const update = renderAs(
      {},
      {
        enabled: true,
        fields: { t1: 'f1' },
        createGuests: false,
        guestCompany: null,
        contact: { id: 'p1', label: 'Patient' },
        instructions: null,
        problems: [],
      },
    );
    expect(await screen.findByText('Visit notes')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    const guests = screen.getByRole('switch', { name: 'Create contacts for eligible guests' });
    expect(guests).toHaveProperty('checked', false);
    await userEvent.click(guests);
    await userEvent.type(screen.getByLabelText('Instructions for notes'), 'Focus on decisions.');
    await userEvent.click(screen.getByRole('button', { name: 'Save AI notes' }));
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        notes: {
          enabled: true,
          fields: {},
          createGuests: true,
          guestCompany: null,
          instructions: 'Focus on decisions.',
        },
      }),
    );
  });

  it('shows a failed notes save in its own form', async () => {
    vi.spyOn(api, 'recordingNotesPlan').mockResolvedValue({
      fields: [],
      contact: null,
    });
    const update = renderAs(
      {},
      {
        enabled: true,
        fields: {},
        createGuests: false,
        guestCompany: null,
        contact: null,
        instructions: null,
        problems: [],
      },
    );
    await userEvent.click(await screen.findByRole('switch', { name: /Record meetings/ }));
    await screen.findByLabelText('Instructions for notes');
    update.mockRejectedValueOnce(new Error('This notes mapping is no longer valid.'));
    const form = within(screen.getByRole('form', { name: 'AI notes' }));
    await userEvent.click(form.getByRole('button', { name: 'Save AI notes' }));
    expect((await form.findByRole('alert')).textContent).toBe(
      'Couldn’t confirm the recording settings update. Reload and check the current settings before trying again.',
    );
  });
});

it('localizes the warning when the affected recording event type no longer has a label', async () => {
  vi.spyOn(api, 'recordingNotesPlan').mockResolvedValue({ fields: [], contact: null });
  renderAs(
    {},
    {
      enabled: true,
      fields: {},
      createGuests: false,
      guestCompany: null,
      contact: null,
      instructions: null,
      problems: ['A recording event type needs an optional text field for AI notes.'],
      problemTypes: [{ id: 'deleted-object', label: null }],
    },
    undefined,
    'he',
  );
  expect(
    await screen.findByText(
      'נדרש שדה טקסט אופציונלי לסיכום AI. יש לבקש מהסוכן לבדוק את סכמת ההקלטה.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/A recording event type/)).toBeNull();
});
