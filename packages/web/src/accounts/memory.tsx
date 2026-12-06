import type { ProfileAlias } from '@retainer/shared';
import { canMutate, useWorkspace } from '../api/client.js';
import { FactsPanel, type FactsWords } from '../routes/records/record-memory.js';
import { Stack } from '../ui/index.js';
import { SettingsSection } from '../ui/settings-section.js';

/**
 * Settings → Memory (personal memory spec 4.8): what agents remember about
 * the workspace and about the signed-in person. People review and remove
 * facts here; agents write them.
 */
export function MemoryTab() {
  const { session } = useWorkspace();
  return (
    <Stack>
      <SettingsSection
        title="About this workspace"
        description="Shared with workspace members and their agents."
      >
        <FactsPanel
          recordId="workspace"
          canRetract={canMutate(session)}
          words={words('workspace')}
          compactEmpty
        />
      </SettingsSection>
      {session.person ? (
        <SettingsSection title="About you" description="Visible only to you and your agents.">
          <FactsPanel recordId="me" canRetract words={words('me')} compactEmpty />
        </SettingsSection>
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
