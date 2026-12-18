import { Badge } from '@retainer/web-ui';

export const Tones = () => (
  <div className="flex flex-wrap items-center gap-2">
    <Badge>Draft</Badge>
    <Badge tone="pending">Needs review</Badge>
    <Badge tone="success">Applied</Badge>
    <Badge tone="error">Rejected</Badge>
  </div>
);
