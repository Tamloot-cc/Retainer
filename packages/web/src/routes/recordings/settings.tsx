import type { RecordingSettings, RecordingSettingsInput } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import {
  Button,
  Label,
  Muted,
  Notice,
  Panel,
  Row,
  Segmented,
  SelectMenu,
  Stack,
  Switch,
} from '../../ui/index.js';
import { canStart } from '../agent/chats-search.js';
import { useRoutineChat } from '../routines/agent-chat.js';
import { QueryError } from '../state.js';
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

/**
 * The first message of the suggested notes routine's chat (§8.1): plain and
 * all visible, like any message a person types (chat-builds.md §5.2).
 */
export function notesRoutineMessage(eventType: { label: string; name: string }) {
  return [
    'Set up a routine for our recorded meetings: after each recording, write a short summary and update the people who took part.',
    `It runs when a new ${eventType.label} record (${eventType.name}) is created, which is what each recording becomes.`,
    'It reads the transcript with retainer.events.content(<the event ID>), writes a short summary of the meeting to that event, and remembers what matters about each person who took part.',
    'Draft it and dry-run it, then propose it for an admin to approve.',
  ].join('\n\n');
}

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
  // Shown right after an admin turns Recording on, when routines can be built in the chat.
  const [suggest, setSuggest] = useState(false);
  const chat = useRoutineChat();
  const settings = useQuery({
    queryKey: [workspace, 'recordings', 'settings'],
    queryFn: ({ signal }) => api.recordingSettings(signal),
  });
  const save = useMutation({
    mutationFn: (input: RecordingSettingsInput) => api.updateRecordingSettings(input),
    onSuccess: (saved, input) => {
      if (input.enabled && !settings.data?.enabled && canStart('routine', session))
        setSuggest(true);
      if (!input.enabled) setSuggest(false);
      client.setQueryData([workspace, 'recordings', 'settings'], saved);
      void client.invalidateQueries({ queryKey: [workspace, 'recordings'] });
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
  const change = (input: Partial<RecordingSettingsInput>) =>
    save.mutate({
      enabled: current.enabled,
      ...(current.eventType ? { eventType: current.eventType.id } : {}),
      keepAudioDays: current.keepAudioDays,
      ...input,
    });
  const disabled = !canEdit || save.isPending || !config.data.available;
  return (
    <Panel title="Recording">
      <Stack>
        {!config.data.available ? (
          <Notice announce={false}>
            Recording needs file storage, which this server does not have. Whoever runs Retainer can
            turn it on with RETAINER_FILE_STORAGE.
          </Notice>
        ) : null}
        <Switch
          variant="card"
          checked={current.enabled}
          disabled={disabled || (!current.enabled && !current.eventType && !eventTypes.length)}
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
              ? `Audio from recordings is sent to ${current.provider ?? 'the speech service'} to be written out as text. Each recording becomes an event your workspace can read.`
              : 'This server does not write out recordings as text: they are stored and played, without a transcript.'
          }
        />
        {suggest && current.enabled && current.eventType ? (
          <Stack gap="small">
            <span className="text-sm font-medium">A routine for recorded meetings</span>
            <Muted small>
              After each recording, write a short summary and update the people who took part. The
              agent drafts it in the chat; it runs only once an admin approves it.
            </Muted>
            <Row>
              <Button
                variant="primary"
                size="small"
                disabled={chat.isPending}
                onClick={() =>
                  current.eventType && chat.mutate(notesRoutineMessage(current.eventType))
                }
              >
                Set it up
              </Button>
              <Button size="small" variant="ghost" onClick={() => setSuggest(false)}>
                Skip
              </Button>
            </Row>
            {chat.error ? <Notice error>{chat.error.message}</Notice> : null}
          </Stack>
        ) : null}
        <Label>
          Recordings become
          <SelectMenu
            label="Recordings become"
            fill
            options={eventTypes.map((o) => ({ value: o.nameSingular, label: o.labelSingular }))}
            value={current.eventType?.name ?? null}
            placeholder="Choose an event type"
            onChange={(name) => change({ eventType: name })}
            {...(disabled ? { status: 'Only an admin can change this.' } : {})}
          />
        </Label>
        {current.eventTypeProblem ? (
          <Notice warning>{PROBLEMS[current.eventTypeProblem]}</Notice>
        ) : null}
        <Stack gap="small">
          <span className="text-sm font-medium">Keep audio</span>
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
          <Muted small>
            After that the audio is erased; the event and its text stay. Deleting a recording's
            event erases its audio at once.
          </Muted>
        </Stack>
        {!canEdit ? <Muted small>Only a workspace admin can change these settings.</Muted> : null}
        {save.error ? <Notice error>{save.error.message}</Notice> : null}
      </Stack>
    </Panel>
  );
}
