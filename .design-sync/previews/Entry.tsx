import { Badge, Entry, EntryList, EntryQuote, EntryText, Icons } from '@retainer/web-ui';

export const Timeline = () => (
  <div className="max-w-lg">
    <EntryList label="Activity" timeline>
      <Entry
        icon={Icons.Video}
        title={<span className="font-medium">Pilot scoping call</span>}
        time="2h ago"
        footer={<Badge>Meeting</Badge>}
      >
        <EntryText>Agreed on a six-week pilot with two clinics.</EntryText>
        <EntryQuote>“If it saves the front desk an hour a day, we roll it out.”</EntryQuote>
      </Entry>
      <Entry
        icon={Icons.Mail}
        title={<span className="font-medium">Sent the proposal</span>}
        time="Yesterday"
        footer={<Badge>Email</Badge>}
      >
        <EntryText>Pricing for 25 seats, billed yearly.</EntryText>
      </Entry>
    </EntryList>
  </div>
);
