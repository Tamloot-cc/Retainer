import { useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { AutomationChangeInput, JobPlanVersion } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import {
  focusWords,
  jobObjects,
  planFocus,
  sendNoun,
  type VersionRow,
  versionRows,
} from './plain.js';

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

/** Asks for a change to a plan as it is now. It applies at once, or waits for a decision. */
export async function requestPlanChange(
  planId: string,
  action: AutomationChangeInput['action'],
  component: AutomationChangeInput['component'] = { kind: 'plan' },
) {
  const target = { kind: 'plan', id: planId } as const;
  const { revision } = await api.getAutomation(target);
  return api.requestAutomationChange({
    target,
    component,
    action,
    expectedRevision: revision,
    idempotencyKey: crypto.randomUUID(),
  });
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
    () => ({
      objects: jobObjects(data, schema),
      tools: data?.tools ?? [],
      timeZone: data?.timeZone,
    }),
    [data, schema],
  );
}

/**
 * One version of a plan in plain rows, for a card or dialog that starts it.
 * `who` is whoever a start acts for, with the accounts it uses.
 */
export function useVersionWords(
  version: JobPlanVersion | undefined,
  who?: { member: string; accounts: readonly string[] },
) {
  const { i18n } = useLingui();
  const { objects, tools } = useJobWords();
  const focus = focusWords(objects, planFocus(version, [], objects), i18n);
  const rows = version ? versionRows(version, { objects, tools, focus, ...who }, i18n) : [];
  const lines = (...keys: VersionRow['key'][]) =>
    rows.filter(({ key }) => keys.includes(key)).flatMap((row) => row.lines);
  const grant = version?.grantCeiling;
  const send = grant ? sendNoun(grant) : null;
  return {
    focus,
    rows,
    send,
    /** What it may do, a sentence each. */
    abilities: [
      ...lines('records'),
      ...(send ? lines('messages') : []),
      ...lines('calendar', 'uses'),
    ],
  };
}
