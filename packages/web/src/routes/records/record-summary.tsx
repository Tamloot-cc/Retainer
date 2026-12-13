import {
  type FieldView,
  type FullNameValue,
  type MoneyValue,
  type ObjectView,
  type PresentedRecord,
  primaryCopyValue,
} from '@retainer/shared';
import { moneyText } from '../../fields/common.js';
import { CategoryTag } from '../../ui/index.js';

function summaryValue(field: FieldView, record: PresentedRecord) {
  const value = record.fields[field.name];
  if (value == null) return;
  switch (field.type) {
    case 'relation':
      return record.relationReferences?.[String(value)]?.label;
    case 'select':
      return field.settings.options?.find((option) => option.value === value)?.label;
    case 'money':
      return moneyText(value as MoneyValue);
    case 'date':
    case 'date_time': {
      const time = field.type === 'date_time';
      // A date without a time is a local calendar day, even west of UTC.
      const date = new Date(time ? String(value) : `${value}T12:00:00`);
      if (Number.isNaN(date.getTime())) return;
      return date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
        ...(time ? { hour: 'numeric', minute: '2-digit' } : {}),
      });
    }
    case 'boolean':
      return value ? 'Yes' : 'No';
    case 'number':
      return Number(value).toLocaleString();
    case 'full_name': {
      const { first, last } = value as FullNameValue;
      return `${first} ${last}`.trim();
    }
    case 'text':
      return String(value).trim();
    case 'emails':
    case 'phones':
    case 'links':
      return primaryCopyValue(field.type, value);
  }
}

/** Use the record's resolved values only. No extra reads or guesses from field names. */
export function recordSummary(record: PresentedRecord, object?: ObjectView) {
  return (object?.summaryFields ?? []).flatMap((name) => {
    const field = object?.fields.find((f) => f.name === name);
    if (!field || field.name === object?.labelField) return [];
    const value = summaryValue(field, record);
    return value ? [{ field, value }] : [];
  });
}

export function RecordSummary({
  items,
  record,
}: {
  items: ReturnType<typeof recordSummary>;
  record: PresentedRecord;
}) {
  return (
    <dl aria-label="Record summary" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {items.map(({ field, value }, index) => {
        const showLabel = ['date', 'number', 'boolean'].includes(field.type);
        return (
          <div
            key={field.name}
            title={`${field.label} · ${value}`}
            className="inline-flex max-w-full min-w-0 items-center gap-1"
          >
            <dt
              className={showLabel ? 'shrink-0 max-w-28 truncate text-muted-foreground' : 'sr-only'}
            >
              <bdi>{field.label}</bdi>{' '}
            </dt>
            <dd className="flex min-w-0 items-center">
              {index > 0 &&
              !showLabel &&
              items[index - 1]?.field.type !== 'select' &&
              field.type !== 'select' ? (
                <span className="me-2 text-muted-foreground" aria-hidden>
                  ·
                </span>
              ) : null}
              {field.type === 'select' ? (
                <CategoryTag value={String(record.fields[field.name])}>
                  <bdi className="truncate">{value}</bdi>
                </CategoryTag>
              ) : (
                <bdi className="truncate">{value}</bdi>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
