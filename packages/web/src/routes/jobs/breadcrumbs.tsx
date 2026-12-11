import { Link } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';

export function JobsBreadcrumbs({
  planId,
  planName,
  current,
}: {
  planId?: string;
  planName?: string;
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
          <li className="flex min-w-0 items-center gap-1">
            <ChevronRight aria-hidden size={14} className="shrink-0 rtl:rotate-180" />
            <Link
              to="/jobs/plans/$planId"
              params={{ planId }}
              search={{}}
              className="max-w-48 truncate hover:underline"
            >
              {planName ?? 'Plan'}
            </Link>
          </li>
        ) : null}
        <li className="flex min-w-0 items-center gap-1">
          <ChevronRight aria-hidden size={14} className="shrink-0 rtl:rotate-180" />
          <span aria-current="page" className="truncate font-medium text-foreground">
            {current}
          </span>
        </li>
      </ol>
    </nav>
  );
}
