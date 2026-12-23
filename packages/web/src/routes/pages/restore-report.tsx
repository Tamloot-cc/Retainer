import { Trans } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Button } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';

/** News of a deletion, with the way back. */
export function RestoreReport({
  children,
  restore,
}: {
  children: ReactNode;
  restore: () => Promise<unknown>;
}) {
  const undo = useMutation({ mutationFn: restore });
  if (undo.isSuccess)
    return (
      <span>
        <Trans>Restored.</Trans>
      </span>
    );
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span>{undo.error ? <OperationFailure error={undo.error} /> : children}</span>
      <Button size="small" disabled={undo.isPending} onClick={() => undo.mutate()}>
        <Trans>Restore</Trans>
      </Button>
    </span>
  );
}
