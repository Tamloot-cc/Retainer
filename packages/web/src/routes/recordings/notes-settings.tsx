import type { RecordingNotesSettingsInput, RecordingSettings } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { api } from '../../api/client.js';
import { Button, Label, Muted, Notice, Stack, Switch, Textarea } from '../../ui/index.js';
import { QueryError } from '../state.js';

const selectStyle =
  'min-h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

type Notes = NonNullable<RecordingSettings['notes']>;
export function NotesSettings({
  workspace,
  notes,
  save,
  saving,
}: {
  workspace: string;
  notes: Notes;
  save: (notes: RecordingNotesSettingsInput) => void;
  saving: boolean;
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
    <form
      aria-labelledby={id}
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
      <Stack gap="small">
        <h3 className="font-medium" id={id}>
          AI notes
        </h3>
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
            {plan.data.fields.map((entry) => (
              <Stack key={entry.typeId} gap="small">
                <Label htmlFor={`${id}-notes-${entry.typeId}`}>
                  Where notes go for {entry.label}
                  <select
                    className={selectStyle}
                    id={`${id}-notes-${entry.typeId}`}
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
                  </select>
                </Label>
                {!fields[entry.typeId] ? <Muted small>{entry.reason}</Muted> : null}
              </Stack>
            ))}
            <Label htmlFor={`${id}-person-type`}>
              Where new people go
              <select
                className={selectStyle}
                id={`${id}-person-type`}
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
              </select>
            </Label>
            {draftPerson === undefined ? <Muted small>{plan.data.personReason}</Muted> : null}
            {selected && person && typeof person !== 'string' ? (
              <>
                <Label htmlFor={`${id}-person-email`}>
                  Email field
                  <select
                    className={selectStyle}
                    id={`${id}-person-email`}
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
                  </select>
                </Label>
                <Label htmlFor={`${id}-person-name`}>
                  Name field
                  <select
                    className={selectStyle}
                    id={`${id}-person-name`}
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
                  </select>
                </Label>
                {selected.companies.length ? (
                  <Label htmlFor={`${id}-person-company`}>
                    Company field
                    <select
                      className={selectStyle}
                      id={`${id}-person-company`}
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
                    </select>
                  </Label>
                ) : null}
              </>
            ) : null}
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
          </>
        ) : null}
        <div>
          <Button type="submit" disabled={saving || (enabled && !plan.data)}>
            Save AI notes
          </Button>
        </div>
      </Stack>
    </form>
  );
}
