import { Trans, useLingui } from '@lingui/react/macro';
import { useLocation, useNavigate, useParams, useRouter } from '@tanstack/react-router';
import { CalendarClock } from 'lucide-react';
import { useState } from 'react';
import { useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { ActionGroup, Button, Notice, ObjectIcon, Page, RecordAvatar } from '../../ui/index.js';
import { calendarDate } from '../calendars/record-calendar.js';
import { useSimple } from '../developer.js';
import { ExtensionRecordButtons } from '../extensions/record-buttons.js';
import { JobRecordButtons } from '../jobs/record-start.js';
import { classLabel, failedToLoad, objectByName, QueryError, recordTitle } from '../state.js';
import { RecordActions, RecordRunButtons } from './actions.js';
import { useMemoryNav } from './record-memory.js';
import { RecordSummary, recordSummary } from './record-summary.js';
import { RecordView, useRecord } from './record-view.js';

export function RecordPage() {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const { id } = useParams({ strict: false }) as { id: string };
  const simple = useSimple();
  const router = useRouter();
  const fromList = useLocation({ select: (location) => !!location.state.fromList });
  const { schema } = useWorkspace();
  const nav = useMemoryNav();
  const navigate = useNavigate();
  const record = useRecord(id);
  const [detailsId, setDetailsId] = useState<string>();
  if (!record.data)
    return (
      <Page title={t({ message: 'Record', context: 'CRM entry' })}>
        {failedToLoad(record) ? (
          <QueryError
            error={record.error}
            title={t`Couldn’t load this record`}
            retry={() => void record.refetch()}
            retrying={record.isFetching}
          />
        ) : (
          <Notice>
            <Trans>Loading record…</Trans>
          </Notice>
        )}
      </Page>
    );
  const r = record.data;
  const split = !r.event && !r.calendar;
  const details = detailsId === id;
  const object = objectByName(schema, r.object);
  const summary = recordSummary(r, object, i18n);
  const description = summary.length ? (
    <RecordSummary record={r} items={summary} />
  ) : r.upcoming?.[0] ? (
    <button
      type="button"
      className="inline-flex text-start items-center gap-2 rounded-sm hover:underline focus-visible:outline-ring"
      onClick={() => {
        setDetailsId(undefined);
        nav.set({ tab: 'calendar', fact: undefined, fields: undefined });
      }}
      title={t`Open schedule`}
    >
      <CalendarClock
        size={16}
        aria-hidden
        className="hidden shrink-0 text-muted-foreground @[46rem]/record:block"
      />
      <span className="line-clamp-2 [overflow-wrap:anywhere]">
        <Trans>Next: </Trans>
        <bdi>{r.upcoming[0].title}</bdi>,{' '}
        <bdi className="whitespace-nowrap">{calendarDate(r.upcoming[0], format)}</bdi>
      </span>
    </button>
  ) : (
    t`Last updated ${format.timestamp(new Date(r.updatedAt))}`
  );
  return (
    <Page
      layout={split ? 'record' : 'default'}
      eyebrow={simple ? (object?.labelPlural ?? r.object) : (classLabel(object, i18n) ?? r.object)}
      eyebrowLink={
        r.calendar ? { to: '/calendar' } : { to: '/o/$object', params: { object: r.object } }
      }
      // From a list, go back to it as it was: its view, filters and search.
      onEyebrow={fromList ? () => router.history.back() : undefined}
      title={recordTitle(r, t`Untitled record`)}
      icon={<ObjectIcon name={r.object} objectClass={object?.class} />}
      avatar={
        <RecordAvatar
          id={r.id}
          name={recordTitle(r, t`Untitled record`)}
          object={r.object}
          objectClass={object?.class}
          large
        />
      }
      description={
        split ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <div className="min-w-0 flex-1 basis-full @[28rem]/record:basis-56">{description}</div>
            <RecordRunButtons key={r.id} record={r} />
          </div>
        ) : (
          description
        )
      }
      actions={
        <>
          {split ? (
            <Button
              size="small"
              touch
              className="@[46rem]/record:hidden"
              onClick={() => setDetailsId(details ? undefined : id)}
            >
              {details ? t`Activity` : t`Details`}
            </Button>
          ) : null}
          <RecordActions
            record={r}
            requestedId={id}
            onGone={() =>
              void navigate(
                r.calendar
                  ? { to: '/calendar' }
                  : { to: '/o/$object', params: { object: r.object } },
              )
            }
          />
        </>
      }
    >
      {!split ? (
        <ActionGroup stack>
          <ExtensionRecordButtons object={r.object} recordId={r.id} />
          <JobRecordButtons object={r.object} recordId={r.id} />
        </ActionGroup>
      ) : null}
      <RecordView
        pagePane={split ? (details ? 'details' : 'activity') : undefined}
        key={r.id}
        record={r}
        requestedId={id}
        nav={nav}
      />
    </Page>
  );
}
