import { isStorableText } from '@retainer/shared';

/** Whether any text in `value` is something Postgres cannot store. */
export function unstorable(value: unknown): boolean {
  if (typeof value === 'string') return !isStorableText(value);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, item]) => !isStorableText(key) || unstorable(item));
}
