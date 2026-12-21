import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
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
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  return (
    <Stack>
      <SettingsSection
        title={t`About this workspace`}
        description={t`Shared with workspace members and their agents.`}
      >
        <FactsPanel
          recordId="workspace"
          canRetract={canMutate(session)}
          words={words(i18n, 'workspace')}
        />
      </SettingsSection>
      {session.person ? (
        <SettingsSection title={t`About you`} description={t`Visible only to you and your agents.`}>
          <FactsPanel recordId="me" canRetract words={words(i18n, 'me')} />
        </SettingsSection>
      ) : null}
    </Stack>
  );
}

const words = (i18n: I18n, profile: ProfileAlias): FactsWords => ({
  list: profile === 'me' ? i18n._(msg`About you`) : i18n._(msg`About this workspace`),
  empty:
    profile === 'me'
      ? i18n._(msg`Agents that work for you add what they learn about you here.`)
      : i18n._(msg`Agents add what they learn about this team here.`),
  retract: i18n._(msg`Remove`),
  confirm: {
    title: i18n._(msg`Remove this?`),
    description: i18n._(msg`Agents stop seeing it at once.`),
  },
  done: i18n._(msg`Removed.`),
});
