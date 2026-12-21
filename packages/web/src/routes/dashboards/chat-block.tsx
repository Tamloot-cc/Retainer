import { Trans, useLingui } from '@lingui/react/macro';
import { type BuildContext, RetainerApiError } from '@retainer/sdk';
import type { DashboardSummary, SavedDashboard } from '@retainer/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Pin } from 'lucide-react';
import { useId, useMemo } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { OperationFailure } from '../automations/failure.js';
import { DashboardView } from './dashboard-view.js';
import { dashboardKey } from './keys.js';
import { mergeDashboardBlocks, programTitle, sameDashboardProgram } from './program.js';

type Target = Pick<DashboardSummary, 'id' | 'name' | 'updatedAt'>;
export type DashboardChatSearch = { dashboard?: string; dashboardRevision?: string };

function KeepButtons({
  program,
  chatId,
  build,
}: {
  program: string;
  chatId: string;
  build?: BuildContext | undefined;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const targetId = useId();
  const base = dashboardKey(session.workspace.id);
  const client = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as DashboardChatSearch;
  const linked = useQuery({
    queryKey: [...base, 'chat', chatId],
    queryFn: ({ signal }) => api.dashboards(chatId, signal),
    staleTime: Infinity,
    enabled: !search.dashboard,
  });
  const newest = linked.data?.dashboards.reduce<DashboardSummary | undefined>(
    (latest, dashboard) => (!latest || latest.updatedAt < dashboard.updatedAt ? dashboard : latest),
    undefined,
  );
  const dashboardId = search.dashboard ?? newest?.id;
  const opened = useQuery({
    queryKey: [...base, 'detail', dashboardId],
    queryFn: dashboardId ? ({ signal }) => api.dashboard(dashboardId, signal) : skipToken,
  });
  const target: Target | undefined = search.dashboard
    ? opened.data && search.dashboardRevision
      ? { id: opened.data.id, updatedAt: search.dashboardRevision, name: opened.data.name }
      : undefined
    : newest;
  const waiting = (!search.dashboard && linked.isPending) || (!!dashboardId && opened.isLoading);
  const name = programTitle(program);
  const save = useMutation({
    mutationFn: (target?: Target) =>
      target
        ? api.updateDashboard(
            target.id,
            { program, chatId, expectedUpdatedAt: target.updatedAt },
            build,
          )
        : api.createDashboard({ name, program, chatId }, build),
    onSuccess: (dashboard: SavedDashboard) => {
      client.setQueryData([...base, 'detail', dashboard.id], dashboard);
      void client.invalidateQueries({ queryKey: [...base, 'list'] });
      void client.invalidateQueries({ queryKey: [...base, 'chat', chatId] });
      if (dashboard.id === search.dashboard) {
        void navigate({
          to: '/chat/$id',
          params: { id: chatId },
          search: { dashboard: dashboard.id, dashboardRevision: dashboard.updatedAt },
          replace: true,
        });
      }
    },
  });

  const savedId =
    save.data?.id ??
    (opened.data && sameDashboardProgram(program, opened.data.program)
      ? opened.data.id
      : undefined);
  if (savedId)
    return (
      <Link className="text-sm text-accent underline" to="/dashboards/$id" params={{ id: savedId }}>
        <Trans>Saved</Trans>
      </Link>
    );
  const updateFirst = target?.name === name;
  return (
    <div className="w-full space-y-3">
      {save.error ? (
        <Notice error>
          {<OperationFailure error={save.error} />}
          {save.error instanceof RetainerApiError &&
          save.error.code === 'invalid_dashboard' &&
          Array.isArray(save.error.details?.problems) ? (
            <ul className="list-disc ps-4">
              {(save.error.details.problems as { statement: string; message: string }[]).map(
                ({ statement, message }) => (
                  <li key={`${statement}-${message}`}>
                    {statement} — {message}
                  </li>
                ),
              )}
            </ul>
          ) : null}
        </Notice>
      ) : null}
      {target ? (
        <p id={targetId} className="text-sm text-muted-foreground wrap-anywhere">
          <Trans>Existing dashboard</Trans>{' '}
          <bdi className="font-medium text-foreground">{target.name}</bdi>
        </p>
      ) : null}
      <ActionGroup stack className="justify-end">
        {target && (
          <Button
            size="small"
            variant={updateFirst ? 'primary' : 'outline'}
            disabled={waiting || save.isPending}
            aria-describedby={targetId}
            onClick={() => save.mutate(target)}
          >
            <Trans>Update dashboard</Trans>
          </Button>
        )}
        <Button
          size="small"
          variant={updateFirst ? 'outline' : 'primary'}
          disabled={waiting || save.isPending}
          onClick={() => save.mutate(undefined)}
        >
          <Pin size={14} /> {updateFirst ? t`Save as new` : t`Pin dashboard`}
        </Button>
      </ActionGroup>
    </div>
  );
}

export default function DashboardChatBlock({
  code,
  previous,
  streaming,
  complete,
  historical,
  chatId,
  build,
}: {
  code: string;
  previous: string[];
  streaming: boolean;
  complete: boolean;
  historical: boolean;
  chatId?: string | undefined;
  build?: BuildContext | undefined;
}) {
  const { session } = useWorkspace();
  const program = useMemo(() => {
    try {
      return mergeDashboardBlocks(previous, code);
    } catch {
      return code;
    }
  }, [previous, code]);
  if (!program.trim() && streaming)
    return (
      <p className="text-xs text-muted-foreground">
        <Trans>Building dashboard…</Trans>
      </p>
    );
  return (
    <DraftCard
      notice={
        !complete && !streaming ? (
          <p className="text-sm text-muted-foreground">
            <Trans>This dashboard draft is incomplete.</Trans>
          </p>
        ) : null
      }
      actions={
        complete && !streaming && chatId && hasScope(session, 'write') ? (
          <KeepButtons program={program} chatId={chatId} build={build} />
        ) : null
      }
    >
      {historical ? (
        <p className="text-xs text-muted-foreground">
          <Trans>Previous draft. Live data is paused.</Trans>
        </p>
      ) : null}
      <DashboardView
        key={historical ? 'historical' : 'live'}
        program={program}
        build={complete && !streaming && !historical ? build : undefined}
        streaming={streaming && !complete}
        live={!historical}
      />
    </DraftCard>
  );
}
