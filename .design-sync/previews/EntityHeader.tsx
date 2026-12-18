import { Button, EntityHeader, Icons } from '@retainer/web-ui';

export const Company = () => (
  <EntityHeader
    icon={Icons.Building2}
    color="forest"
    title="Northwind Labs"
    meta={
      <>
        <span>Company</span>
        <span>·</span>
        <span>12 people</span>
      </>
    }
    description="Lab scheduling software for research hospitals."
    actions={<Button>Edit</Button>}
  />
);
