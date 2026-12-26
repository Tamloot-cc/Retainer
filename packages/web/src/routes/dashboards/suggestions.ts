import type { I18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import type { SchemaDescription } from '@retainer/shared';

const LIMIT = 4;

/**
 * First dashboards to offer in a workspace that has none, from its own
 * objects: records by a select field, events by month, then new records by month.
 */
export function dashboardSuggestions(
  schema: Pick<SchemaDescription, 'objects'>,
  i18n: I18n,
): string[] {
  const records = schema.objects.filter((object) => object.class === 'entity');
  const events = schema.objects.filter((object) => object.class === 'event');
  const grouped = records.flatMap(({ labelPlural, fields }) => {
    const field = fields.find(({ type, isFilterable }) => type === 'select' && isFilterable);
    if (!field) return [];
    const fieldLabel = field.label;
    return [t(i18n)`${labelPlural} by ${fieldLabel}`];
  });
  return [
    ...grouped.slice(0, 2),
    ...events.slice(0, 1).map(({ labelPlural }) => t(i18n)`${labelPlural} by month`),
    ...records.map(({ labelPlural }) => t(i18n)`New ${labelPlural} by month`),
    ...grouped.slice(2),
  ].slice(0, LIMIT);
}
