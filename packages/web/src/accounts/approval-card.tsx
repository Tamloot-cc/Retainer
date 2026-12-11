import type { ReactNode } from 'react';

export function ApprovalCard({ children }: { children: ReactNode }) {
  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4 text-sm shadow-sm wrap-anywhere sm:p-6">
      {children}
    </div>
  );
}

export function ApprovalActions({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4 [&_button]:h-11 [&_button]:grow sm:[&_button]:grow-0 sm:[&_button]:px-5">
      {children}
    </div>
  );
}
