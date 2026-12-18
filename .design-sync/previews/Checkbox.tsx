import { Checkbox, Stack } from '@retainer/web-ui';

export const Plain = () => (
  <Stack>
    <Checkbox label="Follow up this week" defaultChecked />
    <Checkbox label="Send the recording" />
    <Checkbox label="Archived records" disabled />
  </Stack>
);

export const Card = () => (
  <div className="max-w-sm">
    <Checkbox
      variant="card"
      label="Keep transcripts"
      description="Stored with the event and searchable."
      defaultChecked
    />
  </div>
);
