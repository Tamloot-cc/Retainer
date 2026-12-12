import { RetainerApiError } from '@retainer/sdk';
import type { PresentedRecord, RecordReference } from '@retainer/shared';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Dialog, Muted, Notice, RecordLink, Stack } from '../../ui/index.js';
import { QueryError, recordTitle as title, useRecordLabel, useReport } from '../state.js';
import { describeImpact } from './write-model.js';

type ActionProps = {
  record: PresentedRecord;
  onClose: () => void;
  /** Leaves the screen of a record that no longer exists. */
  onGone: () => void;
};

export function DeleteDialog({
  record,
  isEvent,
  onClose,
  onGone,
}: ActionProps & { isEvent: boolean }) {
  const { session, schema } = useWorkspace(),
    report = useReport();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  // Counted by the server over every cascading link, at any depth.
  const impact = useQuery({
    queryKey: [session.workspace.id, 'deleteImpact', record.id],
    queryFn: ({ signal }) => api.deleteImpact(record.id, signal),
  });
  const linked = impact.data?.records ?? [];
  async function remove() {
    setBusy(true);
    setError('');
    try {
      if (isEvent) {
        // Deleting an event also retracts the claims that cite it (6.4).
        const result = await api.deleteEvent(record.id);
        report(
          `Deleted ${title(record)}: ${plural(result.retractedAssertions, 'value', 'values')} retracted, ${plural(result.recomputedRecordIds.length, 'record', 'records')} recomputed, ${plural(result.hiddenFactIds.length, 'fact', 'facts')} hidden.`,
        );
        onGone();
        return;
      }
      const result = await api.deleteRecord(record.id);
      const others = result.deletedRecordIds.filter((id) => id !== record.id).length;
      report(
        others
          ? `Deleted ${title(record)} and ${others} linked ${others === 1 ? 'record' : 'records'}.`
          : `Deleted ${title(record)}.`,
      );
      onGone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={`Delete ${title(record)}?`}
      description={
        isEvent
          ? 'The values it recorded are retracted and affected records recomputed. Facts with no other live sources are hidden. It can’t be restored from the app.'
          : 'It disappears from lists, search and the records that link to it. Its history stays stored, but it can’t be restored from the app.'
      }
    >
      <Stack>
        {error ? <Notice error>{error}</Notice> : null}
        {record.event?.linkedInSync ? (
          <Notice error>
            This is part of a LinkedIn conversation synced from Companion. Deleting it deletes every
            message of the conversation and stops it from syncing again.
          </Notice>
        ) : null}
        {impact.error ? (
          <QueryError
            error={impact.error}
            title="Couldn’t load what deleting these records will affect"
            retry={() => void impact.refetch()}
            retrying={impact.isFetching}
          />
        ) : null}
        {impact.isPending ? <Notice>Checking linked records…</Notice> : null}
        {linked.length ? (
          <Notice error>
            Deleting it also deletes {describeImpact(linked, schema.objects)} linked to it.
          </Notice>
        ) : null}
        <ActionGroup>
          <Button
            variant="destructive"
            disabled={busy || !impact.data}
            onClick={() => void remove()}
          >
            {busy ? 'Deleting…' : 'Delete record'}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
        </ActionGroup>
      </Stack>
    </Dialog>
  );
}

/**
 * Deletes several records picked in a list, one at a time. The warning counts
 * what cascades from all of them together, so a linked record two of them
 * share counts once. `onDone` gets the records that could not be deleted, so
 * the list can keep them selected.
 */
export function BulkDeleteDialog({
  ids,
  noun,
  onClose,
  onDone,
}: {
  ids: string[];
  /** What the records are called, singular and plural: ['company', 'companies']. */
  noun: [string, string];
  onClose: () => void;
  onDone: (failed: string[], deleted: string[]) => void;
}) {
  const { session, schema } = useWorkspace(),
    client = useQueryClient(),
    report = useReport();
  const [busy, setBusy] = useState(false),
    [progress, setProgress] = useState(0);
  const impact = useQuery({
    queryKey: [session.workspace.id, 'deleteImpact', ...[...ids].sort()],
    queryFn: ({ signal }) => api.bulkDeleteImpact(ids, signal),
  });
  const linked = impact.data?.records ?? [];
  const count = plural(ids.length, noun[0], noun[1]);
  async function remove() {
    setBusy(true);
    const gone = new Set<string>(),
      failed: { id: string; message: string }[] = [];
    for (const [i, id] of ids.entries()) {
      setProgress(i);
      // An earlier delete may already have cascaded to this one.
      if (gone.has(id)) continue;
      try {
        const result = await api.deleteRecord(id);
        for (const other of result.deletedRecordIds) gone.add(other);
      } catch (e) {
        // Someone else deleted it meanwhile: it is gone either way.
        if (e instanceof RetainerApiError && (e.status === 404 || e.code === 'record_deleted'))
          gone.add(id);
        else failed.push({ id, message: (e as Error).message });
      }
    }
    const deleted = ids.filter((id) => gone.has(id));
    const cascaded = gone.size - deleted.length;
    const wid = session.workspace.id;
    dropRecords(client, wid, gone);
    report(
      <Stack>
        <span>
          Deleted {plural(deleted.length, noun[0], noun[1])}
          {cascaded ? ` and ${plural(cascaded, 'linked record', 'linked records')}` : ''}.
        </span>
        {failed.length ? (
          <span>
            {plural(failed.length, 'record was', 'records were')} not deleted and{' '}
            {failed.length === 1 ? 'stays' : 'stay'} selected: {failed[0]?.message}
          </span>
        ) : null}
      </Stack>,
    );
    onDone(
      failed.map((f) => f.id),
      deleted,
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={`Delete ${count}?`}
      description="They disappear from lists, search and the records that link to them. Their history stays stored, but they can’t be restored from the app."
    >
      <Stack>
        {impact.error ? (
          <QueryError
            error={impact.error}
            title="Couldn’t load what deleting these records will affect"
            retry={() => void impact.refetch()}
            retrying={impact.isFetching}
          />
        ) : null}
        {impact.isPending ? <Notice>Checking linked records…</Notice> : null}
        {linked.length ? (
          <Notice error>
            Deleting them also deletes {describeImpact(linked, schema.objects)} linked to them.
          </Notice>
        ) : null}
        <ActionGroup>
          <Button
            variant="destructive"
            disabled={busy || !impact.data}
            onClick={() => void remove()}
          >
            {busy ? `Deleting… ${progress} of ${ids.length}` : `Delete ${count}`}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
        </ActionGroup>
      </Stack>
    </Dialog>
  );
}

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A link to a record by ID. With `references` (a page's map of the records it
 * names) it is named from the map, and a record missing from it shows as
 * unavailable; without one, its label is fetched.
 */
export function CandidateRecord({
  id,
  references,
}: {
  id: string;
  references?: Record<string, RecordReference>;
}) {
  if (!references) return <FetchedRecord id={id} />;
  const reference = references[id];
  return reference ? (
    <RecordLink id={id}>{title(reference)}</RecordLink>
  ) : (
    <Muted>Unavailable record</Muted>
  );
}
function FetchedRecord({ id }: { id: string }) {
  const record = useRecordLabel(id);
  return <RecordLink id={id}>{record.data ? title(record.data) : 'Record'}</RecordLink>;
}
/** After records are deleted: drop their own queries and refresh the rest. */
export function dropRecords(client: QueryClient, workspace: string, ids: Iterable<string>) {
  for (const id of ids) client.removeQueries({ queryKey: [workspace, 'record', id] });
  void client.invalidateQueries({ queryKey: [workspace] });
}
