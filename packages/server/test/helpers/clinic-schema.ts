import type { SchemaOperation, WorkspaceBindingsInput } from '@retainer/shared';

/** A business that names its own contact and conversation types. */
export const clinicBindings: WorkspaceBindingsInput = {
  contact: { object: 'patient', emails: 'personalEmail', phones: 'phoneNumbers' },
  conversation: { object: 'consultation', notes: 'visitNotes' },
};
export const clinicDesign: SchemaOperation[] = [
  {
    op: 'create_object',
    object: {
      nameSingular: 'patient',
      namePlural: 'patients',
      labelSingular: 'Patient',
      labelPlural: 'Patients',
      labelField: 'name',
      fields: [
        { name: 'name', label: 'Name', type: 'text' },
        { name: 'personalEmail', label: 'Email', type: 'emails', isUnique: true },
        { name: 'phoneNumbers', label: 'Phone', type: 'phones' },
      ],
    },
  },
  {
    op: 'create_object',
    object: {
      nameSingular: 'consultation',
      namePlural: 'consultations',
      labelSingular: 'Consultation',
      labelPlural: 'Consultations',
      class: 'event',
      fields: [{ name: 'visitNotes', label: 'Visit notes', type: 'text' }],
    },
  },
];
