import { RetainerApiError } from '@retainer/sdk';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { jobObjects } from './plain.js';

export const jobsKey = (workspace: string) => [workspace, 'jobs'] as const;

/** A decision changes the draft's Jobs data and the Automations that show it. */
export function useRefreshJobs() {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const workspace = session.workspace.id;
  return useCallback(
    () =>
      Promise.all([
        client.invalidateQueries({ queryKey: jobsKey(workspace) }),
        client.invalidateQueries({ queryKey: [workspace, 'automations'] }),
      ]),
    [client, workspace],
  );
}

/** A read the caller may not make: counts and checks are for an admin or the plan's owner. */
export const notAllowed = (error: unknown) =>
  error instanceof RetainerApiError && (error.status === 403 || error.status === 404);

/** The objects and tools a plan can name, for saying its triggers and actions in words. */
export function useJobWords(enabled = true) {
  const { session, schema } = useWorkspace();
  const capabilities = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'capabilities'],
    queryFn: ({ signal }) => api.jobCapabilities(signal),
    enabled,
    staleTime: 60_000,
  });
  const data = capabilities.data;
  return useMemo(
    () => ({ objects: jobObjects(data, schema), tools: data?.tools ?? [] }),
    [data, schema],
  );
}
