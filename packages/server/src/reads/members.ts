import type { MemberAssignments, MemberPage } from '@retainer/shared';
import { z } from 'zod';
import { type Caller, seesMemberEmails } from '../caller.js';
import type { Sql } from '../db/client.js';
import { listMembers, memberAssignments } from '../records/members.js';
import { requireObject, withRead } from '../records/service.js';

export const memberListInputSchema = z.strictObject({
  search: z.string().trim().min(1).max(200).optional(),
  former: z.boolean().optional(),
  object: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(20).optional(),
});

/** `list_members` and `GET /v1/members` (member-field spec §11). */
export function membersFor(
  sql: Sql,
  caller: Caller,
  { object, ...input }: z.infer<typeof memberListInputSchema>,
): Promise<MemberPage> {
  return withRead(sql, caller, (tx, schema) =>
    listMembers(
      tx,
      schema,
      { ...input, ...(object ? { object: requireObject(schema, object) } : {}) },
      { emails: seesMemberEmails(caller) },
    ),
  );
}

/** `GET /v1/members/:id/assignments`: what removing someone leaves with them (§8.4). */
export function memberAssignmentsFor(
  sql: Sql,
  caller: Caller,
  userId: string,
): Promise<MemberAssignments> {
  return withRead(sql, caller, async (tx, schema) => ({
    assignments: await memberAssignments(tx, schema, userId),
  }));
}
