import type { CustomerAction } from '@retainer/shared';
import type { CustomerAgents } from '../../src/customer-agents/service.js';

export function bookingActions({
  objects,
}: Awaited<ReturnType<CustomerAgents['capabilities']>>): [
  Extract<CustomerAction, { kind: 'create' }>,
  Extract<CustomerAction, { kind: 'create' }>,
] {
  const person = objects.find(({ name }) => name === 'person');
  const appointment = objects.find(({ name }) => name === 'appointment');
  if (!person || !appointment) throw new Error('Missing clinic objects');
  const field = (object: typeof person, name: string) => {
    const id = object.fields.find((field) => field.name === name)?.id;
    if (!id) throw new Error(`Missing ${object.name}.${name}`);
    return id;
  };
  return [
    {
      kind: 'create',
      name: 'create_person',
      description: 'Create the patient after collecting their full name and phone',
      channels: ['voice', 'text'],
      object: person.id,
      values: {
        [field(person, 'name')]: { source: 'caller', argument: 'name', type: 'full_name' },
        [field(person, 'phones')]: { source: 'caller', argument: 'phone', type: 'phone' },
      },
    },
    {
      kind: 'create',
      name: 'book_appointment',
      description: 'Schedule the consultation for the patient',
      channels: ['voice', 'text'],
      object: appointment.id,
      values: {
        [field(appointment, 'title')]: { source: 'fixed', value: 'Consultation' },
        [field(appointment, 'startsAt')]: { source: 'caller', argument: 'time', type: 'datetime' },
        [field(appointment, 'person')]: { source: 'record', argument: 'patient' },
      },
    },
  ];
}
