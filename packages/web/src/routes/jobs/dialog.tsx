import { type ReactNode, useEffect, useId, useRef } from 'react';

export function JobDialog({
  title,
  pending,
  children,
  onClose,
}: {
  title: string;
  pending: boolean;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onClose={onClose}
      onCancel={(event) => {
        if (pending) event.preventDefault();
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl space-y-3 overflow-y-auto rounded-lg border border-border bg-popover p-5 text-foreground backdrop:bg-black/45 modal:overscroll-contain"
    >
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </dialog>
  );
}
