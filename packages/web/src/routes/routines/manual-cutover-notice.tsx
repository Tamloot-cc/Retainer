import { RetainerApiError } from '@retainer/sdk';
import { Link } from '@tanstack/react-router';
import { useWorkspace } from '../../api/client.js';
import { Notice } from '../../ui/index.js';

/** Whether a manual start was refused because this workspace now starts manual work in Jobs. */
export function isManualCutover(error: unknown) {
  return error instanceof RetainerApiError && error.code === 'routine_manual_cutover';
}

export function ManualCutoverNotice() {
  const { session } = useWorkspace();
  return (
    <Notice>
      {session.jobsAvailable ? (
        <Link className="underline" to="/jobs">
          Start new work in Jobs
        </Link>
      ) : (
        'New manual work in this workspace starts in Jobs.'
      )}
    </Notice>
  );
}
