import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { CalendarHeader } from './calendar.js';
import { MonthPicker, monthWeeks } from './month-picker.js';

describe('MonthPicker', () => {
  it('shows six weeks from Sunday', () => {
    const weeks = monthWeeks('2026-12-11');
    expect(weeks).toHaveLength(6);
    expect(weeks[0]?.[0]).toBe('2026-11-29');
    expect(weeks[5]?.[6]).toBe('2027-01-09');
  });

  it('marks today and the dates in view, and picks a date', async () => {
    const onPick = vi.fn();
    render(
      <MonthPicker
        value="2026-12-11"
        today="2026-12-11"
        shown={['2026-12-06', '2026-12-12']}
        onPick={onPick}
      />,
    );
    const today = screen.getByRole('button', { name: /December 11, 2026, today, in view/ });
    expect(today.getAttribute('aria-current')).toBe('date');
    expect(screen.getByRole('button', { name: /December 6, 2026, in view$/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /December 13, 2026$/ })).toBeTruthy();
    expect(document.activeElement).toBe(today);
    await userEvent.click(screen.getByRole('button', { name: /January 2, 2027/ }));
    expect(onPick).toHaveBeenCalledWith('2027-01-02');
  });

  it('moves by day, week and month from the keyboard', async () => {
    const onPick = vi.fn();
    render(<MonthPicker value="2026-12-31" today="2026-12-11" onPick={onPick} />);
    await userEvent.keyboard('{ArrowRight}');
    expect(document.activeElement?.getAttribute('data-date')).toBe('2027-01-01');
    expect(screen.getByRole('table', { name: 'January 2027' })).toBeTruthy();
    await userEvent.keyboard('{ArrowUp}{PageDown}');
    expect(document.activeElement?.getAttribute('data-date')).toBe('2027-01-25');
    await userEvent.keyboard('{Enter}');
    expect(onPick).toHaveBeenCalledWith('2027-01-25');
  });

  it('has its own previous and next month buttons', async () => {
    render(<MonthPicker value="2026-03-31" today="2026-12-11" onPick={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Previous month' }));
    expect(screen.getByRole('table', { name: 'February 2026' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Next month' }));
    await userEvent.click(screen.getByRole('button', { name: 'Next month' }));
    expect(screen.getByRole('table', { name: 'April 2026' })).toBeTruthy();
  });
});

describe('CalendarHeader date picker', () => {
  it('opens from the title, picks a date and returns focus to the title', async () => {
    const onPick = vi.fn();
    render(
      <CalendarHeader
        title="Dec 6 – 12, 2026"
        period="week"
        onPrevious={vi.fn()}
        onNext={vi.fn()}
        onToday={vi.fn()}
        picker={{
          value: '2026-12-11',
          today: '2026-12-11',
          shown: ['2026-12-06', '2026-12-12'],
          onPick,
        }}
      />,
    );
    const title = screen.getByRole('button', { name: 'Dec 6 – 12, 2026, choose a date' });
    await userEvent.click(title);
    const dialog = await screen.findByRole('dialog', { name: 'Choose a date' });
    await userEvent.click(within(dialog).getByRole('button', { name: /December 25, 2026/ }));
    expect(onPick).toHaveBeenCalledWith('2026-12-25');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(title));
  });

  it('closes on Escape without picking', async () => {
    const onPick = vi.fn();
    render(
      <CalendarHeader
        title="December 2026"
        onPrevious={vi.fn()}
        onNext={vi.fn()}
        onToday={vi.fn()}
        picker={{
          value: '2026-12-11',
          today: '2026-12-11',
          shown: ['2026-11-29', '2027-01-09'],
          onPick,
        }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /choose a date/ }));
    await screen.findByRole('dialog');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
  });
});
