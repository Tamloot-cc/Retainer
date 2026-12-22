import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import {
  type FieldView,
  type FullNameValue,
  isMemberSet,
  type MoneyValue,
  type ObjectView,
  type PresentedRecord,
  primaryCopyValue,
} from '@retainer/shared';
import { moneyText } from '../../fields/common.js';
import { memberText } from '../../fields/member/member.js';
import { formatFor } from '../../locales/format.js';
import { CategoryTag } from '../../ui/index.js';
import { englishI18n } from './words.js';

function summaryValue(field: FieldView, record: PresentedRecord, i18n: I18n) {
  const value = record.fields[field.name];
  if (value == null) return;
  switch (field.type) {
    case 'relation':
      return record.relationReferences?.[String(value)]?.label;
    case 'member':
      // Several people are too many for one line of a summary.
      return isMemberSet(field) || !record.members?.[String(value)]
        ? undefined
        : memberText(record.members[String(value)], i18n);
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
      const format = formatFor(i18n);
      const dateOptions: Intl.DateTimeFormatOptions = {
        month: 'short',
        day: 'numeric',
        year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
      };
      return time
        ? format.timestamp(date, dateOptions, { hour: 'numeric', minute: '2-digit' })
        : format.date(date, dateOptions);
    }
    case 'boolean':
      return value ? translate(i18n)`Yes` : translate(i18n)`No`;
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
export function recordSummary(record: PresentedRecord, object?: ObjectView, i18n = englishI18n()) {
  return (object?.summaryFields ?? []).flatMap((name) => {
    const field = object?.fields.find((f) => f.name === name);
    if (!field || field.name === object?.labelField) return [];
    const value = summaryValue(field, record, i18n);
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
  const { t } = useLingui();
  return (
    <dl
      aria-label={t`Record summary`}
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
    >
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
