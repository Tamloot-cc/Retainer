import { Radio, Stack } from '@retainer/web-ui';

export const Options = () => (
  <div className="max-w-sm">
    <Stack>
      <Radio
        name="access"
        variant="option"
        label="Whole workspace"
        description="Every member can read and edit."
        defaultChecked
      />
      <Radio
        name="access"
        variant="option"
        label="Only me"
        description="Hidden from other members."
      />
    </Stack>
  </div>
);
