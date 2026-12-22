import type { CalendarInterval } from '@retainer/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../../test-render.js';
import { Agenda, agendaRows } from './agenda.js';
import { type Calendar, calendarDays, calendarItems } from './calendar-model.js';
import { calendarLayer } from './layers.js';

const ny = 'America/New_York';
const calendar = (
  id: string,
  busy: CalendarInterval[],
  entries: Calendar['entries'] = [],
): Calendar & { busy: CalendarInterval[] } => ({
  id,
  name: id,
  kind: 'member',
  connected: true,
  freshness: 'fresh',
  timeZone: null,
  syncedAt: null,
  coveredFrom: null,
  coveredTo: null,
  busy,
  entries,
});
// Mine: a meeting 10–11 on Dec 8. A teammate: busy 13–15 on Dec 8.
const calendars = [
  calendar(
    'mine',
    [{ start: '2026-12-08T15:00:00Z', end: '2026-12-08T16:00:00Z' }],
    [
      {
        id: 'm1',
        title: 'Planning',
        startsAt: '2026-12-08T15:00:00Z',
        endsAt: '2026-12-08T16:00:00Z',
        allDay: false,
        timeZone: null,
        status: 'confirmed',
      },
    ],
  ),
  calendar('teammate', [{ start: '2026-12-08T18:00:00Z', end: '2026-12-08T20:00:00Z' }]),
];
const dates = ['2026-12-07', '2026-12-08', '2026-12-09'];
const days = calendarDays(dates, ny, calendarItems(calendars, 'mine'));
const now = new Date('2026-12-07T12:00:00Z'); // 7:00 in New York on Dec 7

function renderAgenda(props: Partial<Parameters<typeof Agenda>[0]> = {}) {
  return render(
    <Agenda
      days={days}
      zone={ny}
      today="2026-12-07"
      open={vi.fn()}
      showDay={vi.fn()}
      complete
      colors={new Map()}
      busy={calendars.flatMap((c) => c.busy)}
      now={now}
      {...props}
    />,
  );
}

describe('Agenda free time', () => {
  it('shows each day’s free gaps among its meetings, days without meetings too', () => {
    renderAgenda({ schedule: vi.fn() });
    const sections = screen.getAllByRole('heading', { level: 3 });
    expect(sections).toHaveLength(3);
    const tuesday = screen.getByRole('button', { name: /Tuesday/ }).closest('section');
    const rows = within(tuesday as HTMLElement)
      .getAllByRole('listitem')
      .map((row) => row.textContent);
    expect(rows).toEqual([
      expect.stringContaining('Free · 2 hr'), // 8–10
      expect.stringContaining('Planning'),
      expect.stringContaining('Free · 2 hr'), // 11–13
      expect.stringContaining('Free · 5 hr'), // 15–20
    ]);
  });

  it('keeps the same free gaps when a calendar layer is hidden', () => {
    const hidden = new Set([calendarLayer('mine')]);
    renderAgenda({
      days: calendarDays(
        dates,
        ny,
        calendarItems(calendars, 'mine', undefined, [], {}, { hidden }),
      ),
    });
    const tuesday = screen.getByRole('button', { name: /Tuesday/ }).closest('section');
    expect(within(tuesday as HTMLElement).queryByRole('button', { name: /Planning/ })).toBeNull();
    expect(
      within(tuesday as HTMLElement)
        .getAllByText(/Free ·/)
        .map((row) => row.textContent),
    ).toEqual(['Free · 2 hr', 'Free · 2 hr', 'Free · 5 hr']);
  });

  it('opens the schedule dialog with 30 minutes from the gap’s start', async () => {
    const schedule = vi.fn();
    renderAgenda({ schedule });
    const tuesday = screen.getByRole('button', { name: /Tuesday/ }).closest('section');
    const buttons = within(tuesday as HTMLElement).getAllByRole('button', { name: /^Schedule at/ });
    await userEvent.click(buttons[1] as HTMLElement);
    expect(schedule).toHaveBeenCalledWith({ start: '2026-12-08T11:00', end: '2026-12-08T11:30' });
  });

  it('has no Schedule button without the agent', () => {
    renderAgenda();
    expect(screen.getAllByText(/Free ·/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /^Schedule at/ })).toBeNull();
  });

  it('shows no gaps when availability is incomplete', () => {
    renderAgenda({ complete: false, schedule: vi.fn() });
    expect(screen.queryByText(/Free ·/)).toBeNull();
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(1);
  });

  it('never offers a start already past, even partway through a minute', () => {
    // Busy from 11:15 on Dec 8. At 10:15:45 the next quarter hour is 10:30, leaving
    // 45 minutes: no gap. Rounding the clock down to 10:15 would offer a full hour.
    const busy = [
      calendar('mine', [{ start: '2026-12-08T16:15:00Z', end: '2026-12-09T01:00:00Z' }]),
    ];
    renderAgenda({
      busy: busy.flatMap((c) => c.busy),
      days: calendarDays(['2026-12-08'], ny, []),
      today: '2026-12-08',
      now: new Date('2026-12-08T15:15:45Z'),
      schedule: vi.fn(),
    });
    expect(screen.queryByRole('button', { name: /^Schedule at/ })).toBeNull();
    renderAgenda({
      busy: busy.flatMap((c) => c.busy),
      days: calendarDays(['2026-12-08'], ny, []),
      today: '2026-12-08',
      now: new Date('2026-12-08T15:14:45Z'),
      schedule: vi.fn(),
    });
    expect(screen.getByRole('button', { name: 'Schedule at 10:15 AM' })).toBeTruthy();
  });

  it('shows none in the past', () => {
    renderAgenda({ now: new Date('2026-12-10T12:00:00Z') });
    expect(screen.queryByText(/Free ·/)).toBeNull();
  });
});

describe('agendaRows', () => {
  it('puts all-day items first and gaps in time order', () => {
    const [timed, allDay] = [
      {
        key: 't',
        label: 't',
        calendars: [],
        from: '2026-12-08T15:00:00Z',
        to: '2026-12-08T16:00:00Z',
      },
      {
        key: 'a',
        label: 'a',
        calendars: [],
        from: '2026-12-08T05:00:00Z',
        to: '2026-12-09T05:00:00Z',
        allDay: true,
      },
    ];
    const gap = {
      start: Date.parse('2026-12-08T13:00:00Z'),
      end: Date.parse('2026-12-08T15:00:00Z'),
    };
    expect(agendaRows([allDay, timed], [gap]).map((row) => row.item?.key ?? 'gap')).toEqual([
      'a',
      'gap',
      't',
    ]);
  });
});
