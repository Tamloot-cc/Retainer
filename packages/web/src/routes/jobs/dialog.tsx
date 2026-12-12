import { type ReactNode, useState } from 'react';
import { Dialog } from '../../ui/index.js';

export function JobDialog({
  title,
  pending,
  children,
  onClose,
  returnFocus,
}: {
  title: string;
  pending: boolean;
  children: ReactNode;
  onClose: () => void;
  returnFocus?: HTMLElement | null;
}) {
  const [previousFocus] = useState(() => returnFocus ?? document.activeElement);
  return (
    <Dialog
      open
      title={title}
      closeDisabled={pending}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      onCloseAutoFocus={(event) => {
        if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
          event.preventDefault();
          previousFocus.focus();
        }
      }}
    >
      {children}
    </Dialog>
  );
}
