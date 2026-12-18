import { RecordAvatar } from '@retainer/web-ui';

export const People = () => (
  <div className="flex items-center gap-3">
    <RecordAvatar id="1" name="Dana Whitfield" object="person" large />
    <RecordAvatar id="2" name="Priya Raman" object="person" large />
    <RecordAvatar id="3" name="Marcus Bell" object="person" large />
    <RecordAvatar id="4" name="Northwind Labs" object="company" large />
  </div>
);

export const Inline = () => (
  <div className="flex items-center gap-2 text-sm">
    <RecordAvatar id="1" name="Dana Whitfield" object="person" />
    Dana Whitfield
    <RecordAvatar id="4" name="Northwind Labs" object="company" />
    Northwind Labs
  </div>
);
