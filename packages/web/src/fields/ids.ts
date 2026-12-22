/** The IDs a relation or member value holds: one, a set, or none. */
export const idsIn = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter(
    (id): id is string => typeof id === 'string' && !!id,
  );
