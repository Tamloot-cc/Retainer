import {
  type CustomerBinding,
  customerPhone,
  isMemberSet,
  memberHandle,
  memberHandleIndex,
  primaryCopyValue,
} from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { memberIdsIn, memberReferences } from '../records/members.js';
import type { FieldState } from '../schema/types.js';

/**
 * What an action's bindings become, for live conversations and assignments
 * alike. Jobs load this file, so it must not import the conversation engine.
 */

/** A refusal whose message tells the agent what to fix or ask for. */
export class RefusedInput extends AppError {}

export function callerValue(
  binding: Extract<CustomerBinding, { source: 'caller' }>,
  value: unknown,
) {
  switch (binding.type) {
    case 'string':
    case 'full_name': // The record value validator splits the name into first and last.
      return z.string().trim().min(1).max(1500).parse(value);
    case 'number':
      return z.number().parse(value);
    case 'integer':
      return z.number().int().parse(value);
    case 'boolean':
      return z.boolean().parse(value);
    case 'datetime':
      if (!z.iso.datetime({ offset: true }).safeParse(value).success)
        throw new RefusedInput(
          422,
          'invalid_date',
          'Give the date and time in ISO 8601 with Z or a UTC offset, such as 2026-12-13T09:30:00+02:00',
        );
      return value;
    case 'date':
      if (!z.iso.date().safeParse(value).success)
        throw new RefusedInput(422, 'invalid_date', 'Give a real date as YYYY-MM-DD');
      return value;
    case 'phone': {
      const phone = typeof value === 'string' ? value.trim() : '';
      if (!customerPhone.test(phone))
        throw new RefusedInput(
          422,
          'invalid_phone',
          'Give the phone number with + and the country code',
        );
      return phone;
    }
  }
}

/** A tool takes one address or number as text, so it gets the record's primary one. */
export function toolValue(field: FieldState, value: unknown) {
  if (field.type !== 'emails' && field.type !== 'phones') return value;
  const primary = primaryCopyValue(field.type, value);
  if (!primary)
    throw new RefusedInput(
      422,
      'no_address',
      field.type === 'emails'
        ? 'No email address is on file for this record. Ask for one or offer to take a message'
        : 'No phone number is on file for this record. Ask for one or offer to take a message',
    );
  return primary;
}

/** A bound value in the shape its field holds. */
export function storedValue(
  field: FieldState,
  binding: CustomerBinding | undefined,
  value: unknown,
) {
  if (binding?.source === 'caller' && binding.type === 'phone' && field.type === 'phones')
    return { primary: { number: value }, additional: [] };
  if (field.type === 'relation' && field.settings.relationCardinality === 'many_to_many')
    return [value];
  // A record's one member, or none, for a field that holds several.
  return isMemberSet(field) && !Array.isArray(value) ? memberIdsIn(value) : value;
}

/**
 * The listed members a customer chose, by handle. Only the version's own list
 * is accepted. One who has left since is refused by name, with who is left.
 */
export async function chosenMembers(
  tx: Tx,
  binding: Extract<CustomerBinding, { source: 'member' }>,
  value: unknown,
  several: boolean,
) {
  const handles = several && Array.isArray(value) ? value : [value];
  const chosen = handles.map((handle) => memberHandleIndex(binding.members, handle));
  const ids = binding.members.map((id) => id.toLowerCase());
  const names = await memberReferences(tx, ids);
  const offer = () => {
    const left = ids.flatMap((id, index) =>
      names[id]?.status === 'active' ? [`${memberHandle(index)} (${names[id].name})`] : [],
    );
    return left.length
      ? `Offer ${left.join(' or ')}, or take a message`
      : 'Offer to take a message';
  };
  if (!handles.length || chosen.includes(-1))
    throw new RefusedInput(422, 'unknown_member', `Choose from the listed people only. ${offer()}`);
  for (const index of chosen) {
    const member = names[ids[index] ?? ''];
    if (member?.status !== 'active')
      throw new RefusedInput(
        422,
        'member_unavailable',
        `${member?.name ?? 'That person'} is no longer available. ${offer()}`,
      );
  }
  const members = [...new Set(chosen.map((index) => ids[index] as string))].sort();
  return several ? members : members[0];
}

/**
 * A fixed member, or the one a record holds, who can no longer be assigned.
 * `held` is what the updated record has now, which it may keep.
 */
export async function requireAssignable(tx: Tx, label: string, value: unknown, held: unknown) {
  const kept = memberIdsIn(held);
  const members = await memberReferences(
    tx,
    memberIdsIn(value)
      .map((id) => id.toLowerCase())
      .filter((id) => !kept.includes(id)),
  );
  for (const { name, status } of Object.values(members))
    if (status !== 'active')
      throw new RefusedInput(
        422,
        'member_unavailable',
        `${label}: ${name} is no longer available. Offer to take a message`,
      );
}
