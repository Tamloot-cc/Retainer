import { Icons, NavItem, NavList } from '@retainer/web-ui';

export const Sidebar = () => (
  <div className="w-56">
    <NavList label="Objects">
      <NavItem
        icon={Icons.User}
        label="People"
        meta={148}
        color="teal"
        active
        onSelect={() => {}}
      />
      <NavItem icon={Icons.Building2} label="Companies" meta={52} onSelect={() => {}} />
      <NavItem icon={Icons.ListChecks} label="Tasks" meta={9} onSelect={() => {}} />
      <NavItem icon={Icons.Calendar} label="Meetings" onSelect={() => {}} />
    </NavList>
  </div>
);
