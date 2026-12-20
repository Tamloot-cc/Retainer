import { msg } from '@lingui/core/macro';
import { RetainerApiError, RetainerNetworkError } from '@retainer/sdk';
import type { QueryFunctionContext } from '@tanstack/react-query';

export { RetainerNetworkError as NetworkError };

export function isTransientReadError(error: unknown) {
  return (
    error instanceof RetainerNetworkError ||
    (error instanceof RetainerApiError &&
      (error.status >= 500 || [408, 429].includes(error.status)))
  );
}

/** A failed read may keep its snapshot only while the failure is transient. */
export async function readWithStaleData<T>(
  { client, queryKey, signal }: Pick<QueryFunctionContext, 'client' | 'queryKey' | 'signal'>,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!signal.aborted && !isTransientReadError(error)) {
      // Clear the result before the fetch publishes its error. A query with
      // no result cannot still report success to a mounted observer.
      client.getQueryCache().find({ queryKey, exact: true })?.setState({
        data: undefined,
        status: 'pending',
        error: null,
      });
    }
    throw error;
  }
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

const READ_MESSAGE = {
  signIn: msg`Sign in to continue.`,
  forbidden: msg`You don’t have access to this information.`,
  deleted: msg`This record was deleted.`,
  gone: msg`It may have been removed or is no longer available to you.`,
  unknown: msg`The request could not be completed.`,
};

/** Stable read failures receive actionable text in the UI language. */
export function readErrorMessage(error: Error) {
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return READ_MESSAGE.signIn;
    if (error.status === 403) return READ_MESSAGE.forbidden;
    if (error.code === 'record_deleted') return READ_MESSAGE.deleted;
    if ([404, 410].includes(error.status)) return READ_MESSAGE.gone;
  }
  return READ_MESSAGE.unknown;
}
