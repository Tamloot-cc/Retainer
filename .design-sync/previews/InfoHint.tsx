import { InfoHint } from '@retainer/web-ui';

export const BesideALabel = () => (
  <div className="flex items-center gap-1 text-sm font-medium">
    Facts
    <InfoHint label="Facts">Things learned about this record that don’t fit a field.</InfoHint>
  </div>
);
