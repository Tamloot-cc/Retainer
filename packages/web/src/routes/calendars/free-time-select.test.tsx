import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FreeTimeSelect } from './free-time-select.js';

const ny = 'America/New_York';
const start = Date.parse('2026-12-08T05:00:00Z'); // midnight in New York
const total = 24 * 60;
// One pixel a minute, from the top of the page.
const y = (hours: number, minutes = 0) => hours * 60 + minutes;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    height: total,
    left: 0,
    width: 100,
  } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup() {
  const select = vi.fn();
  const selectRange = vi.fn();
  render(
    <div style={{ position: 'relative' }}>
      <FreeTimeSelect
        date="2026-12-08"
        start={start}
        total={total}
        zone={ny}
        select={select}
        selectRange={selectRange}
      />
    </div>,
  );
  return { select, selectRange, column: screen.getByRole('button', { name: /Choose a time/ }) };
}
const pointer = (pointerType = 'mouse') => ({ pointerId: 1, pointerType, button: 0 });

describe('FreeTimeSelect', () => {
  it('drags a 15-minute-snapped range and opens the schedule dialog with it', () => {
    const { column, selectRange, select } = setup();
    fireEvent.pointerDown(column, { ...pointer(), clientY: y(9, 7) });
    fireEvent.pointerMove(column, { ...pointer(), clientY: y(10, 40) });
    expect(screen.getByTestId('drag-selection').textContent).toMatch(/9:00\s?–\s?10:45\sAM/);
    fireEvent.pointerUp(column, { ...pointer(), clientY: y(10, 40) });
    fireEvent.click(column, { detail: 1, clientY: y(10, 40) });
    expect(selectRange).toHaveBeenCalledWith({
      start: '2026-12-08T09:00',
      end: '2026-12-08T10:45',
    });
    expect(select).not.toHaveBeenCalled();
    expect(screen.queryByTestId('drag-selection')).toBeNull();
  });

  it('drags upwards too', () => {
    const { column, selectRange } = setup();
    fireEvent.pointerDown(column, { ...pointer('pen'), clientY: y(14, 10) });
    fireEvent.pointerMove(column, { ...pointer('pen'), clientY: y(13, 0) });
    fireEvent.pointerUp(column, { ...pointer('pen'), clientY: y(13, 0) });
    expect(selectRange).toHaveBeenCalledWith({
      start: '2026-12-08T13:00',
      end: '2026-12-08T14:15',
    });
  });

  it('keeps a click as 30 minutes from the half hour clicked', () => {
    const { column, select, selectRange } = setup();
    fireEvent.pointerDown(column, { ...pointer(), clientY: y(9, 40) });
    fireEvent.pointerMove(column, { ...pointer(), clientY: y(9, 42) });
    fireEvent.pointerUp(column, { ...pointer(), clientY: y(9, 42) });
    fireEvent.click(column, { detail: 1, clientY: y(9, 42) });
    expect(selectRange).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith(start + y(9, 30) * 60_000);
  });

  it('picks 9:00 from the keyboard', () => {
    const { column, select } = setup();
    fireEvent.click(column, { detail: 0 });
    expect(select).toHaveBeenCalledWith(start + y(9) * 60_000);
  });

  it('cancels on Escape during the drag, and the release picks nothing', () => {
    const { column, select, selectRange } = setup();
    fireEvent.pointerDown(column, { ...pointer(), clientY: y(9) });
    fireEvent.pointerMove(column, { ...pointer(), clientY: y(11) });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('drag-selection')).toBeNull();
    fireEvent.pointerMove(column, { ...pointer(), clientY: y(12) });
    expect(screen.queryByTestId('drag-selection')).toBeNull();
    fireEvent.pointerUp(column, { ...pointer(), clientY: y(12) });
    fireEvent.click(column, { detail: 1, clientY: y(12) });
    expect(selectRange).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it('leaves touch to scroll, and a tap picks 30 minutes', () => {
    const { column, select, selectRange } = setup();
    fireEvent.pointerDown(column, { ...pointer('touch'), clientY: y(9) });
    fireEvent.pointerMove(column, { ...pointer('touch'), clientY: y(11) });
    expect(screen.queryByTestId('drag-selection')).toBeNull();
    fireEvent.pointerUp(column, { ...pointer('touch'), clientY: y(11) });
    fireEvent.click(column, { detail: 1, clientY: y(9, 10) });
    expect(selectRange).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith(start + y(9) * 60_000);
  });

  it('ignores a second pointer while one draws', () => {
    const { column, selectRange } = setup();
    const pen = { pointerId: 1, pointerType: 'pen', button: 0 };
    const finger = { pointerId: 2, pointerType: 'pen', button: 0 };
    fireEvent.pointerDown(column, { ...pen, clientY: y(9) });
    fireEvent.pointerMove(column, { ...pen, clientY: y(10) });
    fireEvent.pointerDown(column, { ...finger, clientY: y(15) });
    fireEvent.pointerMove(column, { ...finger, clientY: y(17) });
    fireEvent.pointerUp(column, { ...finger, clientY: y(17) });
    expect(selectRange).not.toHaveBeenCalled();
    expect(screen.getByTestId('drag-selection').textContent).toMatch(/9:00\s?–\s?10:00\sAM/);
    fireEvent.pointerUp(column, { ...pen, clientY: y(10) });
    expect(selectRange).toHaveBeenCalledWith({
      start: '2026-12-08T09:00',
      end: '2026-12-08T10:00',
    });
  });
});
