import type { ObjectCalendar } from '@retainer/shared';
import type { CompiledSchema } from './compiled.js';

/** Whether any object's records can make a member busy. */
export const hasBlockingObjects = (schema: CompiledSchema) =>
  [...schema.objectsByName.values()].some((object) => object.state.calendar?.blocks);

/** Resolve each field reference without changing the rest of the mapping. */
export function mapCalendarFields(
  calendar: ObjectCalendar,
  resolve: (ref: string) => string,
): ObjectCalendar {
  return {
    start: resolve(calendar.start),
    ...(calendar.end && { end: resolve(calendar.end) }),
    ...(calendar.duration && {
      duration: { ...calendar.duration, field: resolve(calendar.duration.field) },
    }),
    ...(calendar.blocks && {
      blocks:
        'field' in calendar.blocks ? { field: resolve(calendar.blocks.field) } : calendar.blocks,
    }),
    ...(calendar.entry && { entry: resolve(calendar.entry) }),
    ...(calendar.hide && { hide: { ...calendar.hide, field: resolve(calendar.hide.field) } }),
  };
}
