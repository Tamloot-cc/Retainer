import { Link } from '@tanstack/react-router';
import { useWorkspace } from '../../api/client.js';
import { Notice } from '../../ui/index.js';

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
