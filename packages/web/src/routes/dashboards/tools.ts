import type { I18n } from '@lingui/core';
import type { RetainerClient } from '@retainer/sdk';
import {
  dashboardAggregateData,
  dashboardAggregateSchema,
  dashboardRecordData,
  dashboardRecordsSchema,
  type SchemaDescription,
} from '@retainer/shared';
import { sourceOptions } from '../state.js';

// OpenUI exposes defaults through the same accessor as live data. Track
// successful results by identity so arbitrary defaults cannot look loaded.
const results = new WeakSet<object>();

export function isDashboardResult(data: unknown) {
  return !!data && typeof data === 'object' && results.has(data);
}

export function dashboardTools(
  client: Pick<RetainerClient, 'queryRecords' | 'aggregate'>,
  schema: SchemaDescription,
  i18n: I18n,
) {
  const definitions = new Map(
    schema.objects.map((entry) => [
      entry.nameSingular,
      new Map(entry.fields.map((field) => [field.name, field])),
    ]),
  );
  // The renderer also looks up tool names through this object. Limit it to
  // exactly these two reads, including when the program is still streaming.
  return Object.assign(
    Object.create(null) as Record<string, (args: Record<string, unknown>) => Promise<unknown>>,
    {
      async query_records(args: Record<string, unknown>) {
        const { object, fields, ...input } = dashboardRecordsSchema.parse(args);
        const page = await client.queryRecords(object, {
          ...input,
          include: ['relationReferences', 'memberReferences'],
        });
        const data = dashboardRecordData(page, object, fields, (type, name) =>
          definitions.get(type)?.get(name),
        );
        results.add(data);
        return data;
      },
      async aggregate_records(args: Record<string, unknown>) {
        const { object, ...input } = dashboardAggregateSchema.parse(args);
        const result = await client.aggregate(object, input);
        const data = dashboardAggregateData(result);
        // Only events have a source; a record can have its own field of that name.
        const ofRecords = schema.objects.some(
          (o) => o.class !== 'event' && [o.nameSingular, o.namePlural].includes(object),
        );
        if (input.groupBy === 'channel' && !ofRecords) {
          const names = new Map(
            sourceOptions(result.groups ?? [], i18n).map(({ value, label }) => [value, label]),
          );
          for (const group of data.groups)
            group.label = names.get(group.value ?? '') ?? group.label;
        }
        results.add(data);
        return data;
      },
    },
  );
}
