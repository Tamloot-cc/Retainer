import type { ProfileAlias } from '@retainer/shared';
import { canMutate, useWorkspace } from '../api/client.js';
import { FactsPanel, type FactsWords } from '../routes/records/record-memory.js';
import { Muted, Panel, Stack } from '../ui/index.js';

/**
 * Settings → Memory (personal memory spec 4.8): what agents remember about
 * the workspace and about the signed-in person. People review and remove
 * facts here; agents write them.
 */
export function MemoryTab() {
  const { session } = useWorkspace();
  return (
    <Stack>
      <Panel title="About this workspace">
        <Stack>
          <Muted small>
            What agents learned about how this team works: how you sell, who decides what, the words
            you use. Everyone here and their agents see it.
          </Muted>
          <FactsPanel
            recordId="workspace"
            canRetract={canMutate(session)}
            words={words('workspace')}
          />
        </Stack>
      </Panel>
      {session.person ? (
        <Panel title="About you">
          <Stack>
            <Muted small>
              What your agents learned about you, such as how you like to work. Only you and the
              agents that work for you see it.
            </Muted>
            <FactsPanel recordId="me" canRetract words={words('me')} />
          </Stack>
        </Panel>
      ) : null}
    </Stack>
  );
}

const words = (profile: ProfileAlias): FactsWords => ({
  list: profile === 'me' ? 'About you' : 'About this workspace',
  empty: {
    title: 'Nothing yet',
    description:
      profile === 'me'
        ? 'Agents that work for you add what they learn about you here.'
        : 'Agents add what they learn about this team here.',
  },
  retract: 'Remove',
  confirm: { title: 'Remove this?', description: 'Agents stop seeing it at once.' },
  done: 'Removed.',
});
