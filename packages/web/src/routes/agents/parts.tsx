import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentState, AssignmentTarget } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, Button, Dialog } from '../../ui/index.js';
import { QueryError } from '../state.js';
import type { AgentPages } from './state.js';

export function AgentStateBadge({ state }: { state: AgentState }) {
  const { t } = useLingui();
  if (state === 'on') return <Badge tone="quiet">{t`On`}</Badge>;
  if (state === 'paused') return <Badge tone="pending">{t`Paused`}</Badge>;
  if (state === 'draft') return <Badge>{t`Draft`}</Badge>;
  return <Badge>{t`Archived`}</Badge>;
}

const backClass =
  'inline-flex items-center gap-1 rounded-sm text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11';

export function AgentBreadcrumbs() {
  const { t } = useLingui();
  return (
    <nav aria-label={t`Breadcrumb`} className="min-w-0">
      <Link to="/agents" className={backClass}>
        <ChevronLeft aria-hidden size={14} className="shrink-0 rtl:rotate-180" />
        {t`Agents`}
      </Link>
    </nav>
  );
}

/** The way back from something open in a tab to the tab's list. */
export function BackToList({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`${backClass} self-start`} onClick={onClick}>
      <ChevronLeft aria-hidden size={14} className="shrink-0 rtl:rotate-180" />
      {children}
    </button>
  );
}

/** Whom an action was for: a record to open, or an address as it is written. */
export function Target({ target }: { target: AssignmentTarget }) {
  const { t } = useLingui();
  if (target.kind === 'record')
    return (
      <Link
        to="/r/$id"
        params={{ id: target.value }}
        className="hover:underline focus-visible:underline"
      >
        <bdi>{target.label ?? t`Untitled record`}</bdi>
      </Link>
    );
  return <bdi dir="ltr">{target.label ?? target.value}</bdi>;
}

/** Why a list could not be read, over what it last showed. A page that failed says so in `ReadMore`. */
export function PagesError({
  query,
  loaded,
  title,
}: Pick<AgentPages, 'query' | 'loaded'> & { title: string }) {
  const { t } = useLingui();
  if (!query.error || query.isFetchNextPageError) return null;
  return (
    <QueryError
      error={query.error}
      title={title}
      stale={loaded ? t`Showing what was last loaded.` : undefined}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  );
}

/** Asks before something that can't be undone. */
export function ConfirmDialog({
  title,
  description,
  action,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  action: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open
      title={title}
      description={description}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className="flex justify-end gap-2">
        <Button touch autoFocus onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          touch
          variant="destructive"
          onClick={() => {
            onClose();
            onConfirm();
          }}
        >
          {action}
        </Button>
      </div>
    </Dialog>
  );
}
