import type { RecordingNotesSettingsInput, RecordingSettings } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { api } from '../../api/client.js';
import { Button, Label, Muted, Notice, Stack, Switch, Textarea } from '../../ui/index.js';
import { SettingsSection, SettingsSelect } from '../../ui/settings-section.js';
import { QueryError } from '../state.js';

type Notes = NonNullable<RecordingSettings['notes']>;
export function NotesSettings({
  workspace,
  notes,
  save,
  saving,
  error,
}: {
  workspace: string;
  notes: Notes;
  save: (notes: RecordingNotesSettingsInput) => void;
  saving: boolean;
  error?: string | undefined;
}) {
  const id = useId();
  const [enabled, setEnabled] = useState(notes.enabled);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [draftPerson, setPerson] = useState<RecordingNotesSettingsInput['person']>();
  const [instructions, setInstructions] = useState(notes.instructions ?? '');
  const plan = useQuery({
    queryKey: [workspace, 'recordings', 'notes-plan'],
    queryFn: () => api.recordingNotesPlan(),
    enabled,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const person = draftPerson === undefined ? plan.data?.person : draftPerson;
  const selected =
    person && typeof person !== 'string'
      ? plan.data?.people.find((candidate) => candidate.typeId === person.typeId)
      : undefined;

  function choosePerson(key: string) {
    const choice = plan.data?.people.find((candidate) => candidate.typeId === key);
    const email = choice?.emails[0]?.id;
    const name = choice?.names[0]?.id;
    setPerson(
      key === 'create' ? 'create' : choice && email && name ? { typeId: key, email, name } : null,
    );
  }

  return (
    <SettingsSection title="AI notes">
      <form
        aria-label="AI notes"
        method="post"
        onSubmit={(event) => {
          event.preventDefault();
          save({
            enabled,
            instructions,
            ...(enabled && plan.data
              ? {
                  fields: Object.fromEntries(
                    plan.data.fields.map((entry) => [
                      entry.typeId,
                      fields[entry.typeId] ?? entry.field,
                    ]),
                  ),
                  person: person ?? null,
                }
              : {}),
          });
        }}
      >
        <Stack>
          <Switch
            label="Write notes from recordings"
            checked={enabled}
            disabled={saving}
            onChange={(event) => setEnabled(event.currentTarget.checked)}
          />
          {notes.problems.map((problem) => (
            <Notice key={problem} warning>
              {problem}
            </Notice>
          ))}
          {enabled && plan.isPending ? <Muted>Finding fields for notes…</Muted> : null}
          {enabled && plan.error ? (
            <QueryError error={plan.error} retry={() => void plan.refetch()} />
          ) : null}
          {enabled && plan.data ? (
            <>
              <div className="flex flex-wrap gap-x-6 gap-y-4">
                {plan.data.fields.map((entry) => (
                  <SettingsSelect
                    key={entry.typeId}
                    label={`Where notes go for ${entry.label}`}
                    description={fields[entry.typeId] === undefined ? entry.reason : undefined}
                    name={`notes-${entry.typeId}`}
                    value={fields[entry.typeId] ?? entry.field}
                    disabled={saving}
                    onChange={(event) =>
                      setFields({ ...fields, [entry.typeId]: event.currentTarget.value })
                    }
                  >
                    <option value="create">Create AI notes</option>
                    {entry.options.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </SettingsSelect>
                ))}
                <SettingsSelect
                  label="Where new people go"
                  description={draftPerson === undefined ? plan.data.personReason : undefined}
                  name="person-type"
                  disabled={saving}
                  value={typeof person === 'string' ? person : (person?.typeId ?? 'none')}
                  onChange={(event) => choosePerson(event.currentTarget.value)}
                >
                  <option value="none">Skip new people</option>
                  <option value="create">Create a Person type</option>
                  {plan.data.people.map((entry) => (
                    <option key={entry.typeId} value={entry.typeId}>
                      {entry.label}
                    </option>
                  ))}
                </SettingsSelect>
              </div>
              {selected && person && typeof person !== 'string' ? (
                <div className="flex flex-wrap gap-x-6 gap-y-4">
                  <SettingsSelect
                    label="Email field"
                    name="person-email"
                    value={person.email}
                    disabled={saving}
                    onChange={(event) => setPerson({ ...person, email: event.currentTarget.value })}
                  >
                    {selected.emails.map((field) => (
                      <option key={field.id} value={field.id}>
                        {field.label}
                      </option>
                    ))}
                  </SettingsSelect>
                  <SettingsSelect
                    label="Name field"
                    name="person-name"
                    value={person.name}
                    disabled={saving}
                    onChange={(event) => setPerson({ ...person, name: event.currentTarget.value })}
                  >
                    {selected.names.map((field) => (
                      <option key={field.id} value={field.id}>
                        {field.label}
                      </option>
                    ))}
                  </SettingsSelect>
                  {selected.companies.length ? (
                    <SettingsSelect
                      label="Company field"
                      name="person-company"
                      value={person.company ?? ''}
                      disabled={saving}
                      onChange={(event) => {
                        const company = event.currentTarget.value;
                        setPerson({
                          typeId: person.typeId,
                          email: person.email,
                          name: person.name,
                          ...(company ? { company } : {}),
                        });
                      }}
                    >
                      <option value="">Skip company</option>
                      {selected.companies.map((field) => (
                        <option key={field.id} value={field.id}>
                          {field.label}
                        </option>
                      ))}
                    </SettingsSelect>
                  ) : null}
                </div>
              ) : null}
              <div className="max-w-lg">
                <Label htmlFor={`${id}-instructions`}>
                  Instructions for notes
                  <Textarea
                    prose
                    id={`${id}-instructions`}
                    name="notes-instructions"
                    value={instructions}
                    maxLength={2000}
                    rows={3}
                    disabled={saving}
                    onChange={(event) => setInstructions(event.currentTarget.value)}
                  />
                </Label>
              </div>
            </>
          ) : null}
          {error ? <Notice error>{error}</Notice> : null}
          <div>
            <Button variant="primary" type="submit" disabled={saving || (enabled && !plan.data)}>
              Save AI notes
            </Button>
          </div>
        </Stack>
      </form>
    </SettingsSection>
  );
}
