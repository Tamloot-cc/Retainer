import { Icons, NavItem, NavList, Panel, SplitView } from '@retainer/web-ui';

export const Settings = () => (
  <SplitView
    nav={
      <NavList label="Settings">
        <NavItem icon={Icons.Users} label="Members" active onSelect={() => {}} />
        <NavItem icon={Icons.Database} label="Objects" onSelect={() => {}} />
        <NavItem icon={Icons.Lock} label="Access" onSelect={() => {}} />
      </NavList>
    }
  >
    <Panel title="Members">
      <div className="text-sm">4 people can use this workspace.</div>
    </Panel>
  </SplitView>
);
