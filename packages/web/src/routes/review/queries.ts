import type { SchemaChangeStatus } from '@retainer/shared';
import { queryOptions } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';

/** Items Home shows from each review source before someone asks for more. */
export const PREVIEW_LIMIT = 5;

/** The first items of every review source. Home's badge and its list share this read. */
export const reviewPreviewQuery = (workspace: string) =>
  queryOptions({
    queryKey: [workspace, 'review', 'all', undefined],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.review({ limit: PREVIEW_LIMIT, signal: context.signal }),
      ),
  });

/** One page of schema changes; equal pages share a read wherever they are shown. */
export const schemaChangesQuery = (
  workspace: string,
  status?: SchemaChangeStatus,
  cursor?: string,
  limit = 50,
) =>
  queryOptions({
    queryKey: [workspace, 'schemaChanges', status ?? 'all', cursor, limit],
    queryFn: ({ signal }) => api.schemaChanges({ status, cursor, limit, signal }),
  });
