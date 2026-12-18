import { Button, SettingsSection, Switch } from '@retainer/web-ui';

export const Recording = () => (
  <div className="max-w-lg">
    <SettingsSection
      title="Recording"
      description="What happens to calls this workspace records."
      actions={
        <div>
          <Button size="small">Manage</Button>
        </div>
      }
    >
      <Switch variant="card" label="Write notes after each call" defaultChecked />
    </SettingsSection>
  </div>
);
