import type { ReactNode } from 'react';
import { ActionGroup } from '../ui/index.js';

export function ApprovalCard({ children }: { children: ReactNode }) {
  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4 text-sm shadow-sm wrap-anywhere sm:p-6">
      {children}
    </div>
  );
}

export function ApprovalActions({ children }: { children: ReactNode }) {
  return (
    <div className="border-t border-border pt-4">
      <ActionGroup stack className="justify-end [&>button]:min-h-11 [&>button]:px-4">
        {children}
      </ActionGroup>
    </div>
  );
}
