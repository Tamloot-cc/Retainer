import type { Actor } from '@retainer/shared';

/** Who the operator CLI's writes are attributed to. */
export const OPERATOR: Actor = { type: 'system', id: 'operator', name: 'Retainer operator' };
