import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  hidesEmptyGroupsByDefault,
  type ObjectView,
  relationTargets,
  type SavedView,
  type UpdateViewInput,
} from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { api, useWorkspace } from '../../api/client.js';
import { joinOr } from '../../fields/common.js';
import { idsIn } from '../../fields/ids.js';
import { useMemberNames } from '../../fields/member/member.js';
import { formatFor } from '../../locales/format.js';
import { Button } from '../../ui/index.js';
import { ActionTooltip } from '../../ui/tooltip.js';
import { displayValue } from '../events/event-list.js';
import { englishI18n } from '../records/words.js';
import { recordTitle } from '../state.js';
import { aggregateLabel, isPlainObject, operatorLabel, plainMemberName } from './list-state.js';

/** The built-in date columns every record or event has. */
const BUILT_IN_LABELS = new Map([
  ['createdAt', msg`Created at`],
  ['updatedAt', msg`Updated at`],
  ['occurredAt', msg`Occurred at`],
]);

export function fieldLabel(object: ObjectView, key: string, i18n = englishI18n()) {
  const builtIn = BUILT_IN_LABELS.get(key);
  return (
    object.fields.find((field) => field.name === key)?.label ?? (builtIn ? i18n._(builtIn) : key)
  );
}

const relativeNames = new Map([
  ['yesterday', msg`yesterday`],
  ['today', msg`today`],
  ['tomorrow', msg`tomorrow`],
  ['this_week', msg`this week`],
  ['this_month', msg`this month`],
  ['this_quarter', msg`this quarter`],
  ['this_year', msg`this year`],
  ['last_week', msg`last week`],
  ['last_month', msg`last month`],
  ['last_quarter', msg`last quarter`],
  ['last_year', msg`last year`],
  ['next_week', msg`next week`],
  ['next_month', msg`next month`],
  ['next_quarter', msg`next quarter`],
  ['next_year', msg`next year`],
]);

function valueLabel(
  value: unknown,
  options: Map<string, string>,
  relative: boolean,
  i18n = englishI18n(),
): string {
  if (Array.isArray(value))
    return joinOr(
      value.map((item) => valueLabel(item, options, relative, i18n)),
      i18n.locale === 'en' ? undefined : i18n.locale,
    );
  if (typeof value === 'boolean') return value ? translate(i18n)`Yes` : translate(i18n)`No`;
  if (typeof value === 'string') {
    const named = relative ? relativeNames.get(value) : undefined;
    return options.get(value) ?? (named ? i18n._(named) : value);
  }
  if (isPlainObject(value)) {
    for (const [direction, count] of Object.entries(value)) {
      if (typeof count !== 'number' || !['day', 'week', 'month'].includes(String(value.unit)))
        continue;
      const amount = formatFor(i18n).number(count, {
        style: 'unit',
        unit: String(value.unit),
        unitDisplay: 'long',
      });
      if (direction === 'ago') return translate(i18n)`${amount} ago`;
      if (direction === 'ahead') return translate(i18n)`${amount} from today`;
      if (direction === 'last') return translate(i18n)`the last ${amount}`;
      if (direction === 'next') return translate(i18n)`the next ${amount}`;
    }
    const label = [value.first, value.last, value.city, value.country].filter(Boolean).join(' ');
    return (
      label ||
      Object.values(value)
        .map((item) => valueLabel(item, options, false, i18n))
        .join(' ')
    );
  }
  return String(value);
}

export function describeFilter(
  filter: Record<string, unknown>,
  object: ObjectView,
  /** Names the records a relation condition points at; without it, they read as IDs do. */
  recordName?: (id: string) => string,
  i18n = englishI18n(),
  /** Names the people a member condition holds. */
  memberName = (id: string) => plainMemberName(id, i18n),
): string {
  return (
    Object.entries(filter)
      .map(([field, condition]) => {
        if ((field === 'and' || field === 'or') && Array.isArray(condition)) {
          const children = condition
            .filter(isPlainObject)
            .map((part) => describeFilter(part, object, recordName, i18n, memberName));
          return children.length > 1
            ? `(${children.join(field === 'and' ? translate(i18n)` and ` : translate(i18n)` or `)})`
            : (children[0] ??
                (field === 'and' ? translate(i18n)`All records` : translate(i18n)`No records`));
        }
        if (field === 'not' && isPlainObject(condition))
          return translate(
            i18n,
          )`Not (${describeFilter(condition, object, recordName, i18n, memberName)})`;
        const label = fieldLabel(object, field, i18n);
        const definition = object.fields.find((item) => item.name === field);
        const options = new Map(
          definition?.settings.options?.map((option) => [option.value, option.label]),
        );
        function describeValue(value: unknown, relative: boolean): string {
          const nameOf =
            definition?.type === 'member'
              ? memberName
              : definition?.type === 'relation'
                ? recordName
                : undefined;
          if (nameOf) {
            if (Array.isArray(value))
              return joinOr(
                value.map((id) => describeValue(id, relative)),
                i18n.locale === 'en' ? undefined : i18n.locale,
              );
            if (typeof value === 'string') return nameOf(value);
          }
          return valueLabel(displayValue(definition, value, i18n), options, relative, i18n);
        }
        return Object.entries(isPlainObject(condition) ? condition : { eq: condition })
          .map(([op, value]) => {
            if (op === 'isNull' || op === 'isEmpty')
              return value
                ? translate(i18n)`${label} is empty`
                : translate(i18n)`${label} is not empty`;
            const relative = op === 'within' || ['gt', 'gte', 'lt', 'lte'].includes(op);
            const operator = (
              {
                gt: translate(i18n)`is after`,
                gte: translate(i18n)`is on or after`,
                lt: translate(i18n)`is before`,
                lte: translate(i18n)`is on or before`,
              } as Record<string, string>
            )[op];
            const date =
              object.fields.some(
                (f) => f.name === field && (f.type === 'date' || f.type === 'date_time'),
              ) || BUILT_IN_LABELS.has(field);
            return `${label} ${(date && operator) || operatorLabel(op, i18n)} ${describeValue(value, relative)}`;
          })
          .join(translate(i18n)` and `);
      })
      .filter(Boolean)
      .join(translate(i18n)` and `) || translate(i18n)`All records`
  );
}

// Resolve only the relation IDs in an explicit filter, in batches by target object.
function relationFilterReads(filter: Record<string, unknown>, object: ObjectView) {
  const targets = new Map<string, Set<string>>();
  function visit(part: Record<string, unknown>) {
    for (const [name, condition] of Object.entries(part)) {
      if ((name === 'and' || name === 'or') && Array.isArray(condition)) {
        for (const child of condition) if (isPlainObject(child)) visit(child);
      } else if (name === 'not' && isPlainObject(condition)) {
        visit(condition);
      } else {
        const field = object.fields.find((item) => item.name === name);
        if (field?.type !== 'relation') continue;
        const values = Object.values(isPlainObject(condition) ? condition : { eq: condition })
          .flat()
          .filter((value): value is string => typeof value === 'string');
        if (!values.length) continue;
        for (const target of relationTargets(field)) {
          const ids = targets.get(target) ?? new Set<string>();
          for (const id of values) ids.add(id);
          targets.set(target, ids);
        }
      }
    }
  }
  visit(filter);
  return [...targets].flatMap(([target, ids]) => {
    const values = [...ids].sort();
    const reads: { target: string; ids: string[] }[] = [];
    for (let start = 0; start < values.length; start += 200)
      reads.push({ target, ids: values.slice(start, start + 200) });
    return reads;
  });
}

/** The member IDs a filter names, whose names must be read. */
export function filterMemberIds(filter: unknown, object: ObjectView): string[] {
  if (Array.isArray(filter)) return filter.flatMap((part) => filterMemberIds(part, object));
  if (!isPlainObject(filter)) return [];
  return Object.entries(filter).flatMap(([name, condition]) => {
    if (name === 'and' || name === 'or' || name === 'not')
      return filterMemberIds(condition, object);
    if (!object.fields.some((f) => f.name === name && f.type === 'member')) return [];
    return (isPlainObject(condition) ? Object.values(condition) : [condition]).flatMap(idsIn);
  });
}

export function SimpleFilterSummary({
  filter,
  object,
  search,
  onClear,
}: {
  filter: Record<string, unknown> | undefined;
  object: ObjectView;
  search: string;
  /** Drops the filters and search shown here, back to the view as saved. */
  onClear: () => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const reads = relationFilterReads(filter ?? {}, object);
  const labels = useQuery({
    queryKey: [session.workspace.id, 'view-filter-labels', reads],
    enabled: reads.length > 0,
    queryFn: async ({ signal }) => {
      const pages = await Promise.allSettled(
        reads.map(({ target, ids }) =>
          api.queryRecords(target, { filter: { id: { in: ids } }, limit: 200 }, signal),
        ),
      );
      return {
        names: Object.fromEntries(
          pages.flatMap((page) =>
            page.status === 'fulfilled'
              ? page.value.records.map((record) => [record.id, recordTitle(record)] as const)
              : [],
          ),
        ),
        incomplete: pages.some((page) => page.status === 'rejected'),
      };
    },
  });
  const incomplete = !!(labels.error || labels.data?.incomplete);
  const recordName = (id: string) =>
    labels.data?.names[id] ?? (incomplete ? t`Couldn't load record name` : t`Unavailable record`);
  const memberName = useMemberNames(filterMemberIds(filter, object));
  return (
    <section
      aria-label={t`Active filters`}
      className="flex flex-wrap items-center gap-2 px-2 pb-2 text-xs text-muted-foreground"
    >
      {search.trim() && (
        <span>
          <Trans>Search:</Trans> <bdi>{search.trim()}</bdi>
        </span>
      )}
      {filter && Object.keys(filter).length > 0 && (
        <bdi className="rounded border border-border px-2 py-1">
          {reads.length && labels.isPending
            ? t`Loading filter labels…`
            : describeFilter(filter, object, recordName, i18n, memberName)}
        </bdi>
      )}
      {incomplete && (
        <Button variant="ghost" size="small" touch onClick={() => void labels.refetch()}>
          <Trans>Retry filter labels</Trans>
        </Button>
      )}
      <Button variant="ghost" size="small" touch onClick={onClear}>
        <Trans>Clear filters</Trans>
      </Button>
    </section>
  );
}

export function SettingsSummary({
  view,
  object,
  filters,
  change,
}: {
  view: SavedView;
  object: ObjectView;
  filters: { text: string; remove?: () => void }[];
  change?: (patch: UpdateViewInput) => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const field = object.fields.find((item) => item.name === view.groupBy);
  const targets = field?.type === 'relation' ? relationTargets(field) : [];
  const ids = view.hiddenGroups.filter((id): id is string => id !== null);
  const labels = useQuery({
    queryKey: [session.workspace.id, 'view-group-labels', targets, ids],
    enabled: targets.length > 0 && ids.length > 0,
    queryFn: async ({ signal }) => {
      const pages = await Promise.all(
        targets.map((target) =>
          api.queryRecords(target, { filter: { id: { in: ids } }, limit: 200 }, signal),
        ),
      );
      return Object.fromEntries(
        pages.flatMap((page) => page.records.map((record) => [record.id, recordTitle(record)])),
      );
    },
  });
  const memberName = useMemberNames(field?.type === 'member' ? ids : []);
  const parts: { text: string; remove?: () => void }[] = [];
  function add(text: string, patch: UpdateViewInput) {
    parts.push({ text, remove: change ? () => change(patch) : undefined });
  }
  const label = (name: string) => fieldLabel(object, name, i18n);
  if (view.kind !== 'table')
    add(view.kind === 'board' ? t`Board layout` : t`Calendar layout`, {
      kind: 'table',
      dateField: null,
    });
  if (view.groupBy) {
    add(t`Grouped by ${label(view.groupBy)}`, {
      groupBy: null,
      granularity: null,
      groupOrder: null,
      hideEmptyGroups: null,
      hiddenGroups: null,
      groupAggregate: null,
      ...(view.kind === 'board' ? { kind: 'table' } : {}),
    });
    if (view.granularity) add(t`By ${view.granularity}`, { granularity: null });
    if (view.groupOrder && view.groupOrder !== 'default')
      add(view.groupOrder === 'asc' ? t`Groups ascending` : t`Groups descending`, {
        groupOrder: null,
      });
    else if (field?.type === 'relation') parts.push({ text: t`Most records first` });
    const hidesByDefault = hidesEmptyGroupsByDefault(field);
    if (view.hideEmptyGroups ?? hidesByDefault)
      add(t`Empty groups hidden`, { hideEmptyGroups: hidesByDefault ? false : null });
    else if (hidesByDefault) add(t`Empty groups shown`, { hideEmptyGroups: null });
    if (view.hiddenGroups.length) {
      const options = new Map(
        field?.settings.options?.map((option) => [option.value, option.label]),
      );
      const values = view.hiddenGroups.map((value) =>
        value === null
          ? field?.type === 'member'
            ? t`No one`
            : t`No value`
          : field?.type === 'member'
            ? memberName(value)
            : (options.get(value) ?? labels.data?.[value] ?? value),
      );
      add(t`Hidden groups: ${values.join(', ')}`, { hiddenGroups: null });
    }
    if (view.groupAggregate) {
      const { field, op } = view.groupAggregate;
      const schemaField = object.fields.find((item) => item.name === field);
      add(
        t`${schemaField ? aggregateLabel(schemaField, op, i18n) : op} of ${label(field)} per group`,
        {
          groupAggregate: null,
        },
      );
    }
  }
  if (view.kind === 'calendar' && view.dateField)
    add(t`Placed by ${label(view.dateField)}`, { dateField: null, kind: 'table' });
  if (view.sort?.length)
    view.sort.forEach(({ field, direction }, index) => {
      const type = object.fields.find((item) => item.name === field)?.type;
      const order =
        type === 'number' || type === 'money'
          ? direction === 'desc'
            ? t`largest first`
            : t`smallest first`
          : direction === 'desc'
            ? t`descending`
            : t`ascending`;
      add(t`Sorted by ${label(field)}, ${order}`, {
        sort: view.sort?.filter((_, i) => i !== index) ?? null,
      });
    });
  if (view.columns) {
    const columns = view.columns;
    add(
      t`Columns: ${[object.labelField, ...view.columns.order]
        .filter((name): name is string => !!name)
        .map(label)
        .join(', ')}`,
      { columns: null },
    );
    if (columns.widths && Object.keys(columns.widths).length > 0) {
      const { widths, ...defaults } = columns;
      add(
        t`Column widths · ${Object.entries(widths)
          .map(([name, width]) => `${label(name)} ${width} px`)
          .join(', ')}`,
        { columns: defaults },
      );
    }
    for (const [name, op] of Object.entries(columns.aggregates ?? {})) {
      const field = object.fields.find((item) => item.name === name);
      if (!field) continue;
      const aggregates = { ...columns.aggregates };
      delete aggregates[name];
      add(t`${aggregateLabel(field, op, i18n)} of ${label(name)} in the footer`, {
        columns: { ...columns, aggregates },
      });
    }
  }
  parts.push(...filters);
  if (view.search) add(t`Matching “${view.search}”`, { search: null });
  if (!parts.length) return null;
  return (
    <ul
      aria-label={t`View settings`}
      title={view.description ?? undefined}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
    >
      {parts.map(({ text, remove }) => (
        <li key={text} className="inline-flex min-w-0 items-center gap-1 wrap-anywhere">
          {text}
          {remove && (
            <ActionTooltip label={t`Remove ${text}`}>
              <button
                type="button"
                onClick={remove}
                aria-label={t`Remove ${text}`}
                className="flex shrink-0 items-center justify-center rounded p-1.5 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-8"
              >
                <X size={12} />
              </button>
            </ActionTooltip>
          )}
        </li>
      ))}
    </ul>
  );
}
