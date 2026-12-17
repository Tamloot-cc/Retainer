import { Tabs } from '@retainer/web-ui';

export const RecordTabs = () => (
  <Tabs
    value="activity"
    onChange={() => {}}
    items={[
      { value: 'activity', label: 'Activity', count: 12 },
      { value: 'facts', label: 'Facts', count: 4 },
      { value: 'files', label: 'Files' },
      { value: 'history', label: 'History' },
    ]}
  />
);
