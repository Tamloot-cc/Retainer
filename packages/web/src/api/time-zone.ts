import { useQuery } from '@tanstack/react-query';
import { api, useWorkspace } from './client.js';

export const timeZoneKey = (workspace: string) => [workspace, 'time-zone'] as const;

/** The workspace's time zone, which Settings changes. */
export function useTimeZone({ enabled = true } = {}) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: timeZoneKey(session.workspace.id),
    queryFn: ({ signal }) => api.workspaceTimeZone(signal),
    select: (settings) => settings.timeZone,
    staleTime: 5 * 60_000,
    enabled,
  });
}
