import { Stack, Switch } from '@retainer/web-ui';

export const Settings = () => (
  <div className="max-w-sm">
    <Stack>
      <Switch variant="card" label="Record calls" defaultChecked />
      <Switch variant="card" label="Email me a daily summary" />
      <Switch variant="card" label="Single sign-on" description="Set by your admin." disabled />
    </Stack>
  </div>
);
