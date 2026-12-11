import { type PointerEvent, useEffect, useRef, useState } from 'react';
import { dateLabel, MINUTE, meetingTime, type Slot } from './calendar-model.js';
import { dragRange, dragSlot, isDrag, minuteAt } from './drag-select.js';

type Range = { start: number; end: number };
type Press = {
  pointerId: number;
  fromY: number;
  fromMinute: number;
  moved: boolean;
  cancelled: boolean;
};

/**
 * The free time of one day column (calendar-display.md §9.1). A click picks
 * 30 minutes from the half hour clicked; the keyboard path picks 9:00. With a
 * mouse or pen, pressing and dragging draws a selection snapped to 15
 * minutes, and releasing calls `selectRange` with it; Escape cancels. On
 * touch a drag scrolls and a tap picks 30 minutes.
 */
export function FreeTimeSelect({
  date,
  start,
  total,
  zone,
  select,
  selectRange,
}: {
  date: string;
  /** The day's first instant. */
  start: number;
  /** The day's length in minutes. */
  total: number;
  zone: string;
  select: (instant: number) => void;
  selectRange: (slot: Slot) => void;
}) {
  const [range, setRange] = useState<Range>();
  const press = useRef<Press | null>(null);
  const current = useRef<Range | undefined>(undefined);
  const skipClick = useRef(false);
  const show = (next: Range | undefined) => {
    current.current = next;
    setRange(next);
  };
  useEffect(() => {
    if (!range) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !press.current) return;
      event.preventDefault();
      event.stopPropagation();
      press.current.cancelled = true;
      current.current = undefined;
      setRange(undefined);
    };
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [range]);
  const minute = (event: PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return minuteAt(event.clientY, rect.top, rect.height, total);
  };
  const release = (event: PointerEvent<HTMLElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const label = dateLabel(date, { dateStyle: 'full' });
  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Choose a time on ${label}`}
        className="absolute inset-0 w-full cursor-crosshair select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onPointerDown={(event) => {
          if (event.pointerType === 'touch' || event.button !== 0) return;
          if (press.current) return;
          press.current = {
            pointerId: event.pointerId,
            fromY: event.clientY,
            fromMinute: minute(event),
            moved: false,
            cancelled: false,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          const pressed = press.current;
          if (!pressed || pressed.cancelled || pressed.pointerId !== event.pointerId) return;
          if (!pressed.moved && !isDrag(pressed.fromY, event.clientY)) return;
          pressed.moved = true;
          show(dragRange(pressed.fromMinute, minute(event), total));
        }}
        onPointerUp={(event) => {
          const pressed = press.current;
          // Another pointer (a finger while a pen draws) neither moves nor ends the selection.
          if (pressed && pressed.pointerId !== event.pointerId) return;
          press.current = null;
          release(event);
          if (!pressed || (!pressed.moved && !pressed.cancelled)) return;
          // The click that follows a drag or a cancelled drag picks nothing.
          skipClick.current = true;
          const selected = current.current;
          show(undefined);
          if (!pressed.cancelled && selected) selectRange(dragSlot(start, selected, zone));
        }}
        // Capture lost without a release (the window lost focus): drop the drag.
        onLostPointerCapture={(event) => {
          if (press.current?.pointerId !== event.pointerId) return;
          press.current = null;
          show(undefined);
        }}
        onPointerCancel={(event) => {
          if (press.current && press.current.pointerId !== event.pointerId) return;
          press.current = null;
          release(event);
          show(undefined);
        }}
        onClick={(event) => {
          if (skipClick.current) {
            skipClick.current = false;
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const at = event.detail ? ((event.clientY - rect.top) / rect.height) * total : 9 * 60;
          const offset = Math.max(0, Math.min(total - 30, Math.floor(at / 30) * 30));
          select(start + offset * MINUTE);
        }}
      />
      {range ? (
        <div
          data-testid="drag-selection"
          className="pointer-events-none absolute inset-x-0.5 z-20 overflow-hidden rounded border border-accent bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-foreground tabular-nums"
          style={{
            top: `${(range.start / total) * 100}%`,
            height: `${((range.end - range.start) / total) * 100}%`,
          }}
        >
          {meetingTime(
            new Date(start + range.start * MINUTE).toISOString(),
            new Date(start + range.end * MINUTE).toISOString(),
            zone,
          )}
        </div>
      ) : null}
    </>
  );
}
