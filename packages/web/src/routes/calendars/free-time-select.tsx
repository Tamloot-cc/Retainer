import { useLingui } from '@lingui/react/macro';
import { type MouseEvent, type PointerEvent, useEffect, useRef, useState } from 'react';
import { dateLabel, MINUTE, meetingTime, type Slot, slotDefaults } from './calendar-model.js';
import { dragRange, dragSlot, isDrag, minuteAt } from './drag-select.js';

type Range = { start: number; end: number };
/** One mouse or pen press: `range` is set once it has moved far enough to be a drag. */
type Press = {
  pointerId: number;
  fromY: number;
  fromMinute: number;
  range?: Range;
  cancelled: boolean;
};

/**
 * The free time of one day column (calendar-display.md §9.1). A click picks
 * 30 minutes from the half hour clicked; the keyboard path picks 9:00. With a
 * mouse, pressing and dragging draws a selection snapped to 15 minutes, and
 * releasing schedules it; Escape cancels. On touch or with a pen a drag
 * scrolls and a tap picks 30 minutes.
 */
export function FreeTimeSelect({
  date,
  start,
  total,
  zone,
  schedule,
}: {
  date: string;
  /** The day's first instant. */
  start: number;
  /** The day's length in minutes. */
  total: number;
  zone: string;
  /** Opens "Ask agent to schedule" with these times. */
  schedule: (slot: Slot) => void;
}) {
  const { t, i18n } = useLingui();
  const [range, setRange] = useState<Range>();
  const press = useRef<Press | null>(null);
  const skipClick = useRef(false);
  useEffect(() => {
    if (!range) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !press.current) return;
      event.preventDefault();
      event.stopPropagation();
      press.current.cancelled = true;
      setRange(undefined);
    };
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [range]);
  const minute = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return minuteAt(event.clientY, rect.top, rect.height, total);
  };
  const end = (event: PointerEvent<HTMLElement>) => {
    press.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    setRange(undefined);
  };
  const label = dateLabel(date, { dateStyle: 'full' }, i18n);
  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={t`Choose a time on ${label}`}
        className="absolute inset-0 w-full cursor-crosshair select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onPointerDown={(event) => {
          // Only a mouse drags: browsers pan for touch and pen before a handler runs
          // (`touch-action`), so a pen drag would scroll and be cancelled.
          if (event.pointerType !== 'mouse' || event.button !== 0 || press.current) return;
          press.current = {
            pointerId: event.pointerId,
            fromY: event.clientY,
            fromMinute: minute(event),
            cancelled: false,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          const pressed = press.current;
          if (!pressed || pressed.cancelled || pressed.pointerId !== event.pointerId) return;
          if (!pressed.range && !isDrag(pressed.fromY, event.clientY)) return;
          const next = dragRange(pressed.fromMinute, minute(event), total);
          if (next.start === pressed.range?.start && next.end === pressed.range.end) return;
          pressed.range = next;
          setRange(next);
        }}
        onPointerUp={(event) => {
          const pressed = press.current;
          // A second pointer while one draws neither moves nor ends the selection.
          if (!pressed || pressed.pointerId !== event.pointerId) return;
          end(event);
          if (!pressed.range && !pressed.cancelled) return;
          // The click that follows a drag or a cancelled drag picks nothing.
          skipClick.current = true;
          if (!pressed.cancelled && pressed.range) schedule(dragSlot(start, pressed.range, zone));
        }}
        // Capture lost without a release (the window lost focus): drop the drag.
        onLostPointerCapture={(event) => {
          if (press.current?.pointerId === event.pointerId) end(event);
        }}
        onPointerCancel={(event) => {
          if (press.current?.pointerId === event.pointerId) end(event);
        }}
        onClick={(event) => {
          if (skipClick.current) {
            skipClick.current = false;
            return;
          }
          const at = event.detail ? minute(event) : 9 * 60;
          const offset = Math.max(0, Math.min(total - 30, Math.floor(at / 30) * 30));
          schedule(slotDefaults(start + offset * MINUTE, zone));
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
            i18n,
          )}
        </div>
      ) : null}
    </>
  );
}
