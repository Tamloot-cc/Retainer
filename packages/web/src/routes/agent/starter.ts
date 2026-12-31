import type { I18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import type { SchemaDescription, Session } from '@retainer/shared';
import { englishI18n } from '../../locales/i18n.js';
import { objectByName } from '../state.js';
import { type ChatsSearch, canStart, newWorkKind } from './chats-search.js';
import type { SkillSelection } from './skills.js';

export type Starter = {
  /** The steps in the feature's words, three lines at most. */
  about: string;
  skill: SkillSelection;
};

/**
 * The starter a `/chat` search asks for, or null for the plain index. Checked
 * here, not only where the entry is shown, so a bookmarked link never offers
 * what the person or the server cannot use.
 */
export function chatStarter(
  search: ChatsSearch,
  session: Session,
  schema: Pick<SchemaDescription, 'objects'>,
  staff = false,
  i18n: I18n = englishI18n(),
): Starter | null {
  const kind = search.new === 'automation' ? newWorkKind(session) : search.new;
  if (!kind || !canStart(kind, session)) return null;
  switch (kind) {
    case 'dashboard':
      return {
        about: staff
          ? t(
              i18n,
            )`Describe it and the agent drafts it with your real numbers. Save the dashboard to share it with the workspace.`
          : t(
              i18n,
            )`Describe it and the agent drafts it with your real numbers. Save the dashboard to keep it. Only you see it until you share it.`,
        skill: { kind: 'dashboard' },
      };
    case 'view': {
      const object = objectByName(schema, search.object);
      if (!object) return null;
      const plural = object.labelPlural;
      return {
        about: staff
          ? t(
              i18n,
            )`Describe the ${plural} you want to see, and how to sort or group them. Save the view to share it with the workspace.`
          : t(
              i18n,
            )`Describe the ${plural} you want to see, and how to sort or group them. Save the view to keep it. Only you see it until you share it.`,
        skill: { kind: 'view', object: { name: object.nameSingular, label: plural } },
      };
    }
    case 'page':
      return {
        about: t(
          i18n,
        )`Say what the page is for and who will see it. The agent makes it, and you get a link to share.`,
        skill: { kind: 'page' },
      };
    case 'agent':
      return {
        about: t(
          i18n,
        )`Say what it should do and when. It is built and tested in the chat, and does nothing until it is turned on.`,
        skill: { kind: 'agent' },
      };
    case 'automation':
      return {
        about: t(
          i18n,
        )`Say what should happen and when. It can go live as soon as its checks pass, and you can undo that.`,
        skill: { kind: 'automation' },
      };
  }
}
