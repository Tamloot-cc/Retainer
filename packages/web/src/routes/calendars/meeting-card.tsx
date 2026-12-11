import * as PopoverPrimitive from '@radix-ui/react-popover';
import type { PresentedRecord } from '@retainer/shared';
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
import { cn, PANEL, PLACEMENT } from '../../ui/core.js';
import { Button } from '../../ui/index.js';
import { useRecord } from '../records/record-view.js';
import {
  civil,
  dateLabel,
  dateRangeLabel,
  daySpan,
  isDayItem,
  type Meeting,
  meetingTime,
  responseLabels,
} from './calendar-model.js';
import { durationLabel } from './free-gaps.js';

/** Below this calendar width the card opens as a bottom sheet (calendar-display.md §7). */
export const PHONE_QUERY = '(max-width: 47.99rem)';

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

const DAY_OPTIONS = { weekday: 'short', month: 'short', day: 'numeric' } as const;

/**
 * When a meeting happens, for its card: "Tue, Dec 8 · 3:00 – 5:00 PM · 2 hr",
 * "Tue, Dec 8 · All day", or the date range of an item over several days.
 */
export function meetingWhen(item: Meeting, zone: string) {
  if (item.allDay && item.dates) {
    const { first, last } = daySpan(item, zone);
    return first === last
      ? `${dateLabel(first, DAY_OPTIONS)} · All day`
      : dateRangeLabel(first, last, DAY_OPTIONS);
  }
  const from = Date.parse(item.from);
  const to = Date.parse(item.to);
  const time = meetingTime(item.from, item.to, zone);
  const length = durationLabel(to - from);
  if (isDayItem(item) || civil(new Date(to - 1), zone) !== civil(item.from, zone))
    return `${time} · ${length}`;
  const day = dateLabel(civil(item.from, zone), DAY_OPTIONS);
  return to > from ? `${day} · ${time} · ${length}` : `${day} · ${time}`;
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

function Details({ item, zone, id }: { item: Meeting & { id: string }; zone: string; id: string }) {
  // The record sheet's query: opening the sheet from the card is then instant.
  const record = useRecord(item.id);
  const { location, join } = entryDetails(record.data);
  const responseLabel = item.response ? responseLabels[item.response] : undefined;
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

function Heading({ item }: { item: Meeting }) {
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <span className="flex h-[1lh] items-center" data-color={item.color}>
        <span aria-hidden className="category-dot inline-flex size-2 shrink-0 rounded-full" />
      </span>
      <span className="min-w-0 wrap-anywhere">{item.label}</span>
    </span>
  );
}

/** The card's width (`w-[min(92vw,20rem)]`) and its distance from the edges. */
const CARD_REM = 20;
const EDGE_PX = PLACEMENT.sideOffset + PLACEMENT.collisionPadding;

/**
 * Which side of a meeting its card opens on, so it never covers the meeting:
 * right, then left, then below (it flips above when there's no room) when the
 * meeting is too wide for either, like a lone meeting in Day view.
 */
export function cardSide(
  meeting: { left: number; right: number },
  viewport: number,
  rem = 16,
): 'right' | 'left' | 'bottom' {
  const card = Math.min(viewport * 0.92, CARD_REM * rem);
  if (meeting.right + EDGE_PX + card <= viewport) return 'right';
  if (meeting.left - EDGE_PX - card >= 0) return 'left';
  return 'bottom';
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
  open,
  children,
}: {
  item: Meeting & { id: string };
  zone: string;
  open: (id: string) => void;
  children: ReactElement<{ onClick?: (event: MouseEvent<HTMLElement>) => void }>;
}) {
  const phone = usePhone();
  const [isOpen, setOpen] = useState(false);
  const [side, setSide] = useState<'right' | 'left' | 'bottom'>('right');
  const trigger = useRef<HTMLElement | null>(null);
  // Open hands focus to the record sheet, so closing the card mustn't take it back.
  const handingOff = useRef(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const openRecord = () => {
    handingOff.current = true;
    // The record sheet returns focus to what had it when it opened: this meeting,
    // not another segment of it (a bar in an earlier week) with the same record.
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
    open(item.id);
  };
  const focusOpen = (event: Event) => {
    event.preventDefault();
    handingOff.current = false;
    openButton.current?.focus();
  };
  const handOff = (event: Event) => {
    if (handingOff.current) event.preventDefault();
  };
  // The bottom sheet is rendered to open, so it has no trigger to return focus to.
  const closeSheetFocus = (event: Event) => {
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
            heading={<Heading item={item} />}
            description="Meeting details"
            onClose={() => setOpen(false)}
            onOpenAutoFocus={focusOpen}
            onCloseAutoFocus={closeSheetFocus}
            footer={footer}
          >
            <Details item={item} zone={zone} id={detailsId} />
          </BottomSheet>
        ) : null}
      </>
    );
  }
  return (
    <PopoverPrimitive.Root
      open={isOpen}
      onOpenChange={(next) => {
        const rect = trigger.current?.getBoundingClientRect();
        if (next && rect)
          setSide(
            cardSide(
              rect,
              document.documentElement.clientWidth,
              Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
            ),
          );
        setOpen(next);
      }}
    >
      <PopoverPrimitive.Trigger
        asChild
        ref={trigger as Ref<HTMLButtonElement>}
        aria-haspopup="dialog"
      >
        {children}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side={side}
          align="start"
          {...PLACEMENT}
          aria-label={item.label}
          aria-describedby={detailsId}
          onOpenAutoFocus={focusOpen}
          // Radix returns focus to the meeting on Escape, and leaves it where an
          // outside click put it; only the hand-off to the record sheet keeps it.
          onCloseAutoFocus={handOff}
          className={cn(
            PANEL,
            'flex max-h-[min(var(--radix-popover-content-available-height),28rem)] w-[min(92vw,20rem)] flex-col gap-3 overflow-y-auto p-3',
          )}
        >
          <h2 className="text-sm font-semibold">
            <Heading item={item} />
          </h2>
          <Details item={item} zone={zone} id={detailsId} />
          <div className="flex justify-end">{footer}</div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
