import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { api, useWorkspace } from '../api/client.js';
import { memberFilter } from '../fields/member/member.js';
import { useUiFormat } from '../locales/format.js';
import { objectByName } from '../routes/state.js';
import { Loading, ObjectLink } from '../ui/index.js';

/**
 * What someone still holds in the open workspace, in the dialog that removes
 * them. It informs and never blocks: a former member still works in a filter,
 * so the records can be reassigned before or after.
 */
export function MemberAssignmentsNotice({ userId }: { userId: string }) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { session, schema } = useWorkspace();
  const held = useQuery({
    queryKey: [session.workspace.id, 'members', 'assignments', userId],
    queryFn: ({ signal }) => api.memberAssignments(userId, signal),
    // The count is for the decision being made now.
    staleTime: 0,
  });
  if (held.isPending)
    return (
      <Loading>
        <Trans>Checking the records assigned to them…</Trans>
      </Loading>
    );
  if (held.error)
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>Couldn’t check the records assigned to them. You can still remove them.</Trans>
      </p>
    );
  const rows = held.data.assignments.flatMap(({ object: name, field: fieldName, count }) => {
    const object = objectByName(schema, name);
    const field = object?.fields.find((f) => f.name === fieldName);
    return object && field && count > 0 ? [{ object, field, count }] : [];
  });
  if (!rows.length)
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>No records in this workspace are assigned to them.</Trans>
      </p>
    );
  return (
    <div className="space-y-2 text-sm">
      <p>
        <Trans>
          These records in this workspace stay assigned to them until someone reassigns them:
        </Trans>
      </p>
      <ul className="space-y-1" aria-label={t`Records assigned to them`}>
        {rows.map(({ object, field, count }) => (
          <li key={`${object.nameSingular}:${field.name}`}>
            <ObjectLink
              object={object.nameSingular}
              filter={JSON.stringify(memberFilter(field, userId))}
            >
              <bdi>{object.labelPlural}</bdi> · <bdi>{field.label}</bdi>: {format.number(count)}
            </ObjectLink>
          </li>
        ))}
      </ul>
    </div>
  );
}
