import {
  isMemberSet,
  isRecordId,
  MEMBER_ME,
  type MemberPage,
  type MemberReferences,
  type PresentedRecord,
  UNKNOWN_MEMBER,
  type ValueError,
  type WorkspaceMember,
  type WorkspaceRole,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';

/**
 * Member fields (docs/specs/member-field.md): who can be assigned, the names
 * beside the IDs records hold, and what `me` and emails stand for.
 */

type MemberRow = {
  user_id: string;
  name: string;
  email: string;
  image: string | null;
  role: WorkspaceRole;
  disabled: boolean;
};

/** How many members an error lists before it says to search instead (§5.2). */
const ALLOWED_MEMBERS = 20;

/** Everyone with access to the transaction's workspace, by name; disabled people included. */
export function currentMembers(tx: Tx): Promise<MemberRow[]> {
  return tx<MemberRow[]>`
    select user_id, name, email, image, role, disabled from retainer_workspace_members()
    order by lower(name), user_id`;
}

/** Whether anybody can sign in here: an install without accounts has no members (§10). */
export async function hasMembers(tx: Tx): Promise<boolean> {
  const [row] = await tx`select 1 from retainer_workspace_members() limit 1`;
  return !!row;
}

/** The member IDs one field's value holds. */
export const memberIdsIn = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.filter((id): id is string => typeof id === 'string')
      : [];

/**
 * Names of the members a response mentions (§4.3). Every such name goes
 * through here, as record labels go through `references()`. A current member
 * comes before their row as a former one; an ID with no name left is shown as
 * an unknown member who left.
 */
export async function memberReferences(tx: Tx, ids: readonly string[]): Promise<MemberReferences> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return {};
  const rows = await tx<{ id: string; name: string; status: 'active' | 'disabled' | 'left' }[]>`
    select user_id::text as id, name, case when disabled then 'disabled' else 'active' end as status
      from retainer_workspace_members() where user_id::text = any(${wanted}::text[])
    union all
    select f.user_id::text, f.name, 'left' from workspace_former_members f
      where f.user_id::text = any(${wanted}::text[])
        and not exists (select 1 from retainer_workspace_members() m where m.user_id = f.user_id)`;
  const found = new Map(rows.map((row) => [row.id, row]));
  return Object.fromEntries(
    wanted.map((id) => [id, found.get(id) ?? { id, name: UNKNOWN_MEMBER, status: 'left' }]),
  );
}

/** The entries of a page's names that one of its items mentions. */
export const pickMembers = (members: MemberReferences, ids: readonly string[]): MemberReferences =>
  Object.fromEntries(ids.flatMap((id) => (members[id] ? [[id, members[id]]] : [])));

/** The member IDs these records' fields hold. */
export const recordMemberIds = (
  schema: CompiledSchema,
  records: readonly Pick<PresentedRecord, 'object' | 'fields'>[],
): string[] =>
  records.flatMap((record) =>
    (schema.objectsByName.get(record.object)?.activeFields ?? [])
      .filter((field) => field.type === 'member')
      .flatMap((field) => memberIdsIn(record.fields[field.name])),
  );

/** The members a page of records names, for `include: ["memberReferences"]`. */
export function recordMembers(
  tx: Tx,
  schema: CompiledSchema,
  records: readonly Pick<PresentedRecord, 'object' | 'fields'>[],
): Promise<MemberReferences> {
  return memberReferences(tx, recordMemberIds(schema, records));
}

/** A record with the names of the members it holds, when it holds any. */
export async function withMembers<T extends PresentedRecord>(
  tx: Tx,
  schema: CompiledSchema,
  record: T,
): Promise<T> {
  const members = await recordMembers(tx, schema, [record]);
  return Object.keys(members).length > 0 ? { ...record, members } : record;
}

/** The names of the member IDs in a set of rows with a text `value`, as one searchable text. */
export const memberNames = (tx: Tx, values: Fragment): Fragment => tx`(
  select string_agg(coalesce(m.name, f.name), ' ') from ${values} v
  left join retainer_workspace_members() m on m.user_id::text = v.value
  left join workspace_former_members f on f.user_id::text = v.value)`;

/** The person this transaction's credential works for; none for jobs, extensions, voice agents and staff. */
async function currentPerson(tx: Tx): Promise<string | undefined> {
  const [row] = await tx<{ id: string | null }[]>`
    select nullif(current_setting('app.user_id', true), '') as id`;
  return row?.id ?? undefined;
}

const NO_PERSON = "this credential does not work for a person; give a member's ID or email";

/** The members to choose from, for an error, or how to find one when there are many. */
function choices(members: readonly MemberRow[], emails: boolean) {
  const active = members.filter((member) => !member.disabled);
  return active.length > ALLOWED_MEMBERS
    ? { hint: '; search for one with list_members (GET /v1/members)' }
    : {
        hint: '',
        allowed: active.map(({ user_id, name, email }) => ({
          id: user_id,
          name,
          ...(emails ? { email } : {}),
        })),
      };
}

/**
 * Turns the members a write names into user IDs and refuses anyone who
 * cannot be assigned (§5). A member the record already holds is kept even if
 * they left, so saving a record back unchanged works. Takes no membership
 * lock: someone who leaves before the commit is a normal state (§5.3).
 */
export async function resolveMemberValues(
  tx: Tx,
  object: CompiledObject,
  data: Record<string, unknown>,
  writes: Map<FieldState, unknown>,
  {
    alsoHeld = [],
    emails = true,
  }: { alsoHeld?: readonly Record<string, unknown>[]; emails?: boolean } = {},
): Promise<void> {
  const fields = [...writes].filter(
    ([field, value]) => field.type === 'member' && memberIdsIn(value).length > 0,
  );
  if (fields.length === 0) return;
  const members = await currentMembers(tx);
  const byId = new Map(members.map((member) => [member.user_id, member]));
  const byEmail = new Map(members.map((member) => [member.email.toLowerCase(), member]));
  const person = fields.some(([, value]) => memberIdsIn(value).includes(MEMBER_ME))
    ? await currentPerson(tx)
    : undefined;
  const errors: ValueError[] = [];
  for (const [field, value] of fields) {
    const held = new Set([data, ...alsoHeld].flatMap((values) => memberIdsIn(values[field.key])));
    const resolved: string[] = [];
    for (const ref of memberIdsIn(value)) {
      if (held.has(ref)) {
        resolved.push(ref);
        continue;
      }
      if (ref === MEMBER_ME && !person) {
        errors.push({ field: field.name, message: NO_PERSON });
        continue;
      }
      const member = byId.get(ref === MEMBER_ME ? (person as string) : ref) ?? byEmail.get(ref);
      if (member && (!member.disabled || held.has(member.user_id))) {
        resolved.push(member.user_id);
        continue;
      }
      const former = member ?? (isRecordId(ref) ? await formerMember(tx, ref) : undefined);
      if (former) {
        errors.push({
          field: field.name,
          message: `${former.name} no longer has access to this workspace`,
        });
        continue;
      }
      const { hint, ...rest } = choices(members, emails);
      errors.push({
        field: field.name,
        message: `"${ref}" is not a member of this workspace${hint}`,
        ...rest,
      });
    }
    // An ID, an email and `me` can name one person, so a set is normalized again.
    writes.set(field, isMemberSet(field) ? [...new Set(resolved)].sort() : (resolved[0] ?? value));
  }
  if (errors.length > 0)
    throw new AppError(422, 'invalid_values', `invalid values for ${object.name}`, { errors });
}

async function formerMember(tx: Tx, id: string): Promise<{ name: string } | undefined> {
  const [row] = await tx<{ name: string }[]>`
    select name from workspace_former_members where user_id = ${id}`;
  return row;
}

/**
 * What `me` becomes in a filter: the caller's ID to run it, `keep` to save
 * it as the word, and `refuse` where no person will be asking, such as a Job
 * plan, whoever is checking it.
 */
export type MeInFilter = 'resolve' | 'keep' | 'refuse';

/**
 * A filter with its member emails, and `me`, turned into user IDs (§6).
 * Call it before `compileFilter` on every path that runs or saves a filter;
 * former members stay usable by ID. Malformed parts are left for
 * `compileFilter` to refuse.
 */
export async function resolveMemberFilter<T extends Record<string, unknown> | undefined>(
  tx: Tx,
  object: CompiledObject,
  filter: T,
  me: MeInFilter = 'resolve',
): Promise<T> {
  if (!filter || !object.activeFields.some((field) => field.type === 'member')) return filter;
  let members: MemberRow[] | undefined;
  let person: string | undefined;

  const refOf = async (field: FieldState, raw: unknown): Promise<unknown> => {
    if (typeof raw !== 'string') return raw;
    const ref = raw.trim().toLowerCase();
    if (isRecordId(ref)) return ref;
    if (ref === MEMBER_ME) {
      if (me === 'keep') return MEMBER_ME;
      if (me === 'resolve') person ??= await currentPerson(tx);
      if (!person)
        throw new AppError(422, 'no_person', `${field.name}: ${NO_PERSON}`, { field: field.name });
      return person;
    }
    members ??= await currentMembers(tx);
    const member = members.find((entry) => entry.email.toLowerCase() === ref);
    if (member) return member.user_id;
    // Anyone may ask, extensions included, so the choices leave emails out (§11).
    const { hint, ...rest } = choices(members, false);
    throw new AppError(
      422,
      'invalid_filter',
      `${field.name}: "${raw}" is not a member of this workspace${hint}`,
      { field: field.name, ...rest },
    );
  };
  const idsOf = async (field: FieldState, raw: unknown): Promise<unknown> => {
    if (!Array.isArray(raw)) return refOf(field, raw);
    const out: unknown[] = [];
    for (const item of raw) out.push(await refOf(field, item));
    return out;
  };
  const walk = async (node: unknown, depth: number): Promise<unknown> => {
    if (depth > 8 || node === null || typeof node !== 'object' || Array.isArray(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [name, condition] of Object.entries(node)) {
      if ((name === 'and' || name === 'or') && Array.isArray(condition)) {
        const parts: unknown[] = [];
        for (const part of condition) parts.push(await walk(part, depth + 1));
        out[name] = parts;
      } else if (name === 'not') out[name] = await walk(condition, depth + 1);
      else {
        const field = object.fieldsByName.get(name);
        if (field?.type !== 'member') out[name] = condition;
        else if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)) {
          const operators: Record<string, unknown> = {};
          for (const [op, raw] of Object.entries(condition))
            operators[op] = await idsOf(field, raw);
          out[name] = operators;
        } else out[name] = await idsOf(field, condition);
      }
    }
    return out;
  };
  return (await walk(filter, 0)) as T;
}

const LIST_LIMIT = 100;

export type MemberListInput = {
  /** Part of a name or email. */
  search?: string | undefined;
  /** People who left and still hold live records, instead of current members. */
  former?: boolean | undefined;
  /** With `former`: only those who hold records of this object. */
  object?: CompiledObject | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
};

/**
 * `list_members` and `GET /v1/members` (§11): current members by name, or
 * the people who left and still hold records. `emails` is false for an
 * extension credential, which gets IDs and names only.
 */
export async function listMembers(
  tx: Tx,
  schema: CompiledSchema,
  input: MemberListInput = {},
  { emails = true, person }: { emails?: boolean; person?: string | undefined } = {},
): Promise<MemberPage> {
  const offset = input.cursor ? Number(input.cursor) : 0;
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new AppError(422, 'invalid_cursor', 'invalid cursor; pass nextCursor from the last page');
  const limit = Math.min(input.limit ?? LIST_LIMIT, LIST_LIMIT);
  const search = input.search?.trim().toLowerCase();
  const reader = person ?? (await currentPerson(tx));
  const all: WorkspaceMember[] = input.former
    ? (await formerHolders(tx, schema, input.object)).map((row) => ({ ...row, status: 'left' }))
    : (await currentMembers(tx)).map((member) => ({
        id: member.user_id,
        name: member.name,
        status: member.disabled ? ('disabled' as const) : ('active' as const),
        ...(emails ? { email: member.email, image: member.image, role: member.role } : {}),
        ...(member.user_id === reader ? { you: true as const } : {}),
      }));
  const matching = search
    ? all.filter(
        (member) =>
          member.name.toLowerCase().includes(search) ||
          member.email?.toLowerCase().includes(search),
      )
    : all;
  return {
    members: matching.slice(offset, offset + limit),
    nextCursor: matching.length > offset + limit ? String(offset + limit) : null,
  };
}

/** The visible objects' member fields. */
export const memberFields = (schema: CompiledSchema, only?: CompiledObject) =>
  (only ? [only] : [...schema.objectsByName.values()]).flatMap((object) =>
    object.activeFields
      .filter((field) => field.type === 'member')
      .map((field) => ({ object, field })),
  );

/** Records `r` whose member field holds the ID `userId` names, as a SQL condition. */
export function holdsMember(tx: Tx, field: FieldState, userId: ReturnType<Tx>) {
  return isMemberSet(field)
    ? tx`coalesce((r.data -> ${field.key}) ? ${userId}, false)`
    : tx`r.data ->> ${field.key} = ${userId}`;
}

async function formerHolders(tx: Tx, schema: CompiledSchema, object?: CompiledObject) {
  const holding = memberFields(schema, object).map(
    (entry) => tx`(r.object_type_id = ${entry.object.id}
      and ${holdsMember(tx, entry.field, tx`f.user_id::text`)})`,
  );
  if (holding.length === 0) return [];
  return tx<{ id: string; name: string }[]>`
    select f.user_id as id, f.name from workspace_former_members f
    where not exists (select 1 from retainer_workspace_members() m where m.user_id = f.user_id)
      and exists (select 1 from records r where r.deleted_at is null
        and (${holding.reduce((a, b) => tx`${a} or ${b}`)}))
    order by lower(f.name), f.user_id`;
}

/**
 * `members` in `describe_schema` (§11): who a member field can hold, when a
 * visible object has one. Cut at a page; `list_members` finds the others.
 * `person` marks the reader, as this read's transaction isn't theirs. With
 * `objects`, only those count.
 */
export async function describeMembers(
  tx: Tx,
  schema: CompiledSchema,
  options: { emails: boolean; person: string | undefined },
  objects?: ReadonlySet<string | undefined>,
): Promise<{ members?: WorkspaceMember[]; membersTruncated?: true }> {
  const shown = (object: CompiledObject) => !objects || objects.has(object.name);
  const fixed = [...schema.objectsByName.values()]
    .filter(shown)
    .flatMap(({ state }) =>
      state.calendar?.blocks && 'member' in state.calendar.blocks
        ? [state.calendar.blocks.member]
        : [],
    );
  if (!memberFields(schema).some(({ object }) => shown(object)) && !fixed.length) return {};
  const { members, nextCursor } = await listMembers(tx, schema, {}, options);
  const extra = await memberReferences(
    tx,
    fixed.filter((id) => !members.some((m) => m.id === id)),
  );
  members.push(...Object.values(extra));
  return { members, ...(nextCursor ? { membersTruncated: true } : {}) };
}

/** How many live records each object's member field assigns to one person (§8.4). */
export async function memberAssignments(
  tx: Tx,
  schema: CompiledSchema,
  userId: string,
): Promise<{ object: string; field: string; count: number }[]> {
  const counts = [];
  for (const { object, field } of memberFields(schema)) {
    const [row] = await tx<{ count: number }[]>`
      select count(*)::int as count from records r
      where r.object_type_id = ${object.id} and r.deleted_at is null
        and ${holdsMember(tx, field, tx`${userId}::text`)}`;
    if (row?.count) counts.push({ object: object.name, field: field.name, count: row.count });
  }
  return counts;
}

/**
 * How member fields read to a customer: names only, never an ID or an email
 * (member-field spec §11.1). Several are listed, and nobody reads as null.
 */
export async function memberNamesForCustomers(
  tx: Tx,
  fields: readonly FieldState[],
  rows: readonly Record<string, unknown>[],
) {
  const keys = fields.filter(({ type }) => type === 'member').map(({ key }) => key);
  const names = await memberReferences(
    tx,
    rows.flatMap((data) => keys.flatMap((key) => memberIdsIn(data[key]))),
  );
  return (field: FieldState, value: unknown) => {
    const held = memberIdsIn(value).flatMap((id) => names[id]?.name ?? []);
    return isMemberSet(field) ? held : (held[0] ?? null);
  };
}
