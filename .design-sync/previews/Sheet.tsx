import { Button, Property, PropertyList, RecordAvatar, Sheet } from '@retainer/web-ui';

export const Record = () => (
  <Sheet
    onClose={() => {}}
    eyebrow="Person"
    title="Priya Raman"
    description="Details of Priya Raman"
    subtitle="Head of Operations, Halcyon Health"
    avatar={<RecordAvatar id="2" name="Priya Raman" object="person" large />}
    actions={
      <Button size="small" variant="ghost">
        Open
      </Button>
    }
  >
    <PropertyList>
      <Property label="Email">priya@halcyon.example</Property>
      <Property label="Phone">+1 555 010 4477</Property>
    </PropertyList>
  </Sheet>
);
