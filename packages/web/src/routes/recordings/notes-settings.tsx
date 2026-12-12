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
  const [fields, setFields] = useState<Record<string, string | null>>({});
  const [createGuests, setCreateGuests] = useState(notes.createGuests);
  const [guestCompany, setGuestCompany] = useState(notes.guestCompany);
  const [instructions, setInstructions] = useState(notes.instructions ?? '');
  const plan = useQuery({
    queryKey: [workspace, 'recordings', 'notes-plan'],
    queryFn: () => api.recordingNotesPlan(),
    retry: false,
  });

  return (
    <SettingsSection title="AI notes">
      <form
        aria-label="AI notes"
        method="post"
        onSubmit={(event) => {
          event.preventDefault();
          save({ enabled, instructions, fields, createGuests, guestCompany });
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
          {plan.isPending ? <Muted>Loading notes destinations…</Muted> : null}
          {plan.error ? (
            <QueryError
              error={plan.error}
              title="Couldn’t load the notes plan"
              retry={() => void plan.refetch()}
              retrying={plan.isFetching}
            />
          ) : null}
          {plan.data?.fields.map((entry) => (
            <div key={entry.typeId}>
              <p className="text-sm font-medium">Notes for {entry.label}</p>
              <Muted>{entry.fieldLabel ?? 'No notes destination'}</Muted>
              {!entry.workspaceBinding && (
                <SettingsSelect
                  label={`Override for ${entry.label}`}
                  name={`notes-${entry.typeId}`}
                  value={
                    (Object.hasOwn(fields, entry.typeId) ? fields[entry.typeId] : entry.field) ?? ''
                  }
                  disabled={saving}
                  onChange={(event) =>
                    setFields({ ...fields, [entry.typeId]: event.currentTarget.value || null })
                  }
                >
                  <option value="">No notes</option>
                  {entry.options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </SettingsSelect>
              )}
            </div>
          ))}
          {notes.contact && (
            <Switch
              label="Create contacts for eligible guests"
              description={`New contacts are saved as ${notes.contact.label} records.`}
              checked={createGuests}
              disabled={saving}
              onChange={(event) => setCreateGuests(event.currentTarget.checked)}
            />
          )}
          {createGuests && !!plan.data?.contact?.companies.length && (
            <SettingsSelect
              label="Company field"
              name="guest-company"
              value={guestCompany ?? ''}
              disabled={saving}
              onChange={(event) => setGuestCompany(event.currentTarget.value || null)}
            >
              <option value="">Skip company</option>
              {plan.data.contact.companies.map((field) => (
                <option key={field.id} value={field.id}>
                  {field.label}
                </option>
              ))}
            </SettingsSelect>
          )}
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
          {error ? <Notice error>{error}</Notice> : null}
          <div>
            <Button variant="primary" type="submit" disabled={saving}>
              Save AI notes
            </Button>
          </div>
        </Stack>
      </form>
    </SettingsSection>
  );
}
