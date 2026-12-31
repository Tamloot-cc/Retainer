import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentDetail, AssignmentSummary } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { api } from '../../api/client.js';
import { useTimeZone } from '../../api/time-zone.js';
import { Badge, Empty, Loading, RelativeTime } from '../../ui/index.js';
import { Segments } from '../automations/segments.js';
import { ReadMore } from '../state.js';
import { PagesError } from './parts.js';
import { type AgentSearch, LIST_POLL_MS, useAgentPages } from './state.js';
import {
  assignmentState,
  assignmentTitle,
  isLiveAssignment,
  lastLine,
  needsSomeone,
  nextText,
} from './words.js';

type Show = NonNullable<AgentSearch['show']> | 'live';

const columns =
  '@[46rem]/assignments:grid @[46rem]/assignments:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_10rem] @[46rem]/assignments:gap-4';

/** An agent's work: what needs someone first, then what goes on, and what ended behind a switch. */
export function AgentAssignments({
  agent,
  show = 'live',
  onShow,
}: {
  agent: AgentDetail;
  show: Show | undefined;
  onShow: (show: AgentSearch['show']) => void;
}) {
  const { t } = useLingui();
  const live = show === 'live';
  const filter =
    show === 'routines'
      ? ({ kind: 'routine' } as const)
      : ({ kind: 'work', state: live ? 'live' : 'ended' } as const);
  const { query, loaded, items } = useAgentPages<AssignmentSummary>({
    key: ['one', agent.id, 'assignments', show],
    read: (page) => api.assignments({ agent: agent.id, ...filter, ...page }),
    poll: LIST_POLL_MS,
  });
  // What needs someone is pinned, also when it is a routine's, has ended or is far down the list.
  const pins = {
    mine: usePinned(agent.id, 'mine', live && agent.questionsForYou > 0),
    unknown: usePinned(agent.id, 'unknown', live && agent.unknownResults > 0),
    failed: usePinned(agent.id, 'failed', live && agent.failing > 0),
  };
  const shown = new Map(
    [...pins.mine, ...pins.unknown, ...pins.failed, ...items].map((item) => [item.id, item]),
  );
  const rows = [...shown.values()];
  const needs = live ? rows.filter(needsSomeone) : [];
  const others = live ? rows.filter((row) => !needsSomeone(row)) : rows;
  const labels: Record<Show, string> = {
    live: t`In progress`,
    routines: t`Routines`,
    ended: t`Ended`,
  };
  const empty: Record<Show, string> = {
    live: t`Nothing in progress`,
    routines: t`No routines yet`,
    ended: t`Nothing has ended yet`,
  };
  return (
    <section aria-label={t`Assignments`} className="flex min-w-0 flex-col gap-4 text-sm">
      <div className="flex">
        <Segments<Show>
          label={t`What to show`}
          value={show}
          onChange={(next) => onShow(next === 'live' ? undefined : next)}
          items={[
            { value: 'live', label: labels.live, count: agent.live.work },
            { value: 'routines', label: labels.routines, count: agent.live.routines },
            { value: 'ended', label: labels.ended },
          ]}
        />
      </div>
      <PagesError
        query={query}
        loaded={loaded}
        title={loaded ? t`Couldn’t refresh the list` : t`Couldn’t load the list`}
      />
      {query.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : null}
      {needs.length ? <Rows label={t`Needs someone`} heading rows={needs} /> : null}
      {others.length ? (
        <Rows
          label={needs.length ? t`Working` : labels[show]}
          heading={!!needs.length}
          rows={others}
        />
      ) : null}
      {loaded && !rows.length ? <Empty title={empty[show]} /> : null}
      <ReadMore query={query} label={t`Show more`} failure={t`Couldn’t load more`} />
    </section>
  );
}

function usePinned(agent: string, attention: 'mine' | 'unknown' | 'failed', enabled: boolean) {
  const { items } = useAgentPages<AssignmentSummary>({
    key: ['one', agent, 'assignments', 'pinned', attention],
    read: (page) => api.assignments({ agent, attention, ...page }),
    poll: LIST_POLL_MS,
    enabled,
  });
  return enabled ? items : [];
}

function Rows({
  label,
  heading,
  rows,
}: {
  label: string;
  heading: boolean;
  rows: AssignmentSummary[];
}) {
  const { data: timeZone } = useTimeZone();
  const now = new Date();
  return (
    <div className="@container/assignments flex flex-col gap-2">
      {heading ? <h2 className="text-xs font-medium text-muted-foreground">{label}</h2> : null}
      <ul
        aria-label={label}
        className="divide-y divide-border rounded-xl border border-border text-sm"
      >
        {rows.map((row) => (
          <AssignmentRow key={row.id} assignment={row} now={now} timeZone={timeZone} />
        ))}
      </ul>
    </div>
  );
}

/** One piece of work: what it is about, the last line, what is next and where it stands. */
export function AssignmentRow({
  assignment,
  now,
  timeZone,
  withAgent = false,
}: {
  assignment: AssignmentSummary;
  now: Date;
  timeZone: string | undefined;
  /** On a record's page: named by its agent, since the record is known. */
  withAgent?: boolean;
}) {
  const { t, i18n } = useLingui();
  const state = assignmentState(assignment, i18n);
  // Its goal, where the row's title says something else.
  const line =
    lastLine(assignment, i18n) || (withAgent || assignment.about ? assignment.goal : null);
  const next = nextText(assignment, now, timeZone, i18n);
  const live = isLiveAssignment(assignment);
  return (
    <li
      className={`relative flex flex-wrap items-start gap-x-4 gap-y-1 px-4 py-3 hover:bg-hover/50 ${columns}`}
    >
      <div className="min-w-0 basis-full">
        <Link
          to="/agents/$id"
          params={{ id: assignment.agentId }}
          search={{ assignment: assignment.id }}
          className="line-clamp-2 w-fit max-w-full font-medium wrap-anywhere after:absolute after:inset-0 focus-visible:underline"
          dir="auto"
        >
          {withAgent ? assignment.agentName : assignmentTitle(assignment, i18n)}
        </Link>
        {line ? (
          <p
            dir="auto"
            className="w-fit max-w-full line-clamp-2 text-muted-foreground wrap-anywhere"
          >
            {line}
          </p>
        ) : null}
      </div>
      <p className="min-w-0 text-muted-foreground wrap-anywhere empty:hidden @[46rem]/assignments:empty:block">
        {next ??
          (live ? null : (
            <>
              <span className="sr-only">{t`Ended`} </span>
              <RelativeTime at={assignment.endedAt ?? assignment.startedAt} />
            </>
          ))}
      </p>
      <div className="@[46rem]/assignments:text-end">
        <Badge tone={state.tone}>{state.label}</Badge>
      </div>
    </li>
  );
}
