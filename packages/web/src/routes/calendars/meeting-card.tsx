import * as PopoverPrimitive from '@radix-ui/react-popover';
import type { CalendarResponse, PresentedRecord } from '@retainer/shared';
import { ExternalLink, MapPin } from 'lucide-react';
import {
  cloneElement,
  createContext,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { BottomSheet } from '../../ui/bottom-sheet.js';
import type { CalendarColor } from '../../ui/colors.js';
import { cn, PANEL, PLACEMENT } from '../../ui/core.js';
import { Button } from '../../ui/index.js';
import { useRecord } from '../records/record-view.js';
import { civil, dateLabel, localDateTime, type Meeting, meetingTime } from './calendar-model.js';
import { durationLabel } from './free-gaps.js';

/** Below this calendar width the card opens as a bottom sheet (calendar-display.md §7). */
export const PHONE_QUERY = '(max-width: 47.99rem)';

export const responseLabels: Partial<Record<CalendarResponse, string>> = {
  tentative: 'Tentative',
  needs_action: 'No response',
};

/** Set by the Calendar page from `usePhoneLayout`: whether meeting cards open as bottom sheets. */
export const PhoneLayout = createContext(false);
export const usePhone = () => useContext(PhoneLayout);

/** Whether the calendar is laid out for a phone; follows the window as it resizes. */
export function usePhoneLayout() {
  const [phone, setPhone] = useState(() => window.matchMedia?.(PHONE_QUERY).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(PHONE_QUERY);
    if (!query) return;
    const change = () => setPhone(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return phone;
}

/**
 * When a meeting happens, for its card: "Tue, Dec 8 · 3:00 – 5:00 PM · 2 hr",
 * "Tue, Dec 8 · All day", or the date range of an item over several days.
 */
export function meetingWhen(item: Meeting, zone: string) {
  if (item.allDay && item.dates) {
    const [first, end] = item.dates;
    const last = new Date(Date.parse(`${end}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    if (last <= first)
      return `${dateLabel(first, { weekday: 'short', month: 'short', day: 'numeric' })} · All day`;
    return new Intl.DateTimeFormat(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).formatRange(new Date(`${first}T00:00:00Z`), new Date(`${last}T00:00:00Z`));
  }
  const from = Date.parse(item.from);
  const to = Date.parse(item.to);
  const time = meetingTime(item.from, item.to, zone);
  const sameDay = localDateTime(new Date(to - 1), zone).slice(0, 10) === civil(item.from, zone);
  if (!sameDay || to - from >= 86_400_000) return `${time} · ${durationLabel(to - from)}`;
  const day = dateLabel(civil(item.from, zone), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  return to > from ? `${day} · ${time} · ${durationLabel(to - from)}` : `${day} · ${time}`;
}

/** The location and Join link the calendar read leaves out, from the entry record. */
export function entryDetails(record: Pick<PresentedRecord, 'fields'> | undefined) {
  const location = record?.fields.location;
  const link = record?.fields.conferenceLink as { primary?: { url?: unknown } | null } | undefined;
  const url = typeof link?.primary?.url === 'string' ? link.primary.url : undefined;
  return {
    location: typeof location === 'string' && location.trim() ? location.trim() : undefined,
    join: url && /^https?:\/\//i.test(url) ? url : undefined,
  };
}

function Details({
  item,
  zone,
  response,
  id,
}: {
  item: Meeting & { id: string };
  zone: string;
  response?: CalendarResponse;
  id: string;
}) {
  // The record sheet's query: opening the sheet from the card is then instant.
  const record = useRecord(item.id);
  const { location, join } = entryDetails(record.data);
  const responseLabel = response ? responseLabels[response] : undefined;
  return (
    <div
      id={id}
      className="flex flex-col gap-1.5 text-sm"
      aria-busy={record.isPending || undefined}
    >
      <p>{meetingWhen(item, zone)}</p>
      <p className="text-muted-foreground">{item.calendars.map(({ name }) => name).join(', ')}</p>
      {responseLabel ? <p className="text-muted-foreground">{responseLabel}</p> : null}
      {location ? (
        <p className="flex items-start gap-1.5 wrap-anywhere">
          <MapPin size={14} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
          <span>
            <span className="sr-only">Location: </span>
            {location}
          </span>
        </p>
      ) : null}
      {join ? (
        <a
          href={join}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-8 items-center gap-1.5 self-start font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11"
        >
          Join <ExternalLink size={13} aria-hidden />
        </a>
      ) : null}
    </div>
  );
}

function Heading({ item, color }: { item: Meeting; color?: CalendarColor }) {
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <span className="flex h-[1lh] items-center" data-color={color}>
        <span aria-hidden className="category-dot inline-flex size-2 shrink-0 rounded-full" />
      </span>
      <span className="min-w-0 wrap-anywhere">{item.label}</span>
    </span>
  );
}

/**
 * A meeting's card: a small look at it, opened by a click on `children` (the
 * meeting's button, which must not handle the click itself). A popover beside
 * the meeting, or a bottom sheet on a phone. Enter opens it with focus on
 * Open; Escape closes it and focus returns to the meeting. Open opens the
 * record sheet. Busy blocks have no card.
 */
export function MeetingPeek({
  item,
  zone,
  color,
  response,
  phone,
  open,
  children,
}: {
  item: Meeting & { id: string };
  zone: string;
  color?: CalendarColor;
  response?: CalendarResponse;
  phone: boolean;
  open: (id: string) => void;
  children: ReactElement<{ onClick?: (event: MouseEvent<HTMLElement>) => void }>;
}) {
  const [isOpen, setOpen] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  // Open hands focus to the record sheet, so closing the card mustn't take it back.
  const handingOff = useRef(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const openRecord = () => {
    handingOff.current = true;
    setOpen(false);
    open(item.id);
  };
  const focusOpen = (event: Event) => {
    event.preventDefault();
    handingOff.current = false;
    openButton.current?.focus();
  };
  const closeFocus = (event: Event) => {
    event.preventDefault();
    if (!handingOff.current) trigger.current?.focus({ preventScroll: true });
  };
  const footer: ReactNode = (
    <Button ref={openButton} size="small" variant="outline" onClick={openRecord}>
      Open
    </Button>
  );
  if (phone) {
    return (
      <>
        {cloneElement(children, {
          onClick: (event: MouseEvent<HTMLElement>) => {
            trigger.current = event.currentTarget;
            setOpen(true);
          },
        })}
        {isOpen ? (
          <BottomSheet
            title={item.label}
            heading={<Heading item={item} color={color} />}
            description="Meeting details"
            onClose={() => setOpen(false)}
            onOpenAutoFocus={focusOpen}
            onCloseAutoFocus={closeFocus}
            footer={footer}
          >
            <Details item={item} zone={zone} response={response} id={detailsId} />
          </BottomSheet>
        ) : null}
      </>
    );
  }
  return (
    <PopoverPrimitive.Root open={isOpen} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger
        asChild
        ref={trigger as Ref<HTMLButtonElement>}
        aria-haspopup="dialog"
      >
        {children}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side="right"
          align="start"
          {...PLACEMENT}
          aria-label={item.label}
          aria-describedby={detailsId}
          onOpenAutoFocus={focusOpen}
          onCloseAutoFocus={closeFocus}
          className={cn(
            PANEL,
            'flex max-h-[min(var(--radix-popover-content-available-height),28rem)] w-[min(92vw,20rem)] flex-col gap-3 overflow-y-auto p-3',
          )}
        >
          <h2 className="text-sm font-semibold">
            <Heading item={item} color={color} />
          </h2>
          <Details item={item} zone={zone} response={response} id={detailsId} />
          <div className="flex justify-end">{footer}</div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
