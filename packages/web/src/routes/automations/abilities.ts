import { t } from '@lingui/core/macro';
import type {
  AgentCapability,
  AutomationChannel,
  CapabilityLimit,
  JobGrantCeiling,
  VoiceAgentDefinition,
} from '@retainer/shared';
import { englishI18n } from '../../locales/i18n.js';
import type { JobObjects, messageLines } from '../jobs/plain.js';
import { actionSentences } from '../voice-agents/words.js';

/** An object as an agent's actions name it, with the workspace's words for it. */
export type NamedObject = {
  id: string;
  name: string;
  one: string;
  many: string;
  fields: { id: string; label: string }[];
};

/** One thing it can do, and where: in a chat, on a call, or in its work between them. */
export type Ability = {
  key: string;
  label: string;
  where: AbilityPlace[];
  /** Why the agent lacks it somewhere it works. */
  limits: CapabilityLimit[];
};
export type AbilityPlace = AutomationChannel | 'work';

/**
 * What an automation can do, one row each, from what its agent may do while it
 * talks and what its plan may do between conversations. The same thing in both
 * is one row. The server says where each capability works.
 */
export function abilities(
  {
    definition,
    capabilities,
    grant,
    objects,
    jobObjects,
    tools,
  }: {
    definition: Pick<VoiceAgentDefinition, 'actions'>;
    capabilities: AgentCapability[];
    grant: JobGrantCeiling | undefined;
    objects: NamedObject[];
    jobObjects: JobObjects;
    tools: Parameters<typeof messageLines>[1];
  },
  i18n = englishI18n(),
): Ability[] {
  const rows = new Map<string, Ability>();
  const add = (
    key: string,
    label: string,
    where: Ability['where'],
    limits: CapabilityLimit[] = [],
  ) => {
    const row = rows.get(key);
    rows.set(key, {
      key,
      label,
      where: [...new Set([...(row?.where ?? []), ...where])],
      limits: [...new Set([...(row?.limits ?? []), ...limits])],
    });
  };
  const words = {
    read: (many: string) => t(i18n)`Read ${many.toLowerCase()}`,
    update: (many: string) => t(i18n)`Update ${many.toLowerCase()}`,
    create: (many: string) => t(i18n)`Add ${many.toLowerCase()}`,
    remember: (many: string) => t(i18n)`Save facts about ${many.toLowerCase()}`,
  };
  const role = (value: string | null | undefined) =>
    value === 'calendar_book'
      ? t(i18n)`Book in the calendar`
      : value === 'calendar_move'
        ? t(i18n)`Move calendar bookings`
        : value === 'calendar_cancel'
          ? t(i18n)`Cancel calendar bookings`
          : null;
  const toolOf = (operation: string, registrationId?: string) =>
    tools?.find(
      (tool) =>
        tool.operation === operation &&
        (registrationId === undefined || tool.registrationId === registrationId),
    );
  for (const action of definition.actions) {
    if (action.kind === 'end') continue;
    const places = capabilities.find(({ name }) => name === action.name)?.where ?? [];
    const where = places.flatMap(({ place, available }): AbilityPlace[] =>
      available ? [place === 'assignments' ? 'work' : place] : [],
    );
    const limits = places.flatMap(({ reason }) => reason ?? []);
    const sentence = (actionSentences([action])[0] ?? action.name).replace(/\.$/, '');
    if (
      action.kind === 'read' ||
      action.kind === 'list' ||
      action.kind === 'update' ||
      action.kind === 'create' ||
      action.kind === 'remember'
    ) {
      const kind = action.kind === 'list' ? 'read' : action.kind;
      const object = objects.find(({ id }) => id === action.object);
      if (object) add(`${kind}:${object.name}`, words[kind](object.many), where, limits);
      else add(`action:${action.name}`, sentence, where, limits);
    } else if (action.kind === 'find_times') add('times', t(i18n)`Find free times`, where, limits);
    else if (action.kind === 'conversations')
      add('conversations', t(i18n)`Read past conversations`, where, limits);
    else if (action.kind === 'web_search')
      add('web_search', t(i18n)`Search the web`, where, limits);
    else if (action.kind === 'page_link')
      add('pages', t(i18n)`Make a personal page link`, where, limits);
    else add(`action:${action.name}`, sentence, where, limits);
  }
  for (const { operation, objectTypeId } of grant?.records ?? []) {
    const view = jobObjects.get(objectTypeId)?.view;
    if (!view) continue;
    const add1 = (kind: keyof typeof words) =>
      add(`${kind}:${view.nameSingular}`, words[kind](view.labelPlural), ['work']);
    if (operation === 'records.get' || operation === 'records.query') add1('read');
    else if (operation === 'records.patch') add1('update');
    else if (operation === 'records.remember') add1('remember');
    else if (operation === 'records.upsert') {
      add1('create');
      add1('update');
    }
  }
  if (grant?.calendar) add('times', t(i18n)`Find free times`, ['work']);
  for (const tool of grant?.tools ?? []) {
    if (tool.role === 'email_send') continue;
    const label = role(tool.role) ?? toolOf(tool.operation, tool.registrationId)?.label;
    add(
      `tool:${tool.role ?? `${tool.registrationId}:${tool.operation}`}`,
      label ?? tool.operation.replaceAll('_', ' '),
      ['work'],
    );
  }
  if (grant?.pages) add('pages', t(i18n)`Make a personal page link`, ['work']);
  return [...rows.values()];
}

/** What to say beside something the agent cannot do everywhere it works, or null. */
export function abilityNote(
  { where, limits }: Ability,
  /** Each place this agent works, with the words for it. */
  places: readonly { place: AbilityPlace; label: string }[],
  i18n = englishI18n(),
) {
  const missing = places.filter(({ place }) => !where.includes(place));
  if (!missing.length) return null;
  const only = places.filter(({ place }) => where.includes(place)).map(({ label }) => label);
  if (!only.length) {
    if (limits.includes('no_whatsapp_number')) return t(i18n)`Needs a WhatsApp number`;
    if (limits.includes('whatsapp_off')) return t(i18n)`WhatsApp is turned off`;
    if (limits.includes('pages_unavailable')) return t(i18n)`Needs Pages, which is not set up here`;
    return t(i18n)`Not available now`;
  }
  if (
    missing.every(({ place }) => place === 'work') &&
    (limits.includes('contact_details') || limits.includes('new_person'))
  )
    return t(i18n)`Only in a live conversation`;
  if (where.length === 1 && where[0] === 'work') return t(i18n)`Only between conversations`;
  const list = new Intl.ListFormat(i18n.locale, { type: 'conjunction' }).format(only);
  return t(i18n)`Only: ${list}`;
}
