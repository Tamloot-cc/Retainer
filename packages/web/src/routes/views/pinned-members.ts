import { isMemberSet, MEMBER_ME, type ObjectView, type WorkspaceMember } from '@retainer/shared';
import { isWritable } from '../records/write-model.js';
import { isPlainObject } from './list-state.js';

/** The one member a condition allows, if it allows exactly one. */
function pinned(condition: unknown): string | undefined {
  if (typeof condition === 'string') return condition;
  if (!isPlainObject(condition)) return;
  if (typeof condition.eq === 'string') return condition.eq;
  for (const op of ['in', 'containsAny', 'containsAll']) {
    const ids = condition[op];
    if (Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string') return ids[0];
  }
}

/**
 * Values a record created from a filtered list starts with, so that it stays
 * in the list: each member field the filter pins to exactly one person. Only
 * conditions every record must meet count, not those inside `or` and `not`.
 * Someone missing from `current` can't be assigned, so they are left out; the
 * server still decides when the list hasn't loaded.
 */
export function pinnedMembers(
  filter: Record<string, unknown> | undefined,
  object: ObjectView,
  reader: string | undefined,
  current?: readonly WorkspaceMember[],
): Record<string, string | string[]> {
  const found = new Map<string, Set<string>>();
  (function visit(part: Record<string, unknown>) {
    for (const [name, condition] of Object.entries(part)) {
      if (name === 'and' && Array.isArray(condition))
        condition.filter(isPlainObject).forEach(visit);
      const field = object.fields.find((f) => f.name === name);
      if (field?.type !== 'member' || !isWritable(field)) continue;
      const id = pinned(condition);
      const user = id === MEMBER_ME ? reader : id;
      if (user) found.set(name, (found.get(name) ?? new Set()).add(user));
    }
  })(filter ?? {});
  const values: Record<string, string | string[]> = {};
  for (const [name, users] of found) {
    const field = object.fields.find((f) => f.name === name);
    const [user] = users;
    // Two different people in two conditions is not one person.
    if (!field || !user || users.size !== 1) continue;
    if (current && !current.some(({ id }) => id === user)) continue;
    values[name] = isMemberSet(field) ? [user] : user;
  }
  return values;
}
