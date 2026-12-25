import { Trans, useLingui } from '@lingui/react/macro';
import type { VoiceAgentDetail } from '@retainer/sdk';
import {
  MAX_LISTED_MEMBERS,
  type VoiceAgentDefinition,
  type VoiceAgentMembers,
} from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { MemberName, membersQuery, memberText } from '../../fields/member/member.js';
import { Button, Checkbox, Loading, Muted, Notice } from '../../ui/index.js';
import { Fact, Group } from '../jobs/how.js';
import { voiceAgentsKey } from './preview.js';

type Detail = Pick<VoiceAgentDetail, 'agent' | keyof VoiceAgentMembers>;
/** One member field an action fills with someone the version names. */
type Assignment = { action: number; fieldId: string; ids: string[]; listed: boolean };

function assignments(definition: VoiceAgentDefinition, data: Detail): Assignment[] {
  return definition.actions.flatMap((action, index) =>
    action.kind === 'create' || action.kind === 'update'
      ? Object.entries(action.values).flatMap(([fieldId, binding]) => {
          if (!data.memberFields[fieldId]) return [];
          const ids =
            binding.source === 'member'
              ? binding.members
              : binding.source === 'fixed'
                ? [binding.value].flat().map(String)
                : [];
          return ids.length
            ? [{ action: index, fieldId, ids, listed: binding.source === 'member' }]
            : [];
        })
      : [],
  );
}

/** The definition with another list for one field, and for any field its argument also fills. */
export function withMembers(
  definition: VoiceAgentDefinition,
  { action: at, fieldId }: Pick<Assignment, 'action' | 'fieldId'>,
  members: string[],
): VoiceAgentDefinition {
  return {
    ...definition,
    actions: definition.actions.map((action, index) => {
      if (index !== at || (action.kind !== 'create' && action.kind !== 'update')) return action;
      const edited = action.values[fieldId];
      if (edited?.source !== 'member') return action;
      return {
        ...action,
        values: Object.fromEntries(
          Object.entries(action.values).map(([id, binding]) => [
            id,
            binding.source === 'member' && binding.argument === edited.argument
              ? { ...binding, members }
              : binding,
          ]),
        ),
      };
    }),
  };
}

/** Who the agent can assign, and for a list, a way for a person to choose others. */
export function ListedMembers({
  id,
  definition,
  data,
  editable,
}: {
  id: string;
  definition: VoiceAgentDefinition;
  data: Detail;
  editable: boolean;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<string>();
  const shown = assignments(definition, data);
  if (!shown.length) return null;
  return (
    <Group title={t`Who it can assign`}>
      {shown.map((assignment) => {
        const { action, fieldId, ids, listed } = assignment;
        const key = `${action}:${fieldId}`;
        const label = data.memberFields[fieldId] ?? '';
        return (
          <Fact key={key} label={label}>
            {editing === key ? (
              <ChooseMembers
                id={id}
                label={label}
                definition={definition}
                assignment={assignment}
                data={data}
                onClose={() => setEditing(undefined)}
              />
            ) : (
              <div className="flex flex-col items-start gap-2">
                <ul className="flex flex-col gap-1">
                  {ids.map((member) => (
                    <li key={member}>
                      <MemberName id={member} member={data.members[member.toLowerCase()]} />
                    </li>
                  ))}
                </ul>
                <Muted small>
                  {listed ? (
                    <Trans>The caller chooses. The agent can’t assign anyone else.</Trans>
                  ) : (
                    <Trans>Always assigned.</Trans>
                  )}
                </Muted>
                {listed && editable ? (
                  <Button
                    touch
                    aria-label={t`Change who: ${label}`}
                    onClick={() => setEditing(key)}
                  >
                    <Trans>Change</Trans>
                  </Button>
                ) : null}
              </div>
            )}
          </Fact>
        );
      })}
    </Group>
  );
}

function ChooseMembers({
  id,
  label,
  definition,
  assignment,
  data,
  onClose,
}: {
  id: string;
  label: string;
  definition: VoiceAgentDefinition;
  assignment: Assignment;
  data: Detail;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const members = useQuery(membersQuery(session.workspace.id));
  const people = (members.data ?? []).filter(({ status }) => status === 'active');
  // Someone who can no longer be assigned drops off the list when it is edited.
  const [chosen, setChosen] = useState(() =>
    assignment.ids
      .map((member) => member.toLowerCase())
      .filter((member) => data.members[member]?.status === 'active'),
  );
  const save = useMutation({
    mutationFn: async () => {
      const draft = await api.prepareBuild({
        feature: 'voice_agent',
        definition: withMembers(definition, assignment, chosen),
        target: { id, expectedVersionId: data.agent.active_version_id },
      });
      if (!draft.ok) throw new Error(draft.problems.map(({ message }) => message).join(' '));
      return api.keepFeatureBuild(draft.draftId, 'propose');
    },
    onSuccess: async ({ revision }) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: voiceAgentsKey(session.workspace.id) }),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
      ]);
      onClose();
      await navigate({ to: '/voice-agents/$id', params: { id }, search: { proposal: revision } });
    },
  });
  const full = chosen.length >= MAX_LISTED_MEMBERS;
  return (
    <fieldset className="flex flex-col items-start gap-3" disabled={save.isPending}>
      <legend className="sr-only">{label}</legend>
      {members.isPending ? <Loading>{t`Loading…`}</Loading> : null}
      {members.error ? <Notice error>{t`Couldn’t load the members. Try again.`}</Notice> : null}
      <div className="flex flex-col gap-1">
        {people.map((person) => (
          <Checkbox
            key={person.id}
            checked={chosen.includes(person.id)}
            disabled={full && !chosen.includes(person.id)}
            onChange={({ target }) =>
              setChosen(
                target.checked
                  ? [...chosen, person.id]
                  : chosen.filter((member) => member !== person.id),
              )
            }
            label={<bdi>{person.name}</bdi>}
            description={
              person.email && people.filter(({ name }) => name === person.name).length > 1 ? (
                <bdi>{person.email}</bdi>
              ) : undefined
            }
          />
        ))}
      </div>
      <Muted small>
        <Trans>Choose up to {MAX_LISTED_MEMBERS}. The change waits for approval.</Trans>
      </Muted>
      {save.error ? (
        <Notice error>{t`Couldn’t save the change. Reload the page and try again.`}</Notice>
      ) : null}
      <div className="flex gap-2">
        <Button touch onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          touch
          variant="primary"
          disabled={!chosen.length || !people.length}
          onClick={() => save.mutate()}
        >
          <Trans>Save as a proposal</Trans>
        </Button>
      </div>
    </fieldset>
  );
}

/** Shows changes to the people the running version assigns or schedules. */
export function MemberWarnings({ data, active }: { data: Detail; active: VoiceAgentDefinition }) {
  const { t, i18n } = useLingui();
  const gone = [...new Set(assignments(active, data).flatMap(({ ids }) => ids))].filter(
    (id) => data.members[id.toLowerCase()]?.status !== 'active',
  );
  const names = gone.map((id) => memberText(data.members[id.toLowerCase()], i18n)).join(', ');
  const calendarWarnings = new Map(
    data.warnings.flatMap(({ calendar }) =>
      calendar ? [[`${calendar.member}:${calendar.reason}`, calendar] as const] : [],
    ),
  );
  return (
    <>
      {gone.length ? (
        <Notice
          warning
        >{t`This agent can no longer assign ${names}. Edit it to choose someone else.`}</Notice>
      ) : null}
      {[...calendarWarnings].map(([key, { member, reason }]) => {
        const name = memberText(data.members[member.toLowerCase()], i18n);
        return (
          <Notice warning key={key}>
            {reason === 'ignored'
              ? t`${name}: the connected calendar is not being read.`
              : reason === 'unavailable'
                ? t`${name}: the calendar connection is unavailable.`
                : t`${name}: can no longer be offered for appointments.`}
          </Notice>
        );
      })}
    </>
  );
}
