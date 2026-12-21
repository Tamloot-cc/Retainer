import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { RecordingSettingsInput } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api, useWorkspace } from '../../api/client.js';
import { Muted, Notice, Segmented, Stack, Switch } from '../../ui/index.js';
import { SettingsSection } from '../../ui/settings-section.js';
import { LocalizedQueryError } from '../state.js';
import { NotesSettings } from './notes-settings.js';
import { useRecordingConfig } from './panel.js';

/**
 * Settings → Recording (recording spec §6.3, §7, §11): on or off with what
 * happens to the audio, the event type recordings become, and how long the
 * audio is kept. Only an admin changes them.
 */

const KEEP = [
  { value: 'forever', label: msg`Forever` },
  { value: '30', label: msg`30 days` },
  { value: '90', label: msg`90 days` },
] as const;
type Keep = (typeof KEEP)[number]['value'];

export function RecordingSettingsPanel({ canEdit }: { canEdit: boolean }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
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
  if (config.error)
    return (
      <LocalizedQueryError
        error={config.error}
        title={t`Couldn’t load recording availability`}
        retry={() => void config.refetch()}
        retrying={config.isFetching}
      />
    );
  if (settings.error)
    return (
      <LocalizedQueryError
        error={settings.error}
        title={t`Couldn’t load recording settings`}
        retry={() => void settings.refetch()}
        retrying={settings.isFetching}
      />
    );
  if (!config.data || !settings.data)
    return (
      <Muted>
        <Trans>Loading…</Trans>
      </Muted>
    );
  const current = settings.data;
  const keep: Keep =
    current.keepAudioDays === null ? 'forever' : current.keepAudioDays === 30 ? '30' : '90';
  const unavailable = !canEdit || !config.data.available;
  const change = (input: Partial<RecordingSettingsInput>) => {
    if (!canEdit || save.isPending) return;
    save.mutate({
      enabled: current.enabled,
      keepAudioDays: current.keepAudioDays,
      ...input,
    });
  };
  const saveError = save.error
    ? t`Couldn’t confirm the recording settings update. Reload and check the current settings before trying again.`
    : undefined;
  const notesError = save.variables?.notes ? saveError : undefined;
  return (
    <Stack>
      <SettingsSection title={t`Recording`}>
        {!config.data.available ? (
          <Notice announce={false}>
            <Trans>Set up file storage with RETAINER_FILE_STORAGE to enable recording.</Trans>
          </Notice>
        ) : null}
        <Switch
          checked={current.enabled}
          disabled={unavailable || save.isPending || (!current.eventType && !current.enabled)}
          onChange={(event) => change({ enabled: event.currentTarget.checked })}
          label={t`Record meetings`}
          description={
            current.eventType
              ? current.transcription
                ? t`Audio is sent to ${current.provider ?? t`speech service`} to turn it into text your workspace can read.`
                : t`Recordings are stored as audio only.`
              : t`New recordings require approved workspace destinations.`
          }
        />
        <fieldset
          disabled={unavailable}
          aria-busy={save.isPending}
          className="m-0 flex min-w-0 flex-wrap items-start gap-x-6 gap-y-4 border-0 p-0 disabled:opacity-50"
        >
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-medium">
              <Trans>Recordings become</Trans>
            </p>
            <Muted>
              {current.eventType?.label ??
                t`Ask your agent to propose contact and conversation destinations for an admin to approve.`}
            </Muted>
          </div>
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-medium">
              <Trans>Keep audio</Trans>
            </p>
            {canEdit ? (
              <Segmented
                label={t`Keep audio`}
                value={keep}
                options={KEEP.map((option) => ({ ...option, label: i18n._(option.label) }))}
                onChange={(value) =>
                  change({ keepAudioDays: value === 'forever' ? null : value === '30' ? 30 : 90 })
                }
              />
            ) : (
              <Muted>{i18n._((KEEP.find((k) => k.value === keep) ?? KEEP[0]).label)}</Muted>
            )}
            <p className="max-w-64 text-sm text-muted-foreground">
              {keep !== 'forever' ? t`Meeting history stays after audio expires. ` : null}
              <Trans>Deleting a recording's event also deletes its audio.</Trans>
            </p>
          </div>
        </fieldset>
        {save.error && !save.variables?.notes ? <Notice error>{saveError}</Notice> : null}
      </SettingsSection>
      {current.eventType && current.notes && canEdit ? (
        <NotesSettings
          key={`${current.eventType.id}:${current.notes.contact?.id ?? ''}`}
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
