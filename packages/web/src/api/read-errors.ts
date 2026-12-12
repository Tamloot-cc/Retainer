import { RetainerApiError } from '@retainer/sdk';

export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('Couldn’t reach Retainer. Check your connection.', { cause });
    this.name = 'NetworkError';
  }
}

export function isTransientReadError(error: unknown) {
  return (
    error instanceof NetworkError || (error instanceof RetainerApiError && error.status >= 500)
  );
}

export function readErrorDetail(error: Error) {
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return 'Sign in to continue.';
    if (error.status === 403) return 'You don’t have access to this information.';
    if (error.code === 'record_deleted') return 'This record was deleted.';
    if ([404, 410].includes(error.status))
      return 'It may have been removed or is no longer available to you.';
  }
  return error.message;
}

export function canRetryRead(error: Error) {
  return (
    !(error instanceof RetainerApiError) ||
    (![401, 403, 404, 410].includes(error.status) && error.code !== 'record_deleted')
  );
}
