import { Link } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';

/** Jobs › plan › the current page; the plan crumb shows only when `planId` is given. */
export function JobsBreadcrumbs({
  planId,
  planName,
  current,
}: {
  planId?: string;
  planName?: string | null;
  current: string;
}) {
  return (
    <nav aria-label="Breadcrumb" className="min-w-0 text-muted-foreground">
      <ol className="flex items-center gap-1">
        <li className="shrink-0">
          <Link to="/jobs" className="hover:underline">
            Jobs
          </Link>
        </li>
        {planId ? (
          <Crumb>
            <Link
              to="/jobs/plans/$planId"
              params={{ planId }}
              search={{}}
              className="max-w-48 truncate hover:underline"
            >
              {planName ?? 'Plan'}
            </Link>
          </Crumb>
        ) : null}
        <Crumb>
          <span aria-current="page" className="truncate font-medium text-foreground">
            {current}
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
