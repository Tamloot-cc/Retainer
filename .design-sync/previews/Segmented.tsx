import { Icons, Segmented } from '@retainer/web-ui';

export const Views = () => (
  <div className="w-64">
    <Segmented
      label="Layout"
      value="table"
      onChange={() => {}}
      options={[
        { value: 'table', label: 'Table', icon: <Icons.Table size={12} /> },
        { value: 'board', label: 'Board', icon: <Icons.Workflow size={12} /> },
        { value: 'calendar', label: 'Calendar', icon: <Icons.Calendar size={12} /> },
      ]}
    />
  </div>
);
