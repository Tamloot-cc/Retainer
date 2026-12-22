import type { PresentedRecord, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import type { Meeting } from './calendar-model.js';
import { cardSide, entryDetails, MeetingPeek, meetingWhen, PhoneLayout } from './meeting-card.js';

const ny = 'America/New_York';
const calendar = { id: 'c1', name: 'Dana' } as Meeting['calendars'][number];
const meeting: Meeting & { id: string } = {
  key: 'm1',
  id: 'm1',
  label: 'Planning',
  calendars: [calendar],
  from: '2026-12-08T20:00:00Z',
  to: '2026-12-08T22:00:00Z',
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('meetingWhen', () => {
  it('gives the date, the time range and the length', () => {
    expect(meetingWhen(meeting, ny)).toMatch(/^Tue, Dec 8 · 3:00\s?–\s?5:00\sPM · 2 hr$/);
  });

  it('shows the date and time of a midnight marker', () => {
    const midnight = '2026-12-08T05:00:00Z';
    expect(meetingWhen({ ...meeting, from: midnight, to: midnight }, ny)).toBe(
      'Tue, Dec 8 · 12:00 AM',
    );
  });

  it('says All day, or the dates of an item over several days', () => {
    const allDay = {
      ...meeting,
      allDay: true,
      dates: ['2026-12-08', '2026-12-09'] as [string, string],
    };
    expect(meetingWhen(allDay, ny)).toBe('Tue, Dec 8 · All day');
    expect(meetingWhen({ ...allDay, dates: ['2026-12-06', '2026-12-09'] }, ny)).toMatch(
      /^Sun, Dec 6\s?–\s?Tue, Dec 8$/,
    );
  });

  it('gives the full range and length of a long timed item', () => {
    const long = { ...meeting, from: '2026-12-06T05:00:00Z', to: '2026-12-08T05:00:00Z' };
    expect(meetingWhen(long, ny)).toMatch(/Dec 6.*Dec 8.* · 48 hr$/);
  });
});

describe('cardSide', () => {
  it('opens beside the meeting, then below when neither side has room', () => {
    expect(cardSide({ left: 300, right: 420 }, 1280)).toBe('right');
    expect(cardSide({ left: 900, right: 1100 }, 1280)).toBe('left');
    // A lone meeting filling Day view's column.
    expect(cardSide({ left: 284, right: 1012 }, 1024)).toBe('bottom');
  });
});

describe('entryDetails', () => {
  it('reads the location and a web Join link, nothing else', () => {
    expect(
      entryDetails({
        fields: {
          location: ' Room 4 ',
          conferenceLink: { primary: { url: 'https://meet.example/abc' } },
        },
      }),
    ).toEqual({ location: 'Room 4', join: 'https://meet.example/abc' });
    expect(
      entryDetails({
        fields: { location: '', conferenceLink: { primary: { url: 'javascript:alert(1)' } } },
      }),
    ).toEqual({ location: undefined, join: undefined });
    expect(entryDetails(undefined)).toEqual({ location: undefined, join: undefined });
  });
});

function renderCard(phone: boolean, props: { response?: 'tentative' | 'needs_action' } = {}) {
  const open = vi.fn();
  let resolve: (value: PresentedRecord) => void = () => {};
  vi.spyOn(api, 'record').mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          session: {
            workspace: { id: 'w1' },
            actor: { type: 'user', id: 'dana' },
          } as unknown as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <PhoneLayout.Provider value={phone}>
          <MeetingPeek item={{ ...meeting, color: 'teal', ...props }} zone={ny} open={open}>
            <button type="button" data-record-sheet-trigger="m1">
              Planning, 3:00 – 5:00 PM, Dana
            </button>
          </MeetingPeek>
        </PhoneLayout.Provider>
        <input aria-label="Elsewhere" />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return {
    open,
    trigger: screen.getByRole('button', { name: /^Planning,/ }),
    arrive: (fields: Record<string, unknown>) => resolve({ id: 'm1', fields } as PresentedRecord),
  };
}

describe('MeetingPeek', () => {
  it('opens beside the meeting from Enter with focus on Open, and Escape returns focus', async () => {
    const { trigger, arrive } = renderCard(false, { response: 'tentative' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const card = await screen.findByRole('dialog', { name: 'Planning' });
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Open' }));
    expect(card.textContent).toContain('Tue, Dec 8');
    expect(card.textContent).toContain('Dana');
    expect(card.textContent).toContain('Tentative');
    expect(within(card).queryByRole('link', { name: /Join/ })).toBeNull();
    arrive({
      location: 'Room 4',
      conferenceLink: { primary: { url: 'https://meet.example/abc' } },
    });
    expect(await within(card).findByRole('link', { name: /Join/ })).toHaveProperty(
      'href',
      'https://meet.example/abc',
    );
    expect(card.textContent).toContain('Room 4');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('Open closes the card and opens the record sheet from this meeting', async () => {
    const { trigger, open } = renderCard(false);
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(open).toHaveBeenCalledWith('m1');
    expect(screen.queryByRole('dialog')).toBeNull();
    // The record sheet takes this meeting as the place to return focus to.
    expect(document.activeElement).toBe(trigger);
  });

  it('leaves focus where an outside click put it', async () => {
    const { trigger } = renderCard(false);
    await userEvent.click(trigger);
    await screen.findByRole('dialog');
    const elsewhere = screen.getByRole('textbox', { name: 'Elsewhere' });
    await userEvent.click(elsewhere);
    expect(screen.queryByRole('dialog')).toBeNull();
    await new Promise((done) => setTimeout(done, 10));
    expect(document.activeElement).toBe(elsewhere);
  });

  it('opens as a modal bottom sheet on a phone', async () => {
    const { trigger, open } = renderCard(true, { response: 'needs_action' });
    await userEvent.click(trigger);
    const sheet = await screen.findByRole('dialog', { name: 'Planning' });
    expect(sheet.className).toContain('bottom-0');
    expect(sheet.textContent).toContain('No response');
    expect(document.activeElement).toBe(within(sheet).getByRole('button', { name: 'Open' }));
    await userEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(open).toHaveBeenCalledWith('m1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
