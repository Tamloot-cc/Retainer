import { RetainerApiError } from '@retainer/sdk';
import type { MemberCalendarSources, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { CalendarSourcesPicker } from './calendar-sources.js';

const calendar = (revision = 4, listed = true): MemberCalendarSources['calendars'][number] => ({
  id: 'calendar',
  name: 'dana@example.test',
  installation: 'installation',
  connection: 'own',
  listed,
  revision,
  sources: [
    { key: 'dana@example.test', name: 'dana@example.test', primary: true, mode: 'import' },
    { key: 'family@group.calendar.google.com', name: 'עדי עם הילדים', primary: false, mode: 'off' },
    { key: 'dana@work.test', name: 'Work', primary: false, mode: 'off' },
  ],
});

function mount(scopes = ['read', 'write']) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={
          {
            session: {
              actor: { type: 'user', id: 'dana' },
              scopes,
              workspace: { id: 'workspace' },
            } as Session,
            schema: { objects: [] },
          } as never
        }
      >
        <CalendarSourcesPicker connection="own" />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('calendar picker', () => {
  it('saves only the changed calendars, and Import locks Block booking', async () => {
    const read = vi
      .spyOn(api, 'memberCalendarSources')
      .mockResolvedValueOnce({ calendars: [calendar()] })
      .mockResolvedValue({ calendars: [calendar(5)] });
    const save = vi
      .spyOn(api, 'saveCalendarSources')
      .mockResolvedValue({ revision: 5, sources: calendar(5).sources });
    const user = mount();
    const primaryBlock = await screen.findByRole('checkbox', {
      name: 'Block booking times from dana@example.test',
    });
    expect(screen.getByText(/including personal and private ones/).textContent).toContain(
      'Select only Block booking times to share busy time for a whole calendar.',
    );
    expect((primaryBlock as HTMLInputElement).checked).toBe(true);
    expect((primaryBlock as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText('עדי עם הילדים').getAttribute('dir')).toBe('auto');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole('checkbox', { name: 'Import meetings from Work' }));
    expect(
      (screen.getByRole('checkbox', { name: 'Block booking times from Work' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await user.click(
      screen.getByRole('checkbox', { name: 'Block booking times from עדי עם הילדים' }),
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(save).toHaveBeenCalledWith('calendar', {
      revision: 4,
      modes: { 'family@group.calendar.google.com': 'busy', 'dana@work.test': 'import' },
    });
    expect((await screen.findByRole('status')).textContent).toContain('Calendar selections saved');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('asks to reconnect when Google could not list the calendars', async () => {
    vi.spyOn(api, 'memberCalendarSources').mockResolvedValue({
      calendars: [{ ...calendar(1, false), sources: calendar().sources.slice(0, 1) }],
    });
    mount();
    expect(
      await screen.findByText(/Reconnect Google Calendar to choose which of your calendars sync/),
    ).toBeTruthy();
  });

  it('keeps her edits and says so when the list changed meanwhile', async () => {
    const read = vi
      .spyOn(api, 'memberCalendarSources')
      .mockResolvedValueOnce({ calendars: [calendar()] })
      // The reload brings the newer list, which starts a fresh table.
      .mockResolvedValue({ calendars: [calendar(5)] });
    const save = vi
      .spyOn(api, 'saveCalendarSources')
      .mockRejectedValueOnce(
        new RetainerApiError(409, 'revision_conflict', 'the calendar list changed; reload it'),
      )
      .mockResolvedValue({ revision: 6, sources: calendar(6).sources });
    const user = mount();
    await user.click(await screen.findByRole('checkbox', { name: 'Import meetings from Work' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(
        'Your calendar list changed while you were choosing. Review it and save again.',
      ),
    ).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    const work = screen.getByRole('checkbox', { name: 'Import meetings from Work' });
    expect((work as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(save).toHaveBeenLastCalledWith('calendar', {
      revision: 5,
      modes: { 'dana@work.test': 'import' },
    });
  });

  it('shows a read-only role its choices without letting it save', async () => {
    vi.spyOn(api, 'memberCalendarSources').mockResolvedValue({ calendars: [calendar()] });
    mount(['read']);
    const work = await screen.findByRole('checkbox', { name: 'Import meetings from Work' });
    expect((work as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByText("Your role can't change which calendars sync.")).toBeTruthy();
  });
});
