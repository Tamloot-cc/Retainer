import { useNavigate, useParams } from '@tanstack/react-router';
import { CalendarClock } from 'lucide-react';
import { useState } from 'react';
import { useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Notice, ObjectIcon, Page, RecordAvatar } from '../../ui/index.js';
import { calendarDate } from '../calendars/record-calendar.js';
import { ExtensionRecordButtons } from '../extensions/record-buttons.js';
import { JobRecordButtons } from '../jobs/record-start.js';
import { classLabel, failedToLoad, objectByName, QueryError, recordTitle } from '../state.js';
import { RecordActions } from './actions.js';
import { useMemoryNav } from './record-memory.js';
import { RecordView, useRecord } from './record-view.js';

export function RecordPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { schema } = useWorkspace();
  const nav = useMemoryNav();
  const navigate = useNavigate();
  const record = useRecord(id);
  const [detailsId, setDetailsId] = useState<string>();
  if (!record.data)
    return (
      <Page title="Record">
        {failedToLoad(record) ? (
          <QueryError
            error={record.error}
            title="Couldn’t load this record"
            retry={() => void record.refetch()}
            retrying={record.isFetching}
          />
        ) : (
          <Notice>Loading record…</Notice>
        )}
      </Page>
    );
  const r = record.data;
  const split = !r.event && !r.calendar;
  const details = detailsId === id;
  const object = objectByName(schema, r.object);
  return (
    <Page
      layout={split ? 'record' : 'default'}
      eyebrow={classLabel(object) ?? r.object}
      eyebrowLink={
        r.calendar ? { to: '/calendar' } : { to: '/o/$object', params: { object: r.object } }
      }
      title={recordTitle(r)}
      icon={<ObjectIcon name={r.object} objectClass={object?.class} />}
      avatar={
        <RecordAvatar
          id={r.id}
          name={recordTitle(r)}
          object={r.object}
          objectClass={object?.class}
          large
        />
      }
      description={
        r.upcoming?.[0] ? (
          <button
            type="button"
            className="inline-flex text-start items-center gap-2 rounded-sm hover:underline focus-visible:outline-ring"
            onClick={() => {
              setDetailsId(undefined);
              nav.set({ tab: 'calendar', fact: undefined, fields: undefined });
            }}
            title="Open schedule"
          >
            <CalendarClock
              size={16}
              aria-hidden
              className="hidden shrink-0 text-muted-foreground @[46rem]/record:block"
            />
            <span>
              Next: <bdi>{r.upcoming[0].title}</bdi>, <bdi>{calendarDate(r.upcoming[0])}</bdi>
            </span>
          </button>
        ) : (
          `Last updated ${new Date(r.updatedAt).toLocaleString()}`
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
              {details ? 'Activity' : 'Details'}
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
      <ActionGroup stack className={split ? 'border-b border-border px-4 py-2' : undefined}>
        <ExtensionRecordButtons object={r.object} recordId={r.id} />
        <JobRecordButtons object={r.object} recordId={r.id} />
      </ActionGroup>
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
