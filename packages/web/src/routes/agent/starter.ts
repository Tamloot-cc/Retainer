import type { SchemaDescription, Session } from '@retainer/shared';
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
): Starter | null {
  const kind = search.new === 'routine' && session.jobsAvailable ? 'job' : search.new;
  if (!kind || !canStart(kind, session)) return null;
  switch (kind) {
    case 'dashboard':
      return {
        about: `Describe a dashboard and the agent drafts it from your workspace’s data. You see it live here, with real numbers. ${staff ? 'Pin it to share it with the workspace.' : 'Pin it to keep it; only you see it until you share it.'}`,
        skill: { kind: 'dashboard' },
      };
    case 'view': {
      const object = objectByName(schema, search.object);
      if (!object) return null;
      const plural = object.labelPlural;
      return {
        about: `Describe a view of ${plural} and the agent drafts it: which records, how they are sorted and grouped. You see the first rows here and can open it on the page. ${staff ? 'Save it to share it with the workspace.' : 'Save it to keep it; only you see it until you share it.'}`,
        skill: { kind: 'view', object: { name: object.nameSingular, label: plural } },
      };
    }
    case 'customer_agent':
      return {
        about:
          'Describe what the agent should do for your customers. Try the draft in a test call or by typing, then propose it for an admin to publish.',
        skill: { kind: 'customer_agent' },
      };
    case 'job':
      return {
        about:
          'Describe the work and what should count as finished. Start a job once, or review a shared plan for work that should happen again.',
        skill: { kind: 'job' },
      };
    case 'routine':
      return {
        about:
          'Describe what should keep happening and the agent writes a routine and dry-runs it on recent records. You see what it would have done. Propose it to keep it; an admin approves it before anything runs.',
        skill: { kind: 'routine' },
      };
  }
}
