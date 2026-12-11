import type { CliApproval } from '@retainer/sdk';

/** Local timeout preserves the pending server result so a caller can resume polling. */
export function approvalExit(status: CliApproval['status'], timedOut: boolean) {
  if (status === 'approved' || status === 'used') return 0;
  if (status === 'denied' || status === 'ended') return 7;
  if (status === 'expired' || timedOut) return 5;
}
