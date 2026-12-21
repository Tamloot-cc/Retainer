import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { CalendarSource, CalendarSourceMode } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, Check } from 'lucide-react';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Checkbox, Muted, Notice, Table, Td, Tr } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { QueryError } from '../state.js';

type Modes = Record<string, CalendarSourceMode>;

const modesOf = (sources: CalendarSource[]): Modes =>
  Object.fromEntries(sources.map((source) => [source.key, source.mode]));

/**
 * Which of the member's Google calendars sync, and how (calendars spec 5.7).
 * Import meetings implies Block booking times.
 */
export function CalendarSourcesPicker({ connection }: { connection: string }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = [session.workspace.id, 'calendar-sources'];
  const sources = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.memberCalendarSources(signal),
  });
  const calendar = sources.data?.calendars.find((item) => item.connection === connection);
  // A new revision (a save, or someone else's change) starts a fresh table, so
  // what must outlive it lives here: which save it was, the member's unsaved
  // edits, and whether their last save met a newer list.
  const [savedRevision, setSavedRevision] = useState<number>();
  const [draft, setDraft] = useState<Modes>({});
  const [conflicted, setConflicted] = useState(false);
  if (sources.error)
    return (
      <QueryError
        error={sources.error}
        title={t`Couldn’t load calendar sources`}
        retry={() => void sources.refetch()}
        retrying={sources.isFetching}
      />
    );
  if (!calendar)
    return sources.data ? (
      <Muted small>
        <Trans>Your calendars appear here after the first sync.</Trans>
      </Muted>
    ) : null;
  return (
    <SourcesTable
      key={`${calendar.id}:${calendar.revision}`}
      calendar={calendar}
      editable={canMutate(session)}
      draft={draft}
      conflicted={conflicted}
      justSaved={savedRevision === calendar.revision}
      onEdit={(source, mode) => setDraft((current) => ({ ...current, [source]: mode }))}
      onSaved={async (revision) => {
        if (revision === undefined) setConflicted(true);
        else {
          setSavedRevision(revision);
          setDraft({});
          setConflicted(false);
        }
        await client.invalidateQueries({ queryKey: key });
      }}
    />
  );
}

function SourcesTable({
  calendar,
  editable,
  draft,
  conflicted,
  justSaved,
  onEdit,
  onSaved,
}: {
  calendar: { id: string; listed: boolean; revision: number; sources: CalendarSource[] };
  /** Saving can withdraw meetings, a write; a read-only role sees the choices only. */
  editable: boolean;
  /** Unsaved edits, kept over a reload; a calendar no longer listed drops out. */
  draft: Modes;
  conflicted: boolean;
  justSaved: boolean;
  onEdit: (source: string, mode: CalendarSourceMode) => void;
  /** With the saved revision; without one, the save met a newer list. */
  onSaved: (revision?: number) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [modes, setModes] = useState<Modes>(() => ({
    ...modesOf(calendar.sources),
    ...Object.fromEntries(
      Object.entries(draft).filter(([key]) => calendar.sources.some((s) => s.key === key)),
    ),
  }));
  const changed = calendar.sources.filter((source) => modes[source.key] !== source.mode);
  const save = useMutation({
    mutationFn: () =>
      api.saveCalendarSources(calendar.id, {
        revision: calendar.revision,
        modes: Object.fromEntries(
          changed.map((source) => [source.key, modes[source.key] ?? source.mode]),
        ),
      }),
    onSuccess: (result) => onSaved(result.revision),
    onError: (error) => {
      if (error instanceof RetainerApiError && error.code === 'revision_conflict') void onSaved();
    },
  });
  const set = (source: string, mode: CalendarSourceMode) => {
    setModes((current) => ({ ...current, [source]: mode }));
    onEdit(source, mode);
  };
  return (
    <div className="space-y-3">
      <Muted>
        <Trans>
          Import meetings shares the title, time, guests and other details of every event with
          teammates, including personal and private ones. Select only Block booking times to share
          busy time for a whole calendar.
        </Trans>
      </Muted>
      {!calendar.listed ? (
        <Notice>
          <Trans>
            Reconnect Google Calendar to choose which of your calendars sync. Until then, only your
            primary calendar syncs.
          </Trans>
        </Notice>
      ) : null}
      <Table
        label={t`Calendars to sync`}
        headers={[
          { label: t`Calendar` },
          { label: t`Import meetings`, align: 'center' },
          { label: t`Block booking times`, align: 'center' },
        ]}
      >
        {calendar.sources.map((source) => {
          const mode = modes[source.key];
          return (
            <Tr key={source.key}>
              <Td first>
                <span className="flex items-start gap-2 font-normal">
                  <CalendarDays
                    size={16}
                    aria-hidden
                    className="mt-0.5 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0">
                    <span dir="auto" className="block [overflow-wrap:anywhere]">
                      {source.name}
                    </span>
                    {source.primary ? (
                      <span className="block text-xs text-muted-foreground">
                        <Trans>Primary calendar</Trans>
                      </span>
                    ) : null}
                  </span>
                </span>
              </Td>
              <Td align="center">
                <Checkbox
                  aria-label={t`Import meetings from ${source.name}`}
                  checked={mode === 'import'}
                  disabled={!editable}
                  onChange={(event) => set(source.key, event.target.checked ? 'import' : 'busy')}
                />
              </Td>
              <Td align="center">
                <Checkbox
                  aria-label={t`Block booking times from ${source.name}`}
                  checked={mode !== 'off'}
                  // Importing a calendar's meetings always blocks its times.
                  disabled={!editable || mode === 'import'}
                  onChange={(event) => set(source.key, event.target.checked ? 'busy' : 'off')}
                />
              </Td>
            </Tr>
          );
        })}
      </Table>
      {conflicted ? (
        <Notice>
          <Trans>
            Your calendar list changed while you were choosing. Review it and save again.
          </Trans>
        </Notice>
      ) : save.error ? (
        <Notice error>{<OperationFailure error={save.error} />}</Notice>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {justSaved && !changed.length ? (
          <span role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <Check size={14} aria-hidden /> <Trans>Calendar selections saved</Trans>
          </span>
        ) : (
          <Muted small>
            <Trans>
              Unticking takes a calendar’s meetings off your schedule immediately. New choices sync
              within five minutes.
            </Trans>
          </Muted>
        )}
        {editable ? (
          <Button disabled={!changed.length || save.isPending} onClick={() => save.mutate()}>
            <Trans>Save</Trans>
          </Button>
        ) : (
          <Muted small>
            <Trans>Your role can't change which calendars sync.</Trans>
          </Muted>
        )}
      </div>
    </div>
  );
}
