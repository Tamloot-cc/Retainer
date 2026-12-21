import type { I18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import type { SchemaDescription, Session } from '@retainer/shared';
import { createUiI18n } from '../../locales/i18n.js';
import { objectByName } from '../state.js';
import { type ChatsSearch, canStart } from './chats-search.js';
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
  i18n: I18n = createUiI18n(),
): Starter | null {
  const kind = search.new;
  if (!kind || !canStart(kind, session)) return null;
  switch (kind) {
    case 'dashboard':
      return {
        about: staff
          ? t(
              i18n,
            )`Describe a dashboard and the agent drafts it from your workspace’s data. You see it live here, with real numbers. Pin it to share it with the workspace.`
          : t(
              i18n,
            )`Describe a dashboard and the agent drafts it from your workspace’s data. You see it live here, with real numbers. Pin it to keep it; only you see it until you share it.`,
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
            )`Describe a view of ${plural} and the agent drafts it: which records, how they are sorted and grouped. You see the first rows here and can open it on the page. Save it to share it with the workspace.`
          : t(
              i18n,
            )`Describe a view of ${plural} and the agent drafts it: which records, how they are sorted and grouped. You see the first rows here and can open it on the page. Save it to keep it; only you see it until you share it.`,
        skill: { kind: 'view', object: { name: object.nameSingular, label: plural } },
      };
    }
    case 'automation':
      return {
        about: t(
          i18n,
        )`Describe what should happen and when. You’ll review the details before it goes live.`,
        skill: { kind: 'automation' },
      };
  }
}
