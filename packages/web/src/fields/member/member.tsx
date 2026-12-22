import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type FieldView,
  isMemberSet,
  MEMBER_ME,
  type MemberReference,
  type MemberReferences,
  UNKNOWN_MEMBER,
  type WorkspaceMember,
} from '@retainer/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { useContext } from 'react';
import { api, useWorkspace, WorkspaceContext } from '../../api/client.js';
import { readErrorMessage } from '../../api/read-errors.js';
import { isolate } from '../../locales/format.js';
import {
  MemberAvatar,
  Muted,
  OptionList,
  type PickerOption,
  Row,
  SelectMenu,
  toggleValue,
} from '../../ui/index.js';
import type { DisplayProps, InputProps } from '../common.js';
import { idsIn } from '../ids.js';

/** Avatars a cell shows for a field that holds several people, before a count. */
const CELL_AVATARS = 3;
/** Pages of members read at most: far more people than one workspace has. */
const MAX_PAGES = 20;

/** The filter for records a member field assigns to one person. */
export const memberFilter = (field: FieldView, id: string) => ({
  [field.name]: isMemberSet(field) ? { containsAny: [id] } : { eq: id },
});

async function allMembers(
  params: { former?: boolean; object?: string },
  signal: AbortSignal,
): Promise<WorkspaceMember[]> {
  const members: WorkspaceMember[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const next = await api.members({ ...params, cursor, limit: 100, signal });
    members.push(...next.members);
    if (!next.nextCursor) break;
    cursor = next.nextCursor;
  }
  return members;
}

/**
 * Everyone who can use the workspace now, by name. Kept outside the
 * workspace's own keys: a record write can't change who they are, so it
 * should not read them again. Changing a membership does.
 */
export const membersKey = (workspace: string) => ['workspace-members', workspace];
export const membersQuery = (workspace: string) =>
  queryOptions({
    queryKey: membersKey(workspace),
    queryFn: ({ signal }) => allMembers({}, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
/** People who left and still hold live records, on one object or any. */
export const formerMembersQuery = (workspace: string, object?: string) =>
  queryOptions({
    queryKey: [workspace, 'members', 'former', object ?? null],
    queryFn: ({ signal }) => allMembers({ former: true, object }, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });

const isUnknown = (member: MemberReference | undefined) =>
  !member || member.name === UNKNOWN_MEMBER;

/** A member's name as plain text, saying when they can no longer be assigned. */
export function memberText(member: MemberReference | undefined, i18n: I18n): string {
  if (!member || isUnknown(member)) return translate(i18n)`Unknown member`;
  const name = isolate(member.name);
  if (member.status === 'left') return translate(i18n)`${name} (left)`;
  if (member.status === 'disabled') return translate(i18n)`${name} (no access)`;
  return name;
}

/**
 * Names for the user IDs a filter or a view holds, where no response carries
 * them. `me` reads as "Me" and needs no names. People who left are read only
 * when an ID belongs to no current member.
 */
export function useMemberNames(ids: readonly string[]): (id: string) => string {
  const { t, i18n } = useLingui();
  const wid = useWorkspace().session.workspace.id;
  const wanted = ids.filter((id) => id !== MEMBER_ME);
  const current = useQuery({ ...membersQuery(wid), enabled: wanted.length > 0 });
  const missing = !!current.data && wanted.some((id) => !current.data.some((m) => m.id === id));
  const former = useQuery({ ...formerMembersQuery(wid), enabled: missing });
  return (id) => {
    if (id === MEMBER_ME) return t`Me`;
    const member = [...(current.data ?? []), ...(former.data ?? [])].find((m) => m.id === id);
    if (!member && (current.isPending || (missing && former.isPending))) return t`Loading…`;
    return memberText(member, i18n);
  };
}

type Known = MemberReference & { image?: string | null; email?: string | null };

/** An avatar and a name; muted, with the reason, when the person can't be assigned. */
export function MemberName({ member, id }: { member: Known | undefined; id: string }) {
  const { t } = useLingui();
  const unknown = isUnknown(member);
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
      <MemberAvatar id={id} name={unknown ? '' : (member?.name ?? '')} image={member?.image} />
      <span
        className={
          member?.status === 'active'
            ? 'min-w-0 truncate'
            : 'min-w-0 truncate text-muted-foreground'
        }
      >
        <bdi>{unknown ? t`Unknown member` : member?.name}</bdi>
        {unknown || member?.status === 'active' ? null : (
          <> {member?.status === 'left' ? <Trans>(left)</Trans> : <Trans>(no access)</Trans>}</>
        )}
      </span>
    </span>
  );
}

/** The people a value holds: names from its response, pictures from the member list. */
export function MemberDisplay(props: DisplayProps) {
  const workspace = useContext(WorkspaceContext);
  if (!idsIn(props.value).length) return <Muted>—</Muted>;
  return workspace ? (
    <WithPictures {...props} workspace={workspace.session.workspace.id} />
  ) : (
    <MemberList {...props} lookup={(id) => props.members?.[id]} />
  );
}
function WithPictures({ workspace, ...props }: DisplayProps & { workspace: string }) {
  const current = useQuery(membersQuery(workspace));
  const lookup = (id: string): Known | undefined => {
    const listed = current.data?.find((m) => m.id === id);
    const named = props.members?.[id];
    return named ? { ...named, image: listed?.image } : listed;
  };
  return <MemberList {...props} lookup={lookup} />;
}
function MemberList({
  value,
  compact,
  lookup,
}: DisplayProps & { lookup: (id: string) => Known | undefined }) {
  const { i18n } = useLingui();
  const ids = idsIn(value);
  if (!compact || ids.length === 1)
    return (
      <Row>
        {ids.map((id) => (
          <MemberName key={id} id={id} member={lookup(id)} />
        ))}
      </Row>
    );
  const names = ids.map((id) => memberText(lookup(id), i18n)).join(', ');
  return (
    <span className="inline-flex items-center gap-1" title={names}>
      <span aria-hidden className="flex items-center gap-0.5">
        {ids.slice(0, CELL_AVATARS).map((id) => {
          const member = lookup(id);
          return (
            <MemberAvatar
              key={id}
              id={id}
              name={isUnknown(member) ? '' : (member?.name ?? '')}
              image={member?.image}
            />
          );
        })}
      </span>
      {ids.length > CELL_AVATARS ? (
        <span aria-hidden dir="ltr" className="text-xs text-muted-foreground">
          +{ids.length - CELL_AVATARS}
        </span>
      ) : null}
      <span className="sr-only">{names}</span>
    </span>
  );
}

/**
 * The people a member field can take, as options: "Me", then everyone else by
 * name. Two people with one name show their emails. A filter also offers
 * people who can't be assigned any more, and keeps `me` as `me`, so a shared
 * view means each reader.
 */
function useMemberOptions({
  value,
  members,
  filter = false,
  object,
}: {
  value: unknown;
  members?: MemberReferences;
  filter?: boolean;
  object?: string;
}): { me: PickerOption[]; others: PickerOption[]; status?: string } {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const wid = session.workspace.id;
  const reader = session.actor.type === 'user' ? session.actor.id : undefined;
  const current = useQuery(membersQuery(wid));
  const former = useQuery({ ...formerMembersQuery(wid, object), enabled: filter });
  const held = idsIn(value).filter((id) => id !== MEMBER_ME);
  const people: Known[] = [...(current.data ?? [])];
  const add = (person: Known) => {
    if (!people.some((m) => m.id === person.id)) people.push(person);
  };
  for (const person of former.data ?? []) add(person);
  // Someone the value already holds stays listed after leaving, so the rest
  // of a set can be edited without dropping them, and they can be taken off.
  if (!current.isPending)
    for (const id of held) add(members?.[id] ?? { id, name: UNKNOWN_MEMBER, status: 'left' });
  const repeated = (name: string) => people.filter((m) => m.name === name).length > 1;
  const self = people.find((m) => m.id === reader);
  const error = current.error ?? former.error;
  return {
    me:
      reader && (filter || self)
        ? [
            {
              value: filter ? MEMBER_ME : reader,
              label: t`Me`,
              keywords: [self?.name ?? session.actor.name, self?.email].filter(Boolean).join(' '),
              content: (
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <MemberAvatar
                    id={reader}
                    name={self?.name ?? session.actor.name ?? ''}
                    image={self?.image}
                  />
                  <Trans>Me</Trans>
                </span>
              ),
            },
          ]
        : [],
    others: people
      .filter((m) => filter || (m.id !== reader && (m.status === 'active' || held.includes(m.id))))
      .map((member) => ({
        value: member.id,
        label: memberText(member, i18n),
        keywords: member.email ?? undefined,
        content: (
          <span className="flex min-w-0 flex-col">
            <MemberName id={member.id} member={member} />
            {repeated(member.name) && member.email ? (
              // On its own line and whole: it is what tells the two apart.
              <bdi className="ps-6.5 text-xs text-muted-foreground wrap-anywhere">
                {member.email}
              </bdi>
            ) : null}
          </span>
        ),
      })),
    status: error
      ? i18n._(readErrorMessage(error))
      : current.isPending || (filter && former.isPending)
        ? t`Loading…`
        : undefined,
  };
}

/** Clears an optional field. Not a person, so searching never offers it. */
function noOne(i18n: I18n): PickerOption {
  const label = translate(i18n)`No one`;
  return { value: '', label, content: <Muted>{label}</Muted>, unsearched: true };
}

/** The open list, for an editor already in a popover or a record's row. */
export function MemberPicker({ field, value, onChange, members }: InputProps) {
  const { t, i18n } = useLingui();
  const { me, others, status } = useMemberOptions({ value, members });
  const several = isMemberSet(field);
  const ids = idsIn(value);
  return (
    <OptionList
      label={field.label}
      placeholder={t`Search by name or email…`}
      multiple={several}
      options={[...me, ...(field.isNullable ? [noOne(i18n)] : []), ...others]}
      selected={ids.length ? ids : ['']}
      status={status}
      empty={t`No members found`}
      onPick={(id) => onChange(several ? (id ? toggleValue(ids, id) : []) : id || null)}
    />
  );
}

/** The same list behind a button, for forms and filters. */
export function MemberInput({
  field,
  value,
  onChange,
  members,
  compactTrigger,
  controlState,
  object,
  filter = false,
  multiple = isMemberSet(field),
}: InputProps & { filter?: boolean; multiple?: boolean }) {
  const { t, i18n } = useLingui();
  const { me, others, status } = useMemberOptions({ value, members, filter, object });
  const ids = idsIn(value);
  const shared = {
    label: field.label,
    fill: !compactTrigger,
    ...compactTrigger,
    controlState,
    placeholder: compactTrigger ? field.label : t`Choose a member`,
    searchable: true,
    status,
  };
  if (multiple)
    return (
      <SelectMenu
        {...shared}
        multiple
        options={[...me, ...others]}
        value={ids}
        onChange={onChange}
      />
    );
  const clear = !filter && field.isNullable && ids.length > 0 ? [noOne(i18n)] : [];
  return (
    <SelectMenu
      {...shared}
      options={[...me, ...clear, ...others]}
      value={ids[0] ?? null}
      onChange={(id) => onChange(id || null)}
    />
  );
}
