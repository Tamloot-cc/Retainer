import { Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { ActorBadge } from '../../provenance/index.js';
import { ActionGroup, Badge, Button, Dialog, Empty } from '../../ui/index.js';
import { PagesFailure, pagesKey } from './shared.js';

/** Every published version. Going back changes what links show, and leaves the draft alone. */
export function VersionsDialog({
  page,
  onLook,
  onClose,
}: {
  page: PageDetail;
  onLook: (version: number) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const makeLive = useMutation({
    mutationFn: (version: number) => api.makePageVersionLive(page.id, version),
    onSuccess: () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) }),
  });
  const editable = hasScope(session, 'write') && !!session.pagesAvailable;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t`Versions`}
      description={t`Every link shows the live version.`}
    >
      {makeLive.error ? <PagesFailure error={makeLive.error} /> : null}
      {page.versions.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {page.versions.map(({ version, title, publishedAt, publishedBy }) => {
            const live = page.state === 'published' && page.version === version;
            const date = format.timestamp(
              new Date(publishedAt),
              { dateStyle: 'medium' },
              { timeStyle: 'short' },
            );
            return (
              <li key={version} className="grid gap-2 px-4 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-0 flex-1 basis-40 wrap-anywhere">
                    <span className="font-medium">{t`Version ${version}`}</span>{' '}
                    {title === page.title ? null : <bdi>{title}</bdi>}
                  </span>
                  {live ? (
                    <Badge tone="quiet">
                      <Trans context="page version">Live</Trans>
                    </Badge>
                  ) : null}
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    {date} <ActorBadge actor={publishedBy} />
                  </span>
                </div>
                <ActionGroup>
                  {session.pagesAvailable ? (
                    <Button
                      size="small"
                      touch
                      aria-label={t`Look at version ${version}`}
                      onClick={() => onLook(version)}
                    >
                      <Trans>Look</Trans>
                    </Button>
                  ) : null}
                  {editable && !live ? (
                    <Button
                      size="small"
                      variant="ghost"
                      touch
                      disabled={makeLive.isPending}
                      aria-label={t`Make version ${version} live`}
                      onClick={() => makeLive.mutate(version)}
                    >
                      <Trans>Make live</Trans>
                    </Button>
                  ) : null}
                </ActionGroup>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty title={t`Not published yet`} />
      )}
    </Dialog>
  );
}
