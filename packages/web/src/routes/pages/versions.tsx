import { Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { ActorMark } from '../../provenance/index.js';
import { Badge, Button, Section } from '../../ui/index.js';
import { liveVersion, PagesFailure, pagesKey } from './shared.js';

/** Older versions matter when something went wrong, so only the newest show at first. */
const NEWEST = 3;

/** What the page was. Going back changes what every link shows, and leaves the draft alone. */
export function PageVersions({ page }: { page: PageDetail }) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const [all, setAll] = useState(false);
  const makeLive = useMutation({
    mutationFn: (version: number) => api.makePageVersionLive(page.id, version),
    onSuccess: () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) }),
  });
  const { versions } = page;
  if (!versions.length) return null;
  const live = liveVersion(page);
  const editable = hasScope(session, 'write') && !!session.pagesAvailable;
  const shown = all
    ? versions
    : versions.filter(({ version }, index) => index < NEWEST || version === live);
  return (
    <Section title={t`Versions`} hint={t`Every link shows the live version.`}>
      {makeLive.error ? <PagesFailure error={makeLive.error} /> : null}
      <ul className="divide-y divide-border rounded-lg border border-border">
        {shown.map(({ version, title, publishedAt, publishedBy }) => {
          const date = format.timestamp(
            new Date(publishedAt),
            { dateStyle: 'medium' },
            { timeStyle: 'short' },
          );
          return (
            <li
              key={version}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm"
            >
              <span className="flex min-w-0 flex-1 basis-40 flex-wrap items-center gap-x-2 wrap-anywhere">
                <span className="font-medium">{t`Version ${version}`}</span>
                {title === page.title ? null : <bdi>{title}</bdi>}
                {version === live ? (
                  <Badge tone="quiet">
                    <Trans context="page version">Live</Trans>
                  </Badge>
                ) : null}
              </span>
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                {date} <ActorMark actor={publishedBy} />
              </span>
              <span className="inline-flex items-center gap-1">
                {editable && version !== live ? (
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
                {session.pagesAvailable ? (
                  <Button asChild size="small" touch>
                    <Link
                      to="/pages/$id/view"
                      params={{ id: page.id }}
                      search={{ version }}
                      aria-label={t`Open version ${version}`}
                    >
                      <Trans>Open</Trans>
                    </Link>
                  </Button>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      {shown.length < versions.length ? (
        <div>
          <Button size="small" variant="ghost" touch onClick={() => setAll(true)}>
            <Trans>Show all versions</Trans>
          </Button>
        </div>
      ) : null}
    </Section>
  );
}
