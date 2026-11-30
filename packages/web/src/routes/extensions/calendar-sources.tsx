import { RetainerApiError } from '@retainer/sdk';
import type { CalendarSource, CalendarSourceMode } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, Check } from 'lucide-react';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Checkbox, Muted, Notice } from '../../ui/index.js';
import { QueryError } from '../state.js';

type Modes = Record<string, CalendarSourceMode>;

const modesOf = (sources: CalendarSource[]): Modes =>
  Object.fromEntries(sources.map((source) => [source.key, source.mode]));

/**
 * Which of the member's Google calendars sync, and how (calendars spec 5.7).
 * Import meetings implies Block booking times.
 */
export function CalendarSourcesPicker({ connection }: { connection: string }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = [session.workspace.id, 'calendar-sources'];
  const sources = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.memberCalendarSources(signal),
  });
  const calendar = sources.data?.calendars.find((item) => item.connection === connection);
  // Saving changes the revision, which starts a fresh table; remember which save it was.
  const [savedRevision, setSavedRevision] = useState<number>();
  if (sources.error)
    return <QueryError error={sources.error} retry={() => void sources.refetch()} />;
  if (!calendar)
    return sources.data ? (
      <Muted small>Your calendars appear here after the first sync.</Muted>
    ) : null;
  return (
    <SourcesTable
      key={`${calendar.id}:${calendar.revision}`}
      calendar={calendar}
      editable={canMutate(session)}
      justSaved={savedRevision === calendar.revision}
      onSaved={async (revision) => {
        if (revision !== undefined) setSavedRevision(revision);
        await client.invalidateQueries({ queryKey: key });
      }}
    />
  );
}

function SourcesTable({
  calendar,
  editable,
  justSaved,
  onSaved,
}: {
  calendar: { id: string; listed: boolean; revision: number; sources: CalendarSource[] };
  /** Saving can withdraw meetings, a write; a read-only role sees the choices only. */
  editable: boolean;
  justSaved: boolean;
  onSaved: (revision?: number) => Promise<unknown>;
}) {
  const [modes, setModes] = useState<Modes>(() => modesOf(calendar.sources));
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
  };
  const conflict =
    save.error instanceof RetainerApiError && save.error.code === 'revision_conflict';
  return (
    <div className="space-y-3">
      {!calendar.listed ? (
        <Notice>
          Reconnect Google Calendar to choose which of your calendars sync. Until then, only your
          primary calendar syncs.
        </Notice>
      ) : null}
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <caption className="sr-only">Calendars to sync</caption>
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 text-start font-medium">
                Calendar
              </th>
              <th scope="col" className="w-28 px-3 py-2 text-center font-medium">
                Import meetings
              </th>
              <th scope="col" className="w-28 px-3 py-2 text-center font-medium">
                Block booking times
              </th>
            </tr>
          </thead>
          <tbody>
            {calendar.sources.map((source) => {
              const mode = modes[source.key] ?? source.mode;
              return (
                <tr key={source.key} className="border-t border-border">
                  <th scope="row" className="px-3 py-2.5 text-start font-normal">
                    <span className="flex items-start gap-2">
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
                            Primary calendar
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </th>
                  <td className="px-3 py-2.5 text-center">
                    <Checkbox
                      aria-label={`Import meetings from ${source.name}`}
                      checked={mode === 'import'}
                      disabled={!editable}
                      onChange={(event) =>
                        set(source.key, event.target.checked ? 'import' : 'busy')
                      }
                    />
                  </td>
                  <td className="px-3 py-2.5 text-center">
                    <Checkbox
                      aria-label={`Block booking times from ${source.name}`}
                      checked={mode !== 'off'}
                      // Importing a calendar's meetings always blocks its times.
                      disabled={!editable || mode === 'import'}
                      onChange={(event) => set(source.key, event.target.checked ? 'busy' : 'off')}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {conflict ? (
        <Notice>
          Your calendar list changed while you were choosing. Review it and save again.
        </Notice>
      ) : save.error ? (
        <Notice error>{save.error.message}</Notice>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {justSaved && !changed.length ? (
          <span role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <Check size={14} aria-hidden /> Calendar selections saved
          </span>
        ) : (
          <Muted small>
            Meetings with people in this workspace are shared from imported calendars. Blocked
            calendars share only when you're busy. Unticking hides a calendar's meetings at once;
            new choices sync within five minutes.
          </Muted>
        )}
        {editable ? (
          <Button disabled={!changed.length || save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        ) : (
          <Muted small>Your role can't change which calendars sync.</Muted>
        )}
      </div>
    </div>
  );
}
