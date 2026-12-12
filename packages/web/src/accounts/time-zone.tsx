import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../api/client.js';
import { failedToLoad, QueryError } from '../routes/state.js';
import { ActionGroup, Button, Dialog, Muted, Notice, SelectMenu, Stack } from '../ui/index.js';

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
  if (failedToLoad(current))
    return (
      <QueryError
        error={current.error}
        title="Couldn’t load your time zone"
        retry={() => void current.refetch()}
        retrying={current.isFetching}
      />
    );
  if (!current.data) return <Muted>Loading the time zone…</Muted>;
  const value = chosen ?? current.data;
  return (
    <Stack>
      <Muted>Workspace schedules use this time zone.</Muted>
      {admin ? (
        <>
          <ActionGroup>
            <SelectMenu
              label="Time zone"
              className="h-9 min-w-36 max-w-full flex-[0_1_15rem] pointer-coarse:min-h-11"
              options={zones()}
              value={value}
              onChange={(zone) => {
                setChosen(zone);
                setSaved(false);
              }}
            />
            <Button
              variant="primary"
              disabled={save.isPending || value === current.data}
              onClick={() => save.mutate(value)}
            >
              {save.isPending ? 'Saving…' : 'Save time zone'}
            </Button>
          </ActionGroup>
          {save.error ? <Notice error>{save.error.message}</Notice> : null}
          {saved ? <Notice onDismiss={() => setSaved(false)}>Time zone saved.</Notice> : null}
        </>
      ) : (
        <p className="text-sm">{current.data}. Only a workspace admin can change it.</p>
      )}
    </Stack>
  );
}

/** One line naming the time zone, with a way for admins to change it. */
export function TimeZoneLine() {
  const { session } = useWorkspace();
  const current = useTimeZone();
  const [open, setOpen] = useState(false);
  if (!current.data) return null;
  return (
    <Stack>
      <Muted>
        Schedules follow the workspace time zone, <bdi>{current.data}</bdi>.
      </Muted>
      {canMutate(session, 'admin') ? (
        <ActionGroup>
          <Button size="small" variant="outline" onClick={() => setOpen(true)}>
            Change time zone
          </Button>
        </ActionGroup>
      ) : null}
      {open ? (
        <Dialog open onOpenChange={setOpen} title="Workspace time zone">
          <TimeZoneSetting onSaved={() => setOpen(false)} />
        </Dialog>
      ) : null}
    </Stack>
  );
}
