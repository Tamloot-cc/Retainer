import { msg } from '@lingui/core/macro';
import { RetainerApiError, RetainerNetworkError, waitForRetry } from '@retainer/sdk';
import type { QueryFunctionContext } from '@tanstack/react-query';

export { RetainerNetworkError as NetworkError };

export function isTransientReadError(error: unknown) {
  return (
    error instanceof RetainerNetworkError ||
    (error instanceof RetainerApiError &&
      (error.status >= 500 || [408, 429].includes(error.status)))
  );
}

// The app cannot open without its startup reads, so a brief failure of one is
// tried again before it shows.
const RETRY_DELAYS_MS = [300, 1000];

/** For a startup read that is a query. */
export const startupRetry = {
  retry: (failures: number, error: Error) =>
    failures < RETRY_DELAYS_MS.length && isTransientReadError(error),
  retryDelay: (failures: number) => RETRY_DELAYS_MS[failures] ?? 0,
};

/** For a startup read that is not. */
export async function retryRead<T>(
  read: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await read(signal);
    } catch (error) {
      if (!isTransientReadError(error)) throw error;
      await waitForRetry(delay, signal);
    }
  }
  return read(signal);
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

/** A query function that keeps stale data on transient read failures. */
export function staleRead<T>(read: (context: QueryFunctionContext) => Promise<T>) {
  return (context: QueryFunctionContext) => readWithStaleData(context, () => read(context));
}

/** The read failures a person can be told about, or null for any other. */
function readFailure(error: Error) {
  if (!(error instanceof RetainerApiError)) return null;
  if (error.status === 401) return 'signIn';
  if (error.status === 403) return 'forbidden';
  if (error.code === 'record_deleted') return 'deleted';
  return [404, 410].includes(error.status) ? 'gone' : null;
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
  unknown: msg`Something went wrong.`,
};

/** Stable read failures receive actionable text in the UI language. */
export function readErrorMessage(error: Error) {
  if (error instanceof RetainerNetworkError)
    return msg`Couldn’t reach Retainer. Check your connection.`;
  if (error instanceof RetainerApiError && [400, 422].includes(error.status))
    return msg`Check the fields or filters and try again.`;
  return READ_MESSAGE[readFailure(error) ?? 'unknown'];
}
