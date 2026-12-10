import { RetainerApiError } from '@retainer/sdk';
import type { JobState } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { jobObjects } from './plain.js';

export const jobsKey = (workspace: string) => [workspace, 'jobs'] as const;

/** A read the caller may not make: counts and checks are for an admin or the plan's owner. */
export const notAllowed = (error: unknown) =>
  error instanceof RetainerApiError && (error.status === 403 || error.status === 404);

export const liveStates = ['running', 'waiting', 'needs_you', 'stuck'] as const;
export const isLiveState = (state: JobState) => (liveStates as readonly string[]).includes(state);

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
