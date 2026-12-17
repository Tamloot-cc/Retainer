import { ColorDot } from '@retainer/web-ui';

export const Calendars = () => (
  <div className="flex flex-col gap-2 text-sm">
    {(
      [
        ['teal', 'Sales'],
        ['coral', 'Support'],
        ['violet', 'Hiring'],
        ['amber', 'Travel'],
      ] as const
    ).map(([color, name]) => (
      <div key={name} className="flex items-center gap-2">
        <ColorDot color={color} />
        {name}
      </div>
    ))}
  </div>
);
