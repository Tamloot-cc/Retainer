import { useLingui } from '@lingui/react/macro';
import { type ComponentProps, useRef } from 'react';
import { useUiLanguage } from '../locales/context.js';
import { Dialog } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';

/** Programmatic settings dialogs have no Radix trigger. Restore focus even if a row was removed. */
export function SettingsDialog(props: ComponentProps<typeof Dialog>) {
  const { i18n } = useLingui();
  const { preview } = useUiLanguage();
  const opener = useRef<HTMLElement | null>(null);
  const fallback = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (preview && props.open && !wasOpen.current) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    fallback.current =
      opener.current?.closest('section')?.querySelector<HTMLElement>('h2, h3') ??
      opener.current
        ?.closest('section')
        ?.parentElement?.closest('section')
        ?.querySelector<HTMLElement>('h2, h3') ??
      document.querySelector('main h1, header h1');
  }
  wasOpen.current = props.open;
  return (
    <Dialog
      {...props}
      closeLabel={i18n._(commonMessages.close)}
      onCloseAutoFocus={(event) => {
        if (!preview) return;
        event.preventDefault();
        if (opener.current?.isConnected && !opener.current.matches(':disabled'))
          opener.current.focus();
        else if (fallback.current?.isConnected) {
          fallback.current.tabIndex = -1;
          fallback.current.focus();
        }
      }}
    />
  );
}
