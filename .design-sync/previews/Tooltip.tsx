import { Tooltip } from '@retainer/web-ui';
import { useEffect, useRef } from 'react';

export const OnAValue = () => {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector<HTMLElement>('[role="button"]')?.click(), []);
  return (
    <div ref={box} className="p-4 text-sm">
      <Tooltip content="Set by Priya Raman from a call on Dec 3.">
        <span className="underline">$48,000</span>
      </Tooltip>
    </div>
  );
};
