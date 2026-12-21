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

/** A query function that keeps stale data (`readWithStaleData`) only in the language preview. */
export function staleReadInPreview<T>(
  preview: boolean,
  read: (context: QueryFunctionContext) => Promise<T>,
) {
  return (context: QueryFunctionContext) =>
    preview ? readWithStaleData(context, () => read(context)) : read(context);
}

/** The read failures a person can be told about, or null for any other. */
function readFailure(error: Error) {
  if (!(error instanceof RetainerApiError)) return null;
  if (error.status === 401) return 'signIn';
  if (error.status === 403) return 'forbidden';
  if (error.code === 'record_deleted') return 'deleted';
  return [404, 410].includes(error.status) ? 'gone' : null;
}

const READ_DETAIL = {
  signIn: 'Sign in to continue.',
  forbidden: 'You don’t have access to this information.',
  deleted: 'This record was deleted.',
  gone: 'It may have been removed or is no longer available to you.',
};

export function readErrorDetail(error: Error) {
  const failure = readFailure(error);
  return failure ? READ_DETAIL[failure] : error.message;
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
  return READ_MESSAGE[readFailure(error) ?? 'unknown'];
}
