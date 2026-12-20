import {
  type CalendarEntryReference,
  type PresentedRecord,
  primaryCopyValue,
} from '@retainer/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import {
  Badge,
  Button,
  Empty,
  LoadMore,
  Muted,
  RecordLink,
  Section,
  Stack,
} from '../../ui/index.js';
import { useSimple } from '../developer.js';
import { CandidateRecord } from '../records/record-actions.js';
import { QueryError, recordTitle, useRecordLabel } from '../state.js';
import { MeetingRow } from './meeting-row.js';

export function calendarDate(entry: CalendarEntryReference) {
  const date = new Date(entry.startsAt);
  return entry.allDay
    ? date.toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        timeZone: entry.timeZone ?? 'UTC',
      })
    : date.toLocaleString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
}

function Entries({ record, period }: { record: string; period: 'upcoming' | 'past' }) {
  const { session } = useWorkspace();
  const query = useInfiniteQuery({
    queryKey: [session.workspace.id, 'record-calendar', record, period],
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) =>
      api.recordCalendar(record, { period, cursor: pageParam || undefined }, signal),
    getNextPageParam: (result) => result.nextCursor ?? undefined,
  });
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <Section title={period === 'upcoming' ? 'Upcoming' : 'Past'}>
      {query.isError ? (
        <QueryError
          error={query.error}
          title="Couldn’t load related events"
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? <Muted>Loading meetings…</Muted> : null}
      {query.isSuccess && !items.length ? (
        <Muted>{period === 'upcoming' ? 'No upcoming meetings' : 'No past meetings'}</Muted>
      ) : null}
      <ul className="divide-y divide-border">
        {items.map((entry) => (
          <MeetingRow
            key={entry.id}
            time={calendarDate(entry)}
            startsAt={entry.startsAt}
            details={
              <>
                <Badge>{entry.via.link === 'participant' ? 'Participant' : 'About'}</Badge>
                {entry.via.through ? (
                  <span>
                    Through <RecordLink id={entry.via.through}>linked record</RecordLink>
                  </span>
                ) : null}
                {entry.status === 'cancelled' ? <Badge>Cancelled</Badge> : null}
              </>
            }
          >
            <RecordLink id={entry.id}>{entry.title}</RecordLink>
          </MeetingRow>
        ))}
      </ul>
      {query.hasNextPage ? (
        <LoadMore loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} />
      ) : null}
    </Section>
  );
}

export function RecordCalendar({ recordId }: { recordId: string }) {
  return (
    <>
      <Entries record={recordId} period="upcoming" />
      <Entries record={recordId} period="past" />
    </>
  );
}

const statuses = {
  accepted: 'Accepted',
  declined: 'Declined',
  tentative: 'Tentative',
  needs_action: 'No response',
};

function AboutRecordLink({ id }: { id: string }) {
  const simple = useSimple();
  const record = useRecordLabel(id, simple);
  return (
    <RecordLink id={id}>
      <bdi>{simple && record.data ? recordTitle(record.data) : 'View record'}</bdi>
    </RecordLink>
  );
}

export function CalendarEntryDetails({
  entry,
  showSummary,
}: {
  entry: PresentedRecord;
  showSummary: boolean;
}) {
  const simple = useSimple();
  if (!entry.calendar) return null;
  const { participants, about } = entry.calendar;
  const sourceLink = primaryCopyValue('links', entry.fields.sourceLink);
  const joinLink = primaryCopyValue('links', entry.fields.conferenceLink);
  const startsAt = typeof entry.fields.startsAt === 'string' ? entry.fields.startsAt : null;
  const endsAt = typeof entry.fields.endsAt === 'string' ? entry.fields.endsAt : null;
  const allDay = entry.fields.allDay === true;
  const zone = typeof entry.fields.timeZone === 'string' ? entry.fields.timeZone : 'UTC';
  const format = (value: string) =>
    allDay
      ? new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: zone })
      : new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <Section title={showSummary ? 'Calendar entry' : 'Meeting links'}>
      <Stack>
        {showSummary ? (
          <>
            {startsAt && endsAt ? (
              <p className="text-sm">
                <time dateTime={startsAt}>{format(startsAt)}</time>
                {' – '}
                <time dateTime={endsAt}>
                  {format(allDay ? new Date(Date.parse(endsAt) - 1).toISOString() : endsAt)}
                </time>
                {allDay ? ' · All day' : ''}
              </p>
            ) : null}
            {typeof entry.fields.status === 'string' ? <Badge>{entry.fields.status}</Badge> : null}
            {typeof entry.fields.summary === 'string' ? (
              <p className="whitespace-pre-wrap text-sm">{entry.fields.summary}</p>
            ) : null}
            {typeof entry.fields.location === 'string' ? (
              <p className="text-sm">{entry.fields.location}</p>
            ) : null}
          </>
        ) : null}
        {joinLink || sourceLink ? (
          <div className="flex flex-wrap gap-2">
            {joinLink && /^https?:\/\//i.test(joinLink) ? (
              <Button asChild>
                <a href={joinLink} target="_blank" rel="noreferrer">
                  Join meeting
                </a>
              </Button>
            ) : null}
            {sourceLink && /^https?:\/\//i.test(sourceLink) ? (
              <Button asChild>
                <a href={sourceLink} target="_blank" rel="noreferrer">
                  {entry.fields.source === 'google-calendar'
                    ? 'Open in Google Calendar'
                    : 'Open at source'}
                </a>
              </Button>
            ) : null}
          </div>
        ) : null}
        <h3 className="text-sm font-medium">Participants</h3>
        {participants.matched.length + participants.unmatched.length ? (
          <ul className="space-y-1.5 text-sm">
            {[...participants.matched, ...participants.unmatched].map((person) => (
              <li key={person.id} className="flex flex-wrap items-center gap-2">
                {'recordId' in person ? (
                  simple ? (
                    <CandidateRecord id={person.recordId} />
                  ) : (
                    <RecordLink id={person.recordId}>{person.handle ?? 'Participant'}</RecordLink>
                  )
                ) : (
                  <span>{person.handle}</span>
                )}
                {person.role ? <Muted>{person.role}</Muted> : null}
                {person.response ? <Badge>{statuses[person.response]}</Badge> : null}
              </li>
            ))}
          </ul>
        ) : (
          <Empty title="No participants" />
        )}
        {about.length ? (
          <>
            <h3 className="text-sm font-medium">About</h3>
            <ul aria-label="About">
              {about.map((id) => (
                <li key={id}>
                  <AboutRecordLink id={id} />
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Stack>
    </Section>
  );
}
