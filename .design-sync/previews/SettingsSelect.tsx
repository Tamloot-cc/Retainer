import { SettingsSelect } from '@retainer/web-ui';

export const Field = () => (
  <SettingsSelect label="Record type" defaultValue="company">
    <option value="person">Person</option>
    <option value="company">Company</option>
    <option value="deal">Deal</option>
  </SettingsSelect>
);
