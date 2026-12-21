import { useLingui } from '@lingui/react/macro';
import { useDirection } from '@radix-ui/react-direction';
import { Toaster as Sonner } from 'sonner';
import { cn, PANEL } from './core.js';
import { commonMessages } from './messages.js';
import { useTheme } from './theme.js';

/**
 * Short news over the page in the bottom corner (the start corner in
 * right-to-left). Toasts leave on their own; errors stay until dismissed.
 */
export function Toaster() {
  const { t, i18n } = useLingui();
  const dir = useDirection();
  const theme = useTheme();
  return (
    <Sonner
      dir={dir}
      theme={theme}
      position={dir === 'rtl' ? 'bottom-left' : 'bottom-right'}
      containerAriaLabel={t`Notifications`}
      // Above the lists' footer bar (4rem on wider screens), so paging stays reachable.
      offset={{ bottom: '4.75rem', right: '1rem', left: '1rem' }}
      mobileOffset={{ bottom: '3.75rem', right: '0.5rem', left: '0.5rem' }}
      closeButton
      toastOptions={{
        unstyled: true,
        closeButtonAriaLabel: i18n._(commonMessages.dismiss),
        classNames: {
          toast: cn(
            PANEL,
            'flex w-[var(--width)] items-start gap-3 p-3 pe-9 text-sm [overflow-wrap:anywhere]',
          ),
          error: 'border-destructive/30 text-destructive',
          content: 'min-w-0 flex-1',
          actionButton:
            'shrink-0 self-center rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-hover pointer-coarse:min-h-11',
          closeButton:
            'absolute end-1.5 top-1.5 flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground pointer-coarse:size-11 [&>svg]:size-3.5',
        },
      }}
    />
  );
}
