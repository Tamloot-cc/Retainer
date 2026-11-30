import type { FieldType } from '@retainer/shared';

function field(
  suffix: string,
  name: string,
  label: string,
  type: FieldType,
  options: {
    isNullable?: boolean;
    isSearchable?: boolean;
    settings?: { options: { value: string; label: string }[] };
  } = {},
) {
  return {
    universalId: `fbea9665-c361-485e-866e-0616010000${suffix}`,
    name,
    label,
    type,
    ...options,
  };
}

export const CALENDAR_FIELDS = [
  field('01', 'title', 'Title', 'text', { isSearchable: true, isNullable: false }),
  field('02', 'summary', 'Summary', 'text', { isSearchable: true }),
  field('03', 'startsAt', 'Starts at', 'date_time', { isNullable: false }),
  field('04', 'endsAt', 'Ends at', 'date_time', { isNullable: false }),
  field('05', 'allDay', 'All day', 'boolean', { isNullable: false }),
  field('06', 'timeZone', 'Time zone', 'text'),
  field('07', 'status', 'Status', 'select', {
    isNullable: false,
    settings: {
      options: [
        { value: 'confirmed', label: 'Confirmed' },
        { value: 'tentative', label: 'Tentative' },
        { value: 'cancelled', label: 'Cancelled' },
      ],
    },
  }),
  field('08', 'showAs', 'Show as', 'select', {
    isNullable: false,
    settings: {
      options: [
        { value: 'busy', label: 'Busy' },
        { value: 'free', label: 'Free' },
      ],
    },
  }),
  field('09', 'location', 'Location', 'text'),
  field('10', 'conferenceLink', 'Conference link', 'links'),
  field('11', 'sourceLink', 'Source link', 'links'),
  field('12', 'source', 'Source', 'text'),
];
