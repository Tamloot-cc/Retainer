import { useLingui } from '@lingui/react/macro';
import type { AssignmentSummary } from '@retainer/shared';
import { api, useWorkspace } from '../../api/client.js';
import { useTimeZone } from '../../api/time-zone.js';
import { Section } from '../../ui/index.js';
import { QueryError, ReadMore } from '../state.js';
import { AssignmentRow } from './assignments.js';
import { useAgentPages } from './state.js';

/** The agents' work about a record, live first. Nothing when there is none. */
export function RecordAgents({ recordId }: { recordId: string }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const enabled = session.agentsAvailable === true;
  const part = (state: 'live' | 'ended') => ({
    key: ['record', recordId, state],
    read: (page: { cursor?: string; signal: AbortSignal }) =>
      api.assignments({ about: recordId, state, limit: 10, ...page }),
    enabled,
  });
  const live = useAgentPages<AssignmentSummary>(part('live'));
  const ended = useAgentPages<AssignmentSummary>(part('ended'));
  // The ended ones follow once every live one is listed.
  const allLive = live.loaded && !live.query.hasNextPage;
  const withEnded = allLive || (!live.loaded && !!live.query.error);
  const rows = withEnded ? [...live.items, ...ended.items] : live.items;
  // A first page that failed is said, or its work would look like none.
  const failed = [live, ended].filter(({ loaded, query }) => !loaded && query.error);
  if (!rows.length && !failed.length) return null;
  return (
    <Section
      title={t`Agents`}
      hint={t`What agents do about this record. Open one to see what happened.`}
    >
      {failed[0]?.query.error ? (
        <QueryError
          error={failed[0].query.error}
          title={t`Couldn’t load everything agents did here`}
          retry={() => {
            for (const { query } of failed) void query.refetch();
          }}
          retrying={failed.some(({ query }) => query.isFetching)}
        />
      ) : null}
      {rows.length ? (
        <RecordAgentsList rows={rows} query={withEnded ? ended.query : live.query} />
      ) : null}
    </Section>
  );
}

function RecordAgentsList({
  rows,
  query,
}: {
  rows: AssignmentSummary[];
  query: Parameters<typeof ReadMore>[0]['query'];
}) {
  const { t } = useLingui();
  const { data: timeZone } = useTimeZone();
  const now = new Date();
  return (
    <>
      <ul
        aria-label={t`Agents`}
        className="divide-y divide-border rounded-lg border border-border text-sm"
      >
        {rows.map((row) => (
          <AssignmentRow key={row.id} assignment={row} now={now} timeZone={timeZone} withAgent />
        ))}
      </ul>
      <ReadMore compact query={query} label={t`Show more`} failure={t`Couldn’t load more`} />
    </>
  );
}
