import { Trans, useLingui } from '@lingui/react/macro';
import type { BuildContext } from '@retainer/sdk';
import type { AggregateGroup, SavedView } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useMemo } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useDraftPreview } from '../../api/feature-activity.js';
import { useMemberNames } from '../../fields/member/member.js';
import { useUiFormat } from '../../locales/format.js';
import { Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { OperationFailure } from '../automations/failure.js';
import { eventListObject, useNamedSources } from '../events/event-list.js';
import { objectByName, recordTitle } from '../state.js';
import { describeFilter, filterMemberIds, SettingsSummary } from './settings-summary.js';
import { parseViewDraft, viewSettings } from './view-draft.js';
import { groupDisplayLabel, viewsKey } from './views-state.js';

export default function ViewChatBlock({
  code,
  streaming,
  complete,
  historical,
  build,
}: {
  code: string;
  streaming: boolean;
  complete: boolean;
  historical?: boolean;
  build?: BuildContext | undefined;
}) {
  const { t } = useLingui();
  const { session, schema } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const parsed = useMemo(() => {
    if (!complete || streaming) return {};
    try {
      return { draft: parseViewDraft(code) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }, [code, complete, streaming]);
  const { draft } = parsed;
  const checked = useQuery({
    queryKey: [session.workspace.id, 'view-check', code],
    queryFn: ({ signal }) =>
      api.checkView(draft, draft && 'object' in draft ? draft.object : undefined, signal),
    enabled: !!draft,
    retry: false,
  });
  const check = checked.data;
  const preview = check?.ok ? check.preview : undefined;
  const object = objectByName(schema, preview?.object);
  const id = draft && 'view' in draft ? draft.view : undefined;
  const readOnly = !!id && Object.keys(draft ?? {}).length === 1;
  useDraftPreview(
    'view',
    build,
    complete && !streaming && !historical && !readOnly && (!!check || !!parsed.error),
    !!parsed.error || check?.ok === false || !!preview?.issues.length,
  );
  const nav = (object: string, search: { view?: string; draft?: string }) =>
    navigate({ to: '/o/$object', params: { object }, search });
  const keep = useMutation({
    mutationFn: async (mode: 'update' | 'new') => {
      if (!draft || !preview) throw new Error('Check the draft before saving.');
      if (mode === 'update' && 'view' in draft) {
        const { view, ...patch } = draft;
        return api.updateView(view, { ...patch, expectedUpdatedAt: preview.updatedAt }, build);
      }
      return api.createView(
        preview.object,
        { ...viewSettings(preview), visibility: 'private' },
        build,
      );
    },
    onSuccess: async (saved) => {
      await client.invalidateQueries({ queryKey: viewsKey(session.workspace.id, saved.object) });
      void nav(saved.object, { view: saved.id });
    },
    onError: async (error) => {
      if ('status' in error && error.status === 409) await checked.refetch();
    },
  });
  const message = parsed.error ? (
    t`This view draft can’t be read. Ask the agent to prepare it again.`
  ) : checked.error ? (
    <OperationFailure error={checked.error} read />
  ) : complete ? undefined : (
    t`The view draft is incomplete.`
  );
  return (
    <DraftCard
      notice={keep.error && <Notice error>{<OperationFailure error={keep.error} />}</Notice>}
      actions={
        preview &&
        object && (
          <>
            <Button
              size="small"
              onClick={() =>
                void nav(preview.object, readOnly ? { view: id } : { draft: JSON.stringify(draft) })
              }
            >
              <Trans>Open view</Trans>
            </Button>
            {canMutate(session) && !readOnly && (
              <>
                {id && (
                  <Button
                    size="small"
                    variant="primary"
                    disabled={keep.isPending}
                    onClick={() => keep.mutate('update')}
                  >
                    <Trans>Update view</Trans>
                  </Button>
                )}
                <Button
                  variant={id ? 'outline' : 'primary'}
                  size="small"
                  disabled={keep.isPending}
                  onClick={() => keep.mutate('new')}
                >
                  {id ? t`Save as new` : t`Save view`}
                </Button>
              </>
            )}
          </>
        )
      }
    >
      <div>
        <h3 dir="auto" className="text-sm font-medium wrap-anywhere">
          {preview?.name ?? t`View draft`}
        </h3>
        {preview?.description && (
          <p dir="auto" className="text-sm text-muted-foreground">
            {preview.description}
          </p>
        )}
      </div>
      {streaming ? (
        <p className="text-xs text-muted-foreground">
          <Trans>Drafting view…</Trans>
        </p>
      ) : message ? (
        <Notice error>{message}</Notice>
      ) : check && !check.ok ? (
        <Notice error>
          <ul>
            {check.problems.map(({ path, message }) => (
              <li key={`${path}:${message}`}>
                <bdi>{path.replaceAll('.', ' · ')}</bdi> — <Trans>Check this view setting.</Trans>
                <details>
                  <summary>
                    <Trans>Technical details</Trans>
                  </summary>
                  <bdi>{message}</bdi>
                </details>
              </li>
            ))}
          </ul>
        </Notice>
      ) : preview && object ? (
        <ViewBuildPreview
          preview={preview}
          count={check?.ok ? check.count : undefined}
          groups={check?.ok ? check.groups : undefined}
        />
      ) : (
        <p className="text-xs text-muted-foreground">
          <Trans>Checking view…</Trans>
        </p>
      )}
    </DraftCard>
  );
}

export function ViewBuildPreview({
  preview,
  count,
  groups,
}: {
  preview: SavedView;
  count?: number | undefined;
  groups?: AggregateGroup[] | undefined;
}) {
  const { t, i18n } = useLingui();
  const uiFormat = useUiFormat();
  const { session, schema } = useWorkspace();
  const object = objectByName(schema, preview.object);
  const records = useQuery({
    queryKey: [
      session.workspace.id,
      'records',
      preview.object,
      'view-preview',
      preview.filter,
      preview.sort,
      preview.search,
    ],
    queryFn: ({ signal }) => {
      return api.queryRecords(
        preview.object,
        {
          filter: preview.filter ?? undefined,
          sort: preview.sort ?? undefined,
          search: preview.search ?? undefined,
          limit: 5,
        },
        signal,
      );
    },
    enabled: !preview.groupBy,
  });
  const named = useNamedSources(object && eventListObject(object, schema, i18n), preview.filter);
  const memberName = useMemberNames(object ? filterMemberIds(preview.filter, object) : []);
  if (!object || !named) return null;
  const groupField = object.fields.find((f) => f.name === preview.groupBy);
  return (
    <>
      {preview.issues.length > 0 && <Notice>{preview.issues.join(' ')}</Notice>}
      <SettingsSummary
        view={preview}
        object={object}
        filters={
          preview.filter
            ? [{ text: describeFilter(preview.filter, named, undefined, i18n, memberName) }]
            : []
        }
      />
      {count !== undefined && (
        <p className="text-xs font-medium">
          {count === 1 ? t`1 matching record` : t`${uiFormat.number(count)} matching records`}
        </p>
      )}
      {records.error && <Notice error>{<OperationFailure error={records.error} read />}</Notice>}
      <ul className="space-y-1 text-sm">
        {preview.groupBy
          ? groups?.slice(0, 5).map((group) => (
              <li key={group.overflow ? 'overflow' : (group.value ?? 'empty')}>
                <bdi>{groupDisplayLabel(group, groupField, i18n)}</bdi> ·{' '}
                {uiFormat.number(group.total)}
              </li>
            ))
          : records.data?.records.map((record) => (
              <li key={record.id}>
                <bdi>{recordTitle(record)}</bdi>
              </li>
            ))}
      </ul>
    </>
  );
}
