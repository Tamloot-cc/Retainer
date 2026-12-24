import { Trans, useLingui } from '@lingui/react/macro';
import type { AutomationDetail } from '@retainer/shared';
import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useDisplay } from '../../locales/format.js';
import { Badge, Loading, Notice } from '../../ui/index.js';
import { useSimple } from '../developer.js';
import { linkClass } from '../jobs/decision.js';
import { useJobWords } from '../jobs/model.js';
import { whenText } from '../jobs/plain.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { changeLabels } from './change.js';
import { channelNames } from './channel.js';
import { OperationFailure } from './failure.js';
import type { AutomationParts } from './setup-tab.js';

type Entry = {
  key: string;
  at: string;
  title: string;
  note?: string | null | undefined;
  who: string | null | undefined;
  current?: boolean;
  action?: ReactNode;
};
type HistoryItem = NonNullable<AutomationDetail['history']>['items'][number];

/** Every change to it in one list, newest first: what it does, how it talks, and its controls. */
export function AutomationChangeList({
  overview,
  agent,
  plan,
  changes,
  editable,
  refresh,
}: AutomationParts) {
  const { t, i18n } = useLingui();
  const display = useDisplay();
  const simple = useSimple();
  const { session } = useWorkspace();
  const navigate = useNavigate();
  const { timeZone } = useJobWords(session.jobsAvailable);
  const target = {
    kind: overview.agentId ? ('voice_agent' as const) : ('plan' as const),
    id: overview.id,
  };
  const history = useInfiniteQuery({
    queryKey: [session.workspace.id, 'automations', 'one', overview.id, 'history'],
    queryFn: async ({ pageParam, signal }) => {
      const detail = await api.getAutomation(target, { signal, historyCursor: pageParam });
      return detail.history ?? { items: [], nextCursor: null };
    },
    ...byCursor,
    enabled: changes.enabled,
  });
  const recent = changes.details?.recentChange;
  const undo = useMutation({
    mutationFn: (requestId: string) => api.undo(requestId),
    onSuccess: refresh,
  });
  const activeVoice = agent?.agent.active_version_id;
  const restore = useMutation({
    mutationFn: (version: string) =>
      api.restoreVoiceVersion(overview.agentId ?? '', version, activeVoice ?? ''),
    onSuccess: async ({ proposalId }) => {
      await refresh();
      await navigate({
        to: '/voice-agents/$id',
        params: { id: overview.agentId ?? '' },
        search: { proposal: proposalId },
      });
    },
  });
  const canChange = editable && overview.state !== 'archived' && canMutate(session);
  const controlText = ({ action, component }: HistoryItem) => {
    if (component.kind !== 'channel') return i18n._(changeLabels[action]);
    const channel = i18n._(channelNames[component.channel]);
    return action === 'turn_off' ? t`Turned off ${channel}` : t`Turned on ${channel}`;
  };
  const items = history.data?.pages.flatMap((page) => page.items) ?? [];
  const controls = items.map(
    (item): Entry => ({
      key: item.id,
      at: item.receipt.at,
      title:
        item.receipt.decision === 'decline' ? t`Declined: ${controlText(item)}` : controlText(item),
      note: item.note,
      who: item.receipt.actor.name,
    }),
  );
  const work = (plan?.versions ?? []).flatMap((version): Entry[] =>
    version.approvedAt && !version.withdrawnAt
      ? [
          {
            key: version.id,
            at: version.approvedAt,
            title: overview.agentId ? t`Changed what it does` : t`Changed how it works`,
            note: version.note,
            who: version.approvedBy,
            current: version.id === plan?.activeVersionId,
            action: simple ? null : (
              <Link
                className={linkClass}
                to="/jobs/plans/$planId"
                params={{ planId: version.planId }}
                search={{ version: version.id }}
              >
                <Trans>See this version</Trans>
              </Link>
            ),
          },
        ]
      : [],
  );
  const talk = (agent?.versions ?? []).flatMap((version): Entry[] =>
    version.created_at
      ? [
          {
            key: version.id,
            at: version.created_at,
            title: t`Changed how it talks`,
            note: version.note,
            who: version.published_by?.name && display(version.published_by.name),
            current: version.id === activeVoice,
            action:
              canChange && version.id !== activeVoice ? (
                <button
                  type="button"
                  className={linkClass}
                  disabled={restore.isPending}
                  onClick={() => restore.mutate(version.id)}
                >
                  <Trans>Go back to this</Trans>
                </button>
              ) : null,
          },
        ]
      : [],
  );
  // With more controls to load, a version older than them would skip their place in the list.
  const reached = history.hasNextPage ? controls.at(-1)?.at : undefined;
  const entries = [...controls, ...work, ...talk]
    .filter(({ at }) => !reached || Date.parse(at) >= Date.parse(reached))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const outdated = (agent?.proposals ?? []).filter(
    ({ base_version_id }) => base_version_id !== undefined && base_version_id !== activeVoice,
  ).length;
  const now = new Date();
  return (
    <div className="flex flex-col gap-4 text-sm">
      {outdated ? (
        <Notice announce={false}>
          <Trans>
            {outdated} unapproved changes were made for an earlier version. Ask the agent to prepare
            them again.
          </Trans>
        </Notice>
      ) : null}
      {recent?.canUndo ? (
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl bg-muted px-4 py-3">
          <span className="min-w-0 wrap-anywhere">
            <Trans>Last change:</Trans>{' '}
            {recent.note ? <bdi>{recent.note}</bdi> : whenText(recent.at, now, timeZone, i18n)}
          </span>
          <button
            type="button"
            className={linkClass}
            disabled={undo.isPending}
            onClick={() => undo.mutate(recent.requestId)}
          >
            <Trans>Undo</Trans>
          </button>
        </p>
      ) : null}
      {undo.error ? <Notice error>{<OperationFailure error={undo.error} />}</Notice> : null}
      {restore.error ? <Notice error>{<OperationFailure error={restore.error} />}</Notice> : null}
      {history.error && !history.isFetchNextPageError ? (
        <QueryError
          error={history.error}
          title={t`Couldn’t load every change`}
          retry={() => void history.refetch()}
          retrying={history.isFetching}
        />
      ) : null}
      {history.isLoading ? (
        <Loading>
          <Trans>Loading changes…</Trans>
        </Loading>
      ) : null}
      <ul aria-label={t`Changes`} className="divide-y divide-border border-y border-border">
        {entries.map(({ key, at, title, note, who, current, action }) => (
          <li
            key={key}
            className="grid gap-x-6 gap-y-1 py-3 sm:grid-cols-[10rem_minmax(0,1fr)_auto]"
          >
            <time dateTime={at} className="text-muted-foreground tabular-nums">
              {whenText(at, now, timeZone, i18n)}
            </time>
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-2 font-medium">
                {title}
                {current ? (
                  <Badge tone="success">
                    <Trans>In use</Trans>
                  </Badge>
                ) : null}
              </p>
              {note ? (
                <p dir="auto" className="wrap-anywhere">
                  {note}
                </p>
              ) : null}
              {who ? (
                <p className="text-muted-foreground">
                  <bdi>{who}</bdi>
                </p>
              ) : null}
            </div>
            <div>{action}</div>
          </li>
        ))}
      </ul>
      <ReadMore
        query={history}
        label={t`Earlier changes`}
        failure={t`Couldn’t load earlier changes`}
      />
      {plan?.activeVersionId && !simple ? (
        <Link
          className={`w-fit ${linkClass}`}
          to="/jobs/plans/$planId"
          params={{ planId: plan.id }}
          search={{ version: plan.activeVersionId }}
        >
          <Trans>Full plan and code</Trans>
        </Link>
      ) : null}
    </div>
  );
}
