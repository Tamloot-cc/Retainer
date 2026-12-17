import { Input, Stack } from '@retainer/web-ui';

export const States = () => (
  <div className="max-w-sm">
    <Stack>
      <Input aria-label="Company" defaultValue="Halcyon Health" />
      <Input aria-label="Website" placeholder="https://" />
      <Input aria-label="Workspace" defaultValue="Sales" disabled />
    </Stack>
  </div>
);
