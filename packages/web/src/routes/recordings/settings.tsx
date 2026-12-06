import type { RecordingSettings, RecordingSettingsInput } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api, useWorkspace } from '../../api/client.js';
import { FormField, Muted, Notice, Segmented, SelectMenu, Stack, Switch } from '../../ui/index.js';
import { SettingsSection } from '../../ui/settings-section.js';
import { QueryError } from '../state.js';
import { NotesSettings } from './notes-settings.js';
import { useRecordingConfig } from './panel.js';

/**
 * Settings → Recording (recording spec §6.3, §7, §11): on or off with what
 * happens to the audio, the event type recordings become, and how long the
 * audio is kept. Only an admin changes them.
 */

const KEEP = [
  { value: 'forever', label: 'Forever' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
] as const;
type Keep = (typeof KEEP)[number]['value'];

const PROBLEMS: Record<NonNullable<RecordingSettings['eventTypeProblem']>, string> = {
  missing:
    'The event type recordings become was deleted. Choose another, or recordings cannot be added to the timeline.',
  required_fields:
    'The event type recordings become now needs fields a recording cannot fill. Choose another type, or make those fields optional.',
};

export function RecordingSettingsPanel({ canEdit }: { canEdit: boolean }) {
  const { session, schema } = useWorkspace();
  const workspace = session.workspace.id;
  const client = useQueryClient();
  const config = useRecordingConfig(workspace);
  const settings = useQuery({
    queryKey: [workspace, 'recordings', 'settings'],
    queryFn: ({ signal }) => api.recordingSettings(signal),
  });
  const save = useMutation({
    mutationFn: (input: RecordingSettingsInput) => api.updateRecordingSettings(input),
    onSuccess: (saved) => {
      client.setQueryData([workspace, 'recordings', 'settings'], saved);
      void client.invalidateQueries({ queryKey: [workspace] });
    },
  });
  if (config.error) return <QueryError error={config.error} retry={() => void config.refetch()} />;
  if (settings.error)
    return <QueryError error={settings.error} retry={() => void settings.refetch()} />;
  if (!config.data || !settings.data) return <Muted>Loading…</Muted>;
  const current = settings.data;
  const eventTypes = schema.objects.filter((o) => o.class === 'event');
  const keep: Keep =
    current.keepAudioDays === null ? 'forever' : current.keepAudioDays === 30 ? '30' : '90';
  const unavailable = !canEdit || !config.data.available;
  const change = (input: Partial<RecordingSettingsInput>) => {
    if (!canEdit || save.isPending) return;
    save.mutate({
      enabled: current.enabled,
      ...(current.eventType ? { eventType: current.eventType.id } : {}),
      keepAudioDays: current.keepAudioDays,
      ...input,
    });
  };
  const notesError = save.variables?.notes ? save.error?.message : undefined;
  return (
    <Stack>
      <SettingsSection title="Recording">
        {!config.data.available ? (
          <Notice announce={false}>
            Set up file storage with RETAINER_FILE_STORAGE to enable recording.
          </Notice>
        ) : null}
        <Switch
          checked={current.enabled}
          disabled={
            unavailable ||
            save.isPending ||
            (!current.enabled && !current.eventType && !eventTypes.length)
          }
          onChange={(e) =>
            change({
              enabled: e.currentTarget.checked,
              // The first event type, when none was chosen yet.
              ...(!current.eventType && eventTypes[0]
                ? { eventType: eventTypes[0].nameSingular }
                : {}),
            })
          }
          label="Record meetings"
          description={
            current.transcription
              ? `Audio is sent to ${current.provider ?? 'the speech service'} to turn it into text your workspace can read.`
              : 'Recordings are stored as audio only.'
          }
        />
        <fieldset
          disabled={unavailable}
          aria-busy={save.isPending}
          className="m-0 flex min-w-0 flex-wrap items-start gap-x-6 gap-y-4 border-0 p-0 disabled:opacity-50"
        >
          <FormField label="Recordings become" className="w-full max-w-60">
            <SelectMenu
              label="Recordings become"
              className="h-9 px-3 pointer-coarse:min-h-11"
              fill
              value={current.eventType?.name ?? null}
              placeholder="Choose an event type"
              options={eventTypes.map((o) => ({ value: o.nameSingular, label: o.labelSingular }))}
              onChange={(eventType) => change({ eventType })}
            />
          </FormField>
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-medium">Keep audio</p>
            {canEdit ? (
              <Segmented
                label="Keep audio"
                value={keep}
                options={[...KEEP]}
                onChange={(value) =>
                  change({ keepAudioDays: value === 'forever' ? null : value === '30' ? 30 : 90 })
                }
              />
            ) : (
              <Muted>{KEEP.find((k) => k.value === keep)?.label}</Muted>
            )}
            <p className="max-w-64 text-sm text-muted-foreground">
              {keep !== 'forever' ? 'Meeting history stays after audio expires. ' : null}
              Deleting a recording's event also deletes its audio.
            </p>
          </div>
        </fieldset>
        {current.eventTypeProblem ? (
          <Notice warning>{PROBLEMS[current.eventTypeProblem]}</Notice>
        ) : null}
        {save.error && !save.variables?.notes ? <Notice error>{save.error.message}</Notice> : null}
      </SettingsSection>
      {current.enabled && current.notes && canEdit ? (
        <NotesSettings
          key={current.eventType?.id}
          workspace={workspace}
          notes={current.notes}
          saving={save.isPending}
          error={notesError}
          save={(notes) => change({ notes })}
        />
      ) : null}
    </Stack>
  );
}
