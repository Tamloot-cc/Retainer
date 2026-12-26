import { Trans, useLingui } from '@lingui/react/macro';
import { MEMBER_ME } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import { memberFilter } from '../../fields/member/member.js';
import { isolate } from '../../locales/format.js';
import { actorName } from '../../provenance/actor.js';
import {
  Loading,
  Muted,
  ObjectLink,
  RecordAvatar,
  RecordLink,
  RelativeTime,
} from '../../ui/index.js';
import { objectByName, QueryError, recordTitle, sortObjects } from '../state.js';

/**
 * Records others assigned to the reader lately (member-field spec §8.5): news
 * for one person, so it is not in Home's badge. The links in its header open
 * everything assigned to them.
 */
export function AssignedToYou() {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  const lists = sortObjects(schema.objects).flatMap((object) => {
    const fields = object.fields.filter((f) => f.type === 'member' && f.isFilterable);
    const [first, ...rest] = fields.map((field) => memberFilter(field, MEMBER_ME));
    return first ? [{ object, filter: rest.length ? { or: [first, ...rest] } : first }] : [];
  });
  // A field nobody can filter by has no list to open, but is still news.
  const shown =
    session.actor.type === 'user' &&
    schema.objects.some((object) => object.fields.some((f) => f.type === 'member'));
  const assigned = useQuery({
    queryKey: [session.workspace.id, 'assigned'],
    queryFn: ({ signal }) => api.assigned(signal),
    enabled: shown,
  });
  if (!shown) return null;
  const items = assigned.data?.items ?? [];
  return (
    <section aria-labelledby="assigned-to-you" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="assigned-to-you" className="text-lg font-semibold">
          <Trans>Assigned to you</Trans>
        </h2>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {lists.map(({ object, filter }) => (
            <ObjectLink
              key={object.nameSingular}
              object={object.nameSingular}
              filter={JSON.stringify(filter)}
            >
              {t`All your ${isolate(object.labelPlural)}`}
            </ObjectLink>
          ))}
        </div>
      </div>
      {assigned.error ? (
        <QueryError
          error={assigned.error}
          title={t`Couldn’t load what was assigned to you`}
          stale={assigned.data ? t`Showing the last loaded items.` : undefined}
          retry={() => void assigned.refetch()}
          retrying={assigned.isFetching}
        />
      ) : null}
      {assigned.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : items.length ? (
        <ul className="divide-y divide-border" aria-labelledby="assigned-to-you">
          {items.map(({ record, field, assignedBy, assignedAt }) => {
            const title = recordTitle(record);
            const object = objectByName(schema, record.object);
            return (
              <li
                key={`${record.id}:${field.name}`}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5 text-sm"
              >
                <RecordLink
                  id={record.id}
                  wrap
                  avatar={
                    <RecordAvatar
                      id={record.id}
                      name={title}
                      object={record.object}
                      objectClass={object?.class}
                    />
                  }
                >
                  <bdi>{title}</bdi>
                </RecordLink>
                <Muted small>
                  <Trans>
                    {isolate(field.label)}, set by {isolate(actorName(assignedBy, i18n))}
                  </Trans>
                  {' · '}
                  <RelativeTime at={assignedAt} />
                </Muted>
              </li>
            );
          })}
        </ul>
      ) : assigned.isSuccess ? (
        <Muted>
          <Trans>Nothing new was assigned to you in the last 14 days.</Trans>
        </Muted>
      ) : null}
      {assigned.data?.truncated ? (
        <Muted small>
          <Trans>Showing the newest. Open a list above to see all of them.</Trans>
        </Muted>
      ) : null}
    </section>
  );
}
