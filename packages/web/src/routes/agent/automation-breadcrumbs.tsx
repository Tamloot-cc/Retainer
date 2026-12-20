import { Link, useLocation } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { automationCopy } from '../automations/copy.js';
import { useSimple } from '../developer.js';

export function AutomationBreadcrumbs({
  planId,
  planName,
  current,
}: {
  planId?: string;
  planName?: string | null;
  current: string;
}) {
  const copy = automationCopy(useSimple());
  const state = useLocation({ select: (location) => location.state });
  const search = state?.automationsSearch;
  return (
    <nav aria-label="Breadcrumb" className="min-w-0 text-muted-foreground">
      <ol className="flex items-center gap-1">
        <li className="shrink-0">
          <Link
            to="/automations"
            search={search ?? {}}
            state={{ automationItem: state?.automationItem }}
            className="inline-flex items-center pointer-coarse:min-h-11 hover:underline"
          >
            {copy.title}
          </Link>
        </li>
        {planId ? (
          <Crumb>
            <Link
              to="/jobs/plans/$planId"
              params={{ planId }}
              search={{}}
              state={{ automationsSearch: search, automationItem: state?.automationItem }}
              className="max-w-48 truncate hover:underline"
            >
              <bdi>{planName ?? 'Plan'}</bdi>
            </Link>
          </Crumb>
        ) : null}
        <Crumb>
          <span aria-current="page" className="truncate font-medium text-foreground">
            <bdi>{current}</bdi>
          </span>
        </Crumb>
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
