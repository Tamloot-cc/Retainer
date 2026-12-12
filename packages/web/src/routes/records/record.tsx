import { useNavigate, useParams } from '@tanstack/react-router';
import { useWorkspace } from '../../api/client.js';
import { ActionGroup, Notice, ObjectIcon, Page, RecordAvatar } from '../../ui/index.js';
import { calendarDate } from '../calendars/record-calendar.js';
import { ExtensionRecordButtons } from '../extensions/record-buttons.js';
import { JobRecordButtons } from '../jobs/record-start.js';
import { RoutineButtons } from '../routines/record-buttons.js';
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
  const object = objectByName(schema, r.object);
  return (
    <Page
      eyebrow={classLabel(objectByName(schema, r.object)) ?? r.object}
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
        r.upcoming?.[0]
          ? `Next: ${r.upcoming[0].title}, ${calendarDate(r.upcoming[0])}`
          : `Last updated ${new Date(r.updatedAt).toLocaleString()}`
      }
      actions={
        <RecordActions
          record={r}
          requestedId={id}
          onGone={() =>
            void navigate(
              r.calendar ? { to: '/calendar' } : { to: '/o/$object', params: { object: r.object } },
            )
          }
        />
      }
    >
      <ActionGroup stack>
        <ExtensionRecordButtons object={r.object} recordId={r.id} />
        <JobRecordButtons object={r.object} recordId={r.id} />
        <RoutineButtons object={r.object} recordId={r.id} />
      </ActionGroup>
      <RecordView key={r.id} record={r} requestedId={id} nav={nav} />
    </Page>
  );
}
