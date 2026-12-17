import { Button, Empty } from '@retainer/web-ui';

export const WithAction = () => (
  <Empty
    title="No tasks yet"
    description="Tasks someone commits to in a meeting show up here."
    action={<Button variant="primary">New task</Button>}
  />
);

export const Quiet = () => <Empty quiet title="No files on this record" />;
