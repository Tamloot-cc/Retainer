import { Muted, Panel } from '@retainer/web-ui';

export const Titled = () => (
  <div className="max-w-md">
    <Panel title="Next meeting">
      <div className="text-sm font-medium">Pilot kickoff with Halcyon Health</div>
      <Muted small>Thursday, 10:00 · 45 minutes</Muted>
    </Panel>
  </div>
);
