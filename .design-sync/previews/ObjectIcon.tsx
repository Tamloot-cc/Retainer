import { ObjectIcon } from '@retainer/web-ui';

export const Objects = () => (
  <div className="flex flex-col gap-2 text-sm capitalize">
    {['person', 'company', 'task', 'deal'].map((name) => (
      <div key={name} className="flex items-center gap-2">
        <ObjectIcon name={name} />
        {name}
      </div>
    ))}
  </div>
);
