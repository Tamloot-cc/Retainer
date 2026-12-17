import { Notice, Stack } from '@retainer/web-ui';

export const Kinds = () => (
  <div className="max-w-md">
    <Stack>
      <Notice>Values you set outrank values an agent writes.</Notice>
      <Notice warning>Changing the type alters 240 existing records.</Notice>
      <Notice error onDismiss={() => {}}>
        Couldn’t save. Check your connection and try again.
      </Notice>
    </Stack>
  </div>
);
