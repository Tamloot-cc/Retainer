import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  FieldView,
  ObjectView,
  PresentedRecord,
  QueryInput,
  RecordReference,
  SavedView,
  SchemaDescription,
} from '@retainer/shared';
import { AGGREGATE_MAX_GROUPS, filterOperatorsFor } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { CircleHelp } from 'lucide-react';
import { useContext } from 'react';
import { api, useWorkspace, WorkspaceContext } from '../../api/client.js';
import { relationItems } from '../../fields/common.js';
import { fields } from '../../fields/index.js';
import { englishI18n } from '../../locales/i18n.js';
import { Code, FitList, Muted, PanelBody, Popover, SelectMenu, Stack } from '../../ui/index.js';
import { eventChannelLabel, failedToLoad, QueryError, sourceOptions } from '../state.js';
import { useAgentView } from '../view.js';

// Event type lists (5.3): the grid of an object list, with an event's
// built-in columns and links shown as columns beside its fields.

/**
 * The built-in columns and links an event list shows beside the fields. Their
 * names are reserved for event fields (`RESERVED_EVENT_FIELD_NAMES`), so none
 * can collide with a field.
 */
export const EVENT_LIST_COLUMNS = [
  'occurredAt',
  'participants',
  'about',
  'channel',
  'externalId',
] as const;
export type EventListColumn = (typeof EVENT_LIST_COLUMNS)[number];
export const isEventColumn = (name: string): name is EventListColumn =>
  (EVENT_LIST_COLUMNS as readonly string[]).includes(name);

/** The sort every event list starts with: newest first. */
export const DEFAULT_EVENT_SORT: NonNullable<QueryInput['sort']> = [
  { field: 'occurredAt', direction: 'desc' },
];

const builtIn = (
  name: EventListColumn,
  label: string,
  description: string,
  rest: Pick<FieldView, 'type' | 'settings' | 'isFilterable'>,
): FieldView => ({
  name,
  label,
  description,
  readOnly: true,
  owner: 'system',
  isProtected: true,
  isNullable: name !== 'occurredAt',
  isUnique: false,
  isSearchable: false,
  ...rest,
});

/**
 * Event list columns as fields, so the grid, column menu, sort and filter
 * treat them like any other: read-only, and filterable and sortable where
 * the query engine takes them (`occurredAt`, `channel`, `externalId`).
 * Participants and `about` read as relations to any entity (C4).
 */
export function eventColumnFields(
  schema: Pick<SchemaDescription, 'objects'>,
  i18n: I18n = englishI18n(),
): FieldView[] {
  // Links to events from before C4 still read, since a relation displays what
  // its references name; pickers offer entities only.
  const anyEntity = {
    relationCardinality: 'many_to_many' as const,
    targetObjects: schema.objects.filter((o) => o.class !== 'event').map((o) => o.nameSingular),
  };
  return [
    builtIn('occurredAt', translate(i18n)`Occurred`, translate(i18n)`When it happened`, {
      type: 'date_time',
      settings: {},
      isFilterable: true,
    }),
    builtIn(
      'participants',
      translate(i18n)`Participants`,
      translate(i18n)`Who took part: matched records and other handles`,
      {
        type: 'relation',
        settings: anyEntity,
        isFilterable: false,
      },
    ),
    builtIn('about', translate(i18n)`About`, translate(i18n)`Records the event concerns`, {
      type: 'relation',
      settings: anyEntity,
      isFilterable: false,
    }),
    builtIn(
      'channel',
      translate(i18n)`Source`,
      translate(i18n)`Where it was logged from, e.g. gmail or zoom`,
      {
        type: 'text',
        settings: {},
        isFilterable: true,
      },
    ),
    builtIn('externalId', translate(i18n)`External ID`, translate(i18n)`Its ID in that source`, {
      type: 'text',
      settings: {},
      isFilterable: true,
    }),
  ];
}

/** One built-in event column as a field, e.g. `about` for a relation to any entity. */
export const eventColumnField = (
  schema: Pick<SchemaDescription, 'objects'>,
  name: EventListColumn,
  i18n: I18n = englishI18n(),
): FieldView => eventColumnFields(schema, i18n).find((f) => f.name === name) as FieldView;

/** An event type as its list shows it: its fields, then the built-in columns. */
export function eventListObject(
  object: ObjectView,
  schema: Pick<SchemaDescription, 'objects'>,
  i18n: I18n = englishI18n(),
): ObjectView {
  if (object.class !== 'event') return object;
  const taken = new Set(object.fields.map((f) => f.name));
  return {
    ...object,
    fields: [
      ...object.fields,
      ...eventColumnFields(schema, i18n).filter((f) => !taken.has(f.name)),
    ],
  };
}

/**
 * The columns an event list shows by default, after the title: when it
 * happened, the type's own fields, participants, `about`
 * and the source. The summary is available but hidden.
 */
export function eventColumnOrder(object: ObjectView): string[] {
  const own = object.fields
    .filter(
      (f) =>
        f.type !== 'json' &&
        !f.readOnly &&
        f.name !== object.labelField &&
        f.coreRole !== 'summary' &&
        !isEventColumn(f.name),
    )
    .map((f) => f.name);
  return ['occurredAt', ...own, 'participants', 'about', 'channel'];
}

/**
 * A record with its event's built-in columns and links copied into `fields`
 * under the column names, so the grid and calendar read them like fields.
 * Participants are their matched records; other handles stay on `event`.
 */
export function withEventValues<T extends PresentedRecord>(record: T): T {
  const e = record.event;
  if (!e) return record;
  return {
    ...record,
    fields: {
      ...record.fields,
      occurredAt: e.occurredAt,
      participants: e.participants.matched.map((p) => p.recordId),
      about: e.about,
      channel: e.channel,
      externalId: e.externalId,
    },
  };
}

/**
 * Whether a list column is an event's source. Only events reserve the name: a
 * record can have its own `channel`, read-only too, such as the other side of a
 * relation or a field an extension owns.
 */
export const isSourceColumn = (field: FieldView | undefined): boolean =>
  field?.name === 'channel' &&
  field.type === 'text' &&
  field.owner === 'system' &&
  field.isProtected &&
  field.readOnly;

/** A field's value to display, in a cell or a filter: an event's source by name. */
export const displayValue = (field: FieldView | undefined, value: unknown, i18n: I18n) =>
  isSourceColumn(field) && typeof value === 'string'
    ? (field?.settings.options?.find((o) => o.value === value)?.label ??
      eventChannelLabel(value, i18n))
    : value;

/** The sources an event type has, most used first. */
function useSources(object: string, enabled = true) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: [session.workspace.id, 'aggregate', object, 'sources'],
    queryFn: ({ signal }) =>
      api.aggregate(object, { groupBy: 'channel', limit: AGGREGATE_MAX_GROUPS }, signal),
    enabled,
    // It counts every event of the type, and the sources rarely change.
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

/**
 * An event list whose Source column knows the sources' names, so an active
 * filter reads as it did in the picker. Until they load, or if they can't, a
 * source keeps its plain name.
 */
export function useNamedSources<T extends ObjectView | undefined>(object: T, filter: unknown): T {
  const { i18n } = useLingui();
  const filtered = !!filter && JSON.stringify(filter).includes('"channel"');
  const { data } = useSources(object?.nameSingular ?? '', object?.class === 'event' && filtered);
  if (!object || !filtered || !data?.groups) return object;
  const options = sourceOptions(data.groups, i18n);
  return {
    ...object,
    fields: object.fields.map((field) =>
      isSourceColumn(field) ? { ...field, settings: { ...field.settings, options } } : field,
    ),
  };
}

/**
 * Picks one of the sources an event type has: people see names, the filter
 * takes the stored channel. Fetched when the filter opens.
 */
export function SourceFilter({
  object,
  value,
  onChange,
}: {
  object: string;
  value: string;
  onChange: (channel: string) => void;
}) {
  const { t, i18n } = useLingui();
  const sources = useSources(object);
  if (failedToLoad(sources))
    return (
      <QueryError
        error={sources.error}
        title={t`Couldn’t load sources`}
        retry={() => void sources.refetch()}
        retrying={sources.isFetching}
      />
    );
  return (
    <SelectMenu
      label={t`Source`}
      fill
      value={value}
      options={sourceOptions(sources.data?.groups ?? [], i18n)}
      status={
        sources.isPending
          ? t`Loading sources…`
          : sources.data?.tooManyGroups
            ? t`Only the most used sources are listed.`
            : undefined
      }
      onChange={onChange}
    />
  );
}

/** The operators the query engine takes on a built-in column; fields keep their own. */
export function listFilterOperators(field: FieldView): readonly string[] {
  if (!isEventColumn(field.name) || !field.readOnly)
    return filterOperatorsFor(field).filter((op) => op !== 'within');
  return field.type === 'date_time' ? ['gte', 'lt', 'gt', 'lte', 'eq'] : ['eq', 'neq'];
}

/**
 * The calendar an event list offers without a saved view (`?layout=calendar`):
 * every event on the day it happened. Not stored; the grid's filter applies.
 */
export function occurredCalendar(object: ObjectView, i18n: I18n = englishI18n()): SavedView {
  const nobody = { type: 'system' as const, id: 'retainer' };
  return {
    id: '',
    object: object.nameSingular,
    name: translate(i18n)`Calendar`,
    kind: 'calendar',
    visibility: 'workspace',
    position: 0,
    filter: null,
    sort: null,
    columns: null,
    groupBy: null,
    hiddenGroups: [],
    groupAggregate: null,
    dateField: 'occurredAt',
    createdBy: nobody,
    updatedBy: nobody,
    createdAt: '',
    updatedAt: '',
    issues: [],
  };
}

/**
 * Participants: matched records linked, then other handles. Compact (a grid
 * cell) fits as many of both as the column holds on one line and counts the
 * rest; otherwise every handle is listed.
 */
export function ParticipantsCell({
  record,
  references,
  field,
  compact = true,
}: {
  record: PresentedRecord;
  references?: Record<string, RecordReference>;
  field: FieldView;
  compact?: boolean;
}) {
  const { t } = useLingui();
  const workspace = useContext(WorkspaceContext);
  const unmatched = record.event?.participants.unmatched ?? [];
  const matched = record.event?.participants.matched ?? [];
  if (compact)
    return (
      <FitList
        items={[
          // One person can be matched by several handles: key by the participant.
          ...relationItems(
            field,
            matched.map((p) => p.recordId),
            references ?? {},
            workspace,
          ).map((item, i) => ({ ...item, key: `${matched[i]?.id}\u0000${item.key}` })),
          ...unmatched.map((p) => ({
            key: `unmatched\u0000${p.id}`,
            node: (
              <span className="truncate">
                <Muted small>{p.handle || t`Unknown`}</Muted>
              </span>
            ),
          })),
        ]}
      />
    );
  const Display = fields.relation.Display;
  return (
    <>
      {matched.length ? (
        <Display field={field} value={matched.map((p) => p.recordId)} references={references} />
      ) : null}
      {unmatched.length ? (
        <Muted small>{unmatched.map((p) => p.handle || t`Unknown`).join(', ')}</Muted>
      ) : null}
    </>
  );
}

/**
 * Why an event list has no New button: one muted line. In Agent view
 * a help popover names the tool and route that log events.
 */
export function LoggedByAgents() {
  const { t } = useLingui();
  const agentView = useAgentView();
  if (!agentView)
    return (
      <Muted small>
        <Trans>Logged by agents and integrations.</Trans>
      </Muted>
    );
  return (
    <Popover
      label={t`How events are logged`}
      align="end"
      trigger={
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Trans>Logged by agents and integrations.</Trans>
          <CircleHelp size={13} aria-hidden />
        </button>
      }
    >
      <PanelBody>
        <Stack gap="small">
          <Muted>
            <Trans>Agents log events with</Trans>{' '}
            <Code>
              <Trans>log_event</Trans>
            </Code>
            <Trans>, integrations with </Trans>
            <Code>
              <Trans>POST /v1/events</Trans>
            </Code>
            <Trans>. The same source and external ID adds to the same event.</Trans>
          </Muted>
        </Stack>
      </PanelBody>
    </Popover>
  );
}
