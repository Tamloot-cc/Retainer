import { Trans } from '@lingui/react/macro';
import { type ReactNode, useState } from 'react';
import { api } from '../api/client.js';
import { Button } from '../ui/index.js';
import { OperationFailure } from './automations/failure.js';

/** News of a deletion, with the way back (docs/specs/agent-trust.md 6). */
export function UndoReport({
  id,
  children,
  onUndone,
}: {
  id: string;
  children: ReactNode;
  onUndone: () => unknown;
}) {
  const [state, setState] = useState<'idle' | 'busy' | 'undone'>('idle');
  const [error, setError] = useState<unknown>();
  async function undo() {
    setState('busy');
    setError(undefined);
    try {
      await api.undo(id);
      setState('undone');
      await onUndone();
    } catch (failure) {
      setError(failure);
      setState('idle');
    }
  }
  if (state === 'undone')
    return (
      <span>
        <Trans>Restored.</Trans>
      </span>
    );
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span>{error ? <OperationFailure error={error} /> : children}</span>
      <Button
        size="small"
        variant="outline"
        disabled={state === 'busy'}
        onClick={() => void undo()}
      >
        <Trans>Undo</Trans>
      </Button>
    </span>
  );
}
