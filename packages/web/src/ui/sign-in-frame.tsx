import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useUiLanguage } from '../locales/context.js';
import { BrandMark } from './brand.js';
import { cn } from './core.js';

export function SignInFrame({ subtitle, children }: { subtitle?: string; children: ReactNode }) {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  return (
    <main
      className={cn(
        'flex min-h-screen items-center justify-center bg-muted/30',
        preview ? 'p-4 sm:p-6' : 'p-6',
      )}
    >
      <section
        className={cn(
          'w-full max-w-sm rounded-lg border border-border bg-card shadow-xs',
          preview ? 'p-5 sm:p-8' : 'p-8',
        )}
      >
        <div className="mb-8 flex items-center gap-2 text-lg font-semibold">
          <BrandMark className="h-8 w-8" />
          {/* i18n-lint-ignore: product brand */}
          Retainer
        </div>
        <h1 className="mb-2 text-2xl font-semibold tracking-tight">
          <Trans>
            Your agents remember.
            <br />
            You stay in control.
          </Trans>
        </h1>
        <p className="mb-6 text-sm text-muted-foreground">
          {subtitle ?? t`Sign in with your personal API key.`}
        </p>
        {children}
      </section>
    </main>
  );
}
