import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { BrandMark } from './brand.js';
import { cn } from './core.js';

export function SignInFrame({ subtitle, children }: { subtitle?: string; children: ReactNode }) {
  return (
    <main className={cn('flex min-h-screen items-center justify-center bg-muted/30', 'p-4 sm:p-6')}>
      <section
        className={cn(
          'w-full max-w-sm rounded-lg border border-border bg-card shadow-xs',
          'p-5 sm:p-8',
        )}
      >
        <div className="mb-8 flex items-center gap-2 text-lg font-semibold">
          <BrandMark className="h-8 w-8" />
          Retainer
        </div>
        <h1 className={cn('text-2xl font-semibold tracking-tight', subtitle ? 'mb-2' : 'mb-6')}>
          <Trans>
            Your agents remember.
            <br />
            You stay in control.
          </Trans>
        </h1>
        {subtitle ? <p className="mb-6 text-sm text-muted-foreground">{subtitle}</p> : null}
        {children}
      </section>
    </main>
  );
}
