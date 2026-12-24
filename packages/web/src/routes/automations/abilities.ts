import { t } from '@lingui/core/macro';
import type { AutomationChannel, JobGrantCeiling, VoiceAgentDefinition } from '@retainer/shared';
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
export type Ability = { key: string; label: string; where: (AutomationChannel | 'work')[] };

/**
 * What an automation can do, one row each, from what its agent may do while it
 * talks and what its plan may do between conversations. The same thing in both
 * is one row.
 */
export function abilities(
  {
    definition,
    grant,
    objects,
    jobObjects,
    tools,
  }: {
    definition: Pick<VoiceAgentDefinition, 'actions'>;
    grant: JobGrantCeiling | undefined;
    objects: NamedObject[];
    jobObjects: JobObjects;
    tools: Parameters<typeof messageLines>[1];
  },
  i18n = englishI18n(),
): Ability[] {
  const rows = new Map<string, Ability>();
  const add = (key: string, label: string, where: Ability['where']) => {
    const row = rows.get(key);
    if (row) row.where = [...new Set([...row.where, ...where])];
    else rows.set(key, { key, label, where });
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
    const where = action.channels.map(
      (kind): AutomationChannel => (kind === 'voice' ? 'phone' : 'whatsapp'),
    );
    const sentence = (actionSentences([action])[0] ?? action.name).replace(/\.$/, '');
    if (action.kind === 'read' || action.kind === 'update' || action.kind === 'create') {
      const object = objects.find(({ id }) => id === action.object);
      if (object) add(`${action.kind}:${object.name}`, words[action.kind](object.many), where);
      else add(`action:${action.name}`, sentence, where);
    } else if (action.kind === 'find_times') add('times', t(i18n)`Find free times`, where);
    else add(`action:${action.name}`, sentence, where);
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
  if (grant?.pages) add('pages', t(i18n)`Send a personal page link`, ['work']);
  return [...rows.values()];
}
