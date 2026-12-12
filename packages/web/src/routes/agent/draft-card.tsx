import type { ReactNode } from 'react';
import { ActionGroup } from '../../ui/index.js';

export function DraftCard({
  children,
  actions,
  notice,
  actionDetails,
}: {
  children: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
  actionDetails?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-background p-3 sm:p-4">
      {children}
      {notice}
      {actions ? (
        <div className="min-w-0 space-y-3 border-t border-border pt-3">
          {actionDetails}
          <ActionGroup stack className="justify-end">
            {actions}
          </ActionGroup>
        </div>
      ) : null}
    </div>
  );
}
