import { useLingui } from '@lingui/react/macro';
import { Link, useLocation } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { useAutomationCopy } from '../automations/copy.js';

/** The way back from an automation's page; the page's own title is its heading. */
export function AutomationBreadcrumbs({
  planId,
  planName,
}: {
  planId?: string;
  planName?: string | null;
}) {
  const { t } = useLingui();
  const copy = useAutomationCopy();
  const state = useLocation({ select: (location) => location.state });
  const search = state?.automationsSearch;
  return (
    <nav aria-label={t`Breadcrumb`} className="min-w-0 text-muted-foreground">
      <ol className="flex items-center gap-1">
        <li className="shrink-0">
          <Link
            to="/automations"
            search={search ?? {}}
            state={{ automationItem: state?.automationItem }}
            className="inline-flex items-center gap-1 rounded-sm hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
          >
            {planId ? null : (
              <ChevronLeft aria-hidden size={14} className="shrink-0 rtl:rotate-180" />
            )}
            {copy.title}
          </Link>
        </li>
        {planId ? (
          <Crumb>
            <Link
              to="/automations/$id"
              params={{ id: planId }}
              state={{ automationsSearch: search, automationItem: state?.automationItem }}
              className="max-w-48 truncate hover:underline"
            >
              <bdi>{planName ?? copy.untitled}</bdi>
            </Link>
          </Crumb>
        ) : null}
      </ol>
    </nav>
  );
}

function Crumb({ children }: { children: ReactNode }) {
  return (
    <li className="flex min-w-0 items-center gap-1">
      <ChevronRight aria-hidden size={14} className="shrink-0 rtl:rotate-180" />
      {children}
    </li>
  );
}
