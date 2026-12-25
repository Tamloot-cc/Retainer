import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type CalendarEntryReference,
  type PresentedRecord,
  primaryCopyValue,
} from '@retainer/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import { uiFormat, useUiFormat } from '../../locales/format.js';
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

export function calendarDate(entry: CalendarEntryReference, format = uiFormat('en')) {
  const date = new Date(entry.startsAt);
  return entry.allDay
    ? format.date(date, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        timeZone: entry.timeZone ?? 'UTC',
      })
    : format.timestamp(
        date,
        { weekday: 'short', month: 'short', day: 'numeric' },
        { hour: 'numeric', minute: '2-digit' },
      );
}

function Entries({ record, period }: { record: string; period: 'upcoming' | 'past' }) {
  const { t } = useLingui();
  const format = useUiFormat();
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
    <Section title={period === 'upcoming' ? t`Upcoming` : t`Past`}>
      {query.isError ? (
        <QueryError
          error={query.error}
          title={t`Couldn’t load related events`}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? (
        <Muted>
          <Trans>Loading meetings…</Trans>
        </Muted>
      ) : null}
      {query.isSuccess && !items.length ? (
        <Muted>{period === 'upcoming' ? t`No upcoming meetings` : t`No past meetings`}</Muted>
      ) : null}
      <ul className="divide-y divide-border">
        {items.map((entry) => (
          <MeetingRow
            key={entry.id}
            time={calendarDate(entry, format)}
            startsAt={entry.startsAt}
            details={
              <>
                <Badge tone="quiet">
                  {entry.via.link === 'participant' ? t`Participant` : t`About`}
                </Badge>
                {entry.via.through ? (
                  <span>
                    <Trans>Through</Trans>{' '}
                    <RecordLink id={entry.via.through}>
                      <Trans>linked record</Trans>
                    </RecordLink>
                  </span>
                ) : null}
                {entry.status === 'cancelled' ? (
                  <Badge>
                    <Trans>Cancelled</Trans>
                  </Badge>
                ) : null}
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
  accepted: msg`Accepted`,
  declined: msg`Declined`,
  tentative: msg`Tentative`,
  needs_action: msg`No response`,
};

function AboutRecordLink({ id }: { id: string }) {
  const { t } = useLingui();
  const simple = useSimple();
  const record = useRecordLabel(id, simple);
  return (
    <RecordLink id={id}>
      <bdi>{simple && record.data ? recordTitle(record.data) : t`View record`}</bdi>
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
  const { t, i18n } = useLingui();
  const regional = useUiFormat();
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
      ? regional.date(new Date(value), { dateStyle: 'medium', timeZone: zone })
      : regional.timestamp(new Date(value), { dateStyle: 'medium' }, { timeStyle: 'short' });
  return (
    <Section title={showSummary ? t`Calendar entry` : t`Meeting links`}>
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
                {allDay ? t` · All day` : ''}
              </p>
            ) : null}
            {typeof entry.fields.status === 'string' ? (
              <Badge tone={entry.fields.status === 'confirmed' ? 'quiet' : 'neutral'}>
                {entry.fields.status === 'confirmed'
                  ? t`confirmed`
                  : entry.fields.status === 'tentative'
                    ? t`tentative`
                    : entry.fields.status === 'cancelled'
                      ? t`cancelled`
                      : entry.fields.status}
              </Badge>
            ) : null}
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
                  <Trans>Join meeting</Trans>
                </a>
              </Button>
            ) : null}
            {sourceLink && /^https?:\/\//i.test(sourceLink) ? (
              <Button asChild>
                <a href={sourceLink} target="_blank" rel="noreferrer">
                  {entry.fields.source === 'google-calendar'
                    ? t`Open in Google Calendar`
                    : t`Open at source`}
                </a>
              </Button>
            ) : null}
          </div>
        ) : null}
        <h3 className="text-sm font-medium">
          <Trans>Participants</Trans>
        </h3>
        {participants.matched.length + participants.unmatched.length ? (
          <ul className="space-y-1.5 text-sm">
            {[...participants.matched, ...participants.unmatched].map((person) => (
              <li key={person.id} className="flex flex-wrap items-center gap-2">
                {'recordId' in person ? (
                  simple ? (
                    <CandidateRecord id={person.recordId} />
                  ) : (
                    <RecordLink id={person.recordId}>{person.handle ?? t`Participant`}</RecordLink>
                  )
                ) : (
                  <span>{person.handle}</span>
                )}
                {person.role ? (
                  <Muted>
                    {person.role === 'organizer'
                      ? t`organizer`
                      : person.role === 'guest'
                        ? t`guest`
                        : person.role}
                  </Muted>
                ) : null}
                {person.response ? (
                  <Badge tone="quiet">{i18n._(statuses[person.response])}</Badge>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <Muted>{t`No participants`}</Muted>
        )}
        {about.length ? (
          <>
            <h3 className="text-sm font-medium">
              <Trans>About</Trans>
            </h3>
            <ul aria-label={t`About`}>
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
