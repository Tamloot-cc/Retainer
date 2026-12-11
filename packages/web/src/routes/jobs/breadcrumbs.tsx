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
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1 text-muted-foreground">
      <Link to="/jobs" className="hover:underline">
        Jobs
      </Link>
      {planId ? (
        <>
          <ChevronRight aria-hidden size={14} className="shrink-0" />
          <Link
            to="/jobs/plans/$planId"
            params={{ planId }}
            search={{}}
            className="max-w-48 truncate hover:underline"
          >
            {planName ?? 'Plan'}
          </Link>
        </>
      ) : null}
      <ChevronRight aria-hidden size={14} className="shrink-0" />
      <span aria-current="page" className="truncate font-medium text-foreground">
        {current}
      </span>
    </nav>
  );
}
