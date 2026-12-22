import type { JobMember } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { currentMembers, memberReferences } from '../records/members.js';
import type { CompiledSchema } from '../schema/compiled.js';

/**
 * Whether a job may ask who members are: when it is approved for an object
 * with a member field, whose IDs it reads or writes (member-field spec §11).
 */
export const readsMembers = (
  schema: CompiledSchema,
  records: readonly { objectTypeId: string }[],
): boolean =>
  records.some(({ objectTypeId }) =>
    schema.objectsById.get(objectTypeId)?.activeFields.some((field) => field.type === 'member'),
  );

/**
 * `retainer.members`: names, emails and status for these IDs, in their order,
 * or for everyone with access. Someone who left keeps a name and no email.
 */
export async function jobMembers(tx: Tx, ids?: readonly string[]): Promise<JobMember[]> {
  const current = new Map(
    (await currentMembers(tx)).map((member) => [
      member.user_id,
      {
        id: member.user_id,
        name: member.name,
        email: member.email,
        status: member.disabled ? ('disabled' as const) : ('active' as const),
      },
    ]),
  );
  if (!ids) return [...current.values()];
  const wanted = ids.map((id) => id.toLowerCase());
  const others = await memberReferences(
    tx,
    wanted.filter((id) => !current.has(id)),
  );
  return wanted.flatMap((id) => {
    const reference = others[id];
    return current.get(id) ?? (reference ? { ...reference, email: null } : []);
  });
}
