import { SelectMenu } from '@retainer/web-ui';
import { useEffect, useRef } from 'react';

const stages = [
  { value: 'lead', label: 'Lead' },
  { value: 'proposal', label: 'Proposal' },
  { value: 'won', label: 'Won' },
  { value: 'lost', label: 'Lost' },
];

export const Open = () => {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector('button')?.click(), []);
  return (
    <div ref={box} className="w-56">
      <SelectMenu label="Stage" options={stages} value="proposal" onChange={() => {}} fill />
    </div>
  );
};
