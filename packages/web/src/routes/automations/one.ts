import {
  type AutomationChannel,
  type AutomationOverview,
  automationChannel,
} from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';

/** One automation whole, by its agent's ID or its plan's. A passing read error keeps the last answer. */
export function useAutomationOverview(id: string) {
  const { session } = useWorkspace();
  const query = useQuery({
    // Under both keys' prefix: a change to its jobs or its setup reads it again.
    queryKey: [session.workspace.id, 'automations', 'one', id],
    queryFn: (context) =>
      readWithStaleData(context, () => api.automationOverview(id, context.signal)),
  });
  return {
    query,
    overview: !query.error || isTransientReadError(query.error) ? query.data : undefined,
  };
}

/** How its changes are addressed: the agent when it has one, else its plan. */
export const automationTarget = ({ agentId, id }: AutomationOverview) => ({
  kind: agentId ? ('voice_agent' as const) : ('plan' as const),
  id,
});

const sections = [
  'goal',
  'starts',
  'may',
  'limits',
  'email',
  'whatsapp',
  'phone',
  'changes',
] as const;
export type SetupSection = (typeof sections)[number];

export type AutomationSearch = {
  tab?: 'people' | 'conversations' | 'setup';
  /** Which part of Setup. */
  section?: SetupSection;
  show?: 'ended';
  channel?: AutomationChannel;
};

export function validateAutomationSearch(raw: Record<string, unknown>): AutomationSearch {
  const one = <T extends string>(value: unknown, allowed: readonly T[]) =>
    allowed.find((entry) => entry === value);
  const tab = one(raw.tab, ['people', 'conversations', 'setup'] as const);
  const section = one(raw.section, sections);
  const channel = one(raw.channel, automationChannel.options);
  return {
    ...(tab && { tab }),
    ...(section && { section }),
    ...(raw.show === 'ended' && { show: 'ended' as const }),
    ...(channel && { channel }),
  };
}
