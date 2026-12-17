import { CategoryTag, Property, PropertyList, Section } from '@retainer/web-ui';

export const RecordFields = () => (
  <div className="max-w-md">
    <Section title="Details" hint="Values come from your entries and your agents.">
      <PropertyList>
        <Property label="Company">Halcyon Health</Property>
        <Property label="Role">Head of Operations</Property>
        <Property label="Industry">
          <CategoryTag value="Healthcare">Healthcare</CategoryTag>
        </Property>
        <Property label="Email">priya@halcyon.example</Property>
      </PropertyList>
    </Section>
  </div>
);
