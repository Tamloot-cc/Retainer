import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../api/client.js';
import { useUiLanguage } from '../locales/context.js';
import { LocalizedQueryError } from '../routes/state.js';
import { ActionGroup, Button, Muted, Notice, SelectMenu, Stack } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
import { SettingsDialog } from './settings-dialog.js';
import { SettingsWriteError, settingsFailureBlocked } from './settings-errors.js';

const timeZoneKey = (workspace: string) => [workspace, 'time-zone'] as const;

function useTimeZone() {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: timeZoneKey(session.workspace.id),
    queryFn: ({ signal }) => api.workspaceTimeZone(signal),
    select: (settings) => settings.timeZone,
    staleTime: 5 * 60_000,
  });
}

/** Every IANA zone this browser knows, UTC first. */
function zones() {
  let all: string[] = [];
  try {
    all = Intl.supportedValuesOf('timeZone');
  } catch {
    all = [];
  }
  return ['UTC', ...all.filter((zone) => zone !== 'UTC')].map((zone) => ({
    value: zone,
    label: zone.replaceAll('_', ' '),
    keywords: zone,
  }));
}

/**
 * The workspace time zone: schedules such as "every
 * weekday at 9:00" are read in it. Admins change it; others see it.
 */
export function TimeZoneSetting({ onSaved }: { onSaved?: () => void }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const current = useTimeZone();
  const admin = canMutate(session, 'admin');
  const [chosen, setChosen] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: (zone: string) => api.setTimeZone(zone),
    onSuccess: async (settings) => {
      setSaved(true);
      setChosen(null);
      client.setQueryData(timeZoneKey(session.workspace.id), settings);
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
      onSaved?.();
    },
  });
  const failure = save.error ? { error: save.error, action: 'timeZone' as const } : null;
  const blocked =
    save.isPending || (preview && (settingsFailureBlocked(failure) || current.isError));
  if (current.error && current.data === undefined)
    return (
      <LocalizedQueryError
        error={current.error}
        title={t`Couldn’t load your time zone`}
        retry={() => void current.refetch()}
        retrying={current.isFetching}
      />
    );
  if (!current.data)
    return (
      <Muted>
        <Trans>Loading the time zone…</Trans>
      </Muted>
    );
  const value = chosen ?? current.data;
  return (
    <Stack>
      <Muted>
        <Trans>Workspace schedules use this time zone.</Trans>
      </Muted>
      {admin ? (
        <>
          <ActionGroup>
            <SelectMenu
              localized
              disabled={blocked}
              label={t`Time zone`}
              className="h-9 min-w-36 max-w-full flex-[0_1_15rem] pointer-coarse:min-h-11"
              options={zones()}
              value={value}
              onChange={(zone) => {
                setChosen(zone);
                setSaved(false);
              }}
            />
            <Button
              touch={preview}
              variant="primary"
              disabled={blocked || value === current.data}
              onClick={() => save.mutate(value)}
            >
              {save.isPending ? t`Saving…` : t`Save time zone`}
            </Button>
          </ActionGroup>
          <SettingsWriteError failure={failure} />
          {preview && current.error ? (
            <LocalizedQueryError
              error={current.error}
              title={t`Couldn’t load your time zone`}
              retry={() => void current.refetch()}
              retrying={current.isFetching}
            />
          ) : null}
          {saved ? (
            <Notice onDismiss={() => setSaved(false)} dismissLabel={i18n._(commonMessages.dismiss)}>
              <Trans>Time zone saved.</Trans>
            </Notice>
          ) : null}
        </>
      ) : (
        <p className="text-sm">
          <Trans>
            <bdi dir="ltr">{current.data}</bdi>. Only a workspace admin can change it.
          </Trans>
        </p>
      )}
    </Stack>
  );
}

/** One line naming the time zone, with a way for admins to change it. */
export function TimeZoneLine() {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const { session } = useWorkspace();
  const current = useTimeZone();
  const [open, setOpen] = useState(false);
  if (!current.data) return null;
  return (
    <Stack>
      <Muted>
        <Trans>
          Schedules follow the workspace time zone, <bdi dir="ltr">{current.data}</bdi>.
        </Trans>
      </Muted>
      {canMutate(session, 'admin') ? (
        <ActionGroup>
          <Button touch={preview} size="small" variant="outline" onClick={() => setOpen(true)}>
            <Trans>Change time zone</Trans>
          </Button>
        </ActionGroup>
      ) : null}
      {open ? (
        <SettingsDialog open onOpenChange={setOpen} title={t`Workspace time zone`}>
          <TimeZoneSetting onSaved={() => setOpen(false)} />
        </SettingsDialog>
      ) : null}
    </Stack>
  );
}
