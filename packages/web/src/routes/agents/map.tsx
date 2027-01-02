import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentDetail } from '@retainer/shared';
import { isolate } from '../../locales/format.js';
import { RunMap } from '../../ui/run-map.js';
import { channelIcons, channelNames } from '../automations/channel.js';
import { stopsWhenText } from '../jobs/plain.js';
import { type AgentSection, useAgentChannels, useAgentWords } from './state.js';
import { agentTriggerText, channelDoes, daysText } from './words.js';

/** Starts named before "And N more". */
const FIRST_STARTS = 3;

/** How the agent works at a glance: what starts it, how it reaches people, when it ends. */
export function AgentMap({
  agent,
  onOpen,
}: {
  agent: AgentDetail;
  onOpen: (section: AgentSection) => void;
}) {
  const { t, i18n } = useLingui();
  const { definition, triggers } = agent;
  const { loaded, objects } = useAgentWords();
  const channels = useAgentChannels(agent);
  // Setup says why, when the words could not be read.
  if (!definition || !loaded) return null;
  const button = definition.recordAction;
  const starts = [
    ...new Set([
      ...triggers.map((trigger) => agentTriggerText(trigger, objects, i18n).title),
      ...(button ? [t`Someone presses “${isolate(button.label)}”`] : []),
    ]),
  ];
  const more = starts.length - FIRST_STARTS;
  const stop = definition.stop && stopsWhenText({ stopWhen: definition.stop }, objects, i18n);
  const missing = {
    email: t`Its mailbox is missing`,
    whatsapp: t`Its number is missing`,
    phone: t`Its number is missing`,
  };
  return (
    <RunMap
      label={t`How it works`}
      starts={{
        label: t`Starts when`,
        titles: starts.length ? starts.slice(0, FIRST_STARTS) : [t`Someone gives it a task`],
        text: more > 0 ? t`And ${more} more` : null,
        onOpen: () => onOpen('starts'),
      }}
      reaches={t`Reaches people by`}
      channels={channels.map(({ kind, address }) => ({
        key: kind,
        icon: channelIcons[kind],
        name: i18n._(channelNames[kind]),
        address: address ?? missing[kind],
        missing: !address,
        does: channelDoes(definition, kind, i18n),
        onOpen: () => onOpen(kind),
      }))}
      nobody={<Trans>It contacts nobody</Trans>}
      ends={{
        label: t`Ends when`,
        titles: [t`Its work is done`, ...(stop ? [stop] : [])],
        text: t`After ${daysText(definition.limits.days, i18n)} at the latest`,
        onOpen: () => onOpen('starts'),
      }}
    />
  );
}
