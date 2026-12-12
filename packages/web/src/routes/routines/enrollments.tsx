import { type EnrollmentView, isLiveEnrollment } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { actorLabel } from '../../provenance/index.js';
import {
  Badge,
  Button,
  Empty,
  Loading,
  Muted,
  Notice,
  RecordLink,
  Row,
  Section,
  Stack,
} from '../../ui/index.js';
import { QueryError } from '../state.js';
import { enrollmentsKey, routinesKey } from './model.js';

const END_REASONS: Record<string, string> = {
  run_limit: 'Run limit reached.',
  time_limit: 'Enrollment time limit reached.',
  missing_ending: 'Two runs ended without a next step.',
  merged: 'The surviving record already has an enrollment.',
  record_gone: 'The record was deleted.',
  reviewed_target_changed: 'The reviewed record was merged. Prepare a new enrollment to continue.',
  reviewed_version_changed:
    'The approved version changed before the enrollment started. Prepare a new enrollment.',
};

export function RoutineEnrollments({ routineId }: { routineId: string }) {
  const { session } = useWorkspace();
  const workspace = session.workspace.id;
  const query = useQuery({
    queryKey: enrollmentsKey(workspace, routineId),
    queryFn: ({ signal }) => api.routineEnrollments(routineId, signal),
    refetchInterval: (query) => (query.state.data?.enrollments.some(isLive) ? 5000 : false),
  });
  return (
    <Section title="Enrollments">
      <div id="enrollments">
        {query.error ? (
          <QueryError
            error={query.error}
            title="Couldn’t load enrollments"
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        ) : query.isPending ? (
          <Loading>Loading enrollments…</Loading>
        ) : !query.data?.enrollments.length ? (
          <Empty quiet title="No enrollments yet." />
        ) : (
          <Stack>
            {query.data.enrollments.map((row) => (
              <EnrollmentRow key={row.id} row={row} />
            ))}
          </Stack>
        )}
      </div>
    </Section>
  );
}

function isLive(row: EnrollmentView) {
  return isLiveEnrollment(row.status);
}

function EnrollmentRow({ row }: { row: EnrollmentView }) {
  const { session } = useWorkspace();
  const cache = useQueryClient();
  const workspace = session.workspace.id;
  const [open, setOpen] = useState(false);
  const detailKey = [...routinesKey(workspace), 'enrollment', row.id];
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => api.enrollment(row.id, signal),
    enabled: open,
    refetchInterval: open && session.routinesAvailable && isLive(row) ? 5000 : false,
  });
  const stop = useMutation({
    mutationFn: () => api.stopEnrollment(row.id),
    onSuccess: (result) => {
      cache.setQueryData(detailKey, result);
      void cache.invalidateQueries({
        queryKey: enrollmentsKey(workspace, row.routineId),
      });
      void cache.invalidateQueries({ queryKey: [workspace, 'review'] });
    },
  });
  return (
    <section className="space-y-2 rounded-lg border border-border p-4">
      <Row>
        <RecordLink id={row.record.id}>{row.record.label ?? row.record.id}</RecordLink>
        <Badge
          tone={row.status === 'stuck' ? 'error' : row.status === 'asking' ? 'pending' : 'neutral'}
        >
          {row.status[0]?.toUpperCase()}
          {row.status.slice(1)}
        </Badge>
        {isLive(row) && session.routinesAvailable && canMutate(session) && (
          <Button
            size="small"
            variant="outline"
            disabled={stop.isPending}
            aria-label={`Stop enrollment for ${row.record.label ?? row.record.id}`}
            onClick={() => stop.mutate()}
          >
            Stop
          </Button>
        )}
      </Row>
      <Muted small>Started by {actorLabel(row.startedBy)}</Muted>
      {row.nextWake && (
        <p className="text-sm">
          Next wake {new Date(row.nextWake.at).toLocaleString()} ·{' '}
          {row.nextWake.detail ?? row.nextWake.reason}
        </p>
      )}
      {row.lastLog?.note && <p className="text-sm whitespace-pre-wrap">{row.lastLog.note}</p>}
      {row.outcome && <p className="text-sm whitespace-pre-wrap">{row.outcome}</p>}
      {row.code && END_REASONS[row.code] && <Muted small>{END_REASONS[row.code]}</Muted>}
      {stop.isError && <Notice error>{stop.error.message}</Notice>}
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-sm font-medium">Run log</summary>
        {open &&
          (detail.isError ? (
            <QueryError
              error={detail.error}
              title="Couldn’t load this enrollment"
              retry={() => void detail.refetch()}
              retrying={detail.isFetching}
            />
          ) : detail.isPending ? (
            <Loading>Loading run log…</Loading>
          ) : !detail.data?.log.length ? (
            <Muted small>No runs yet.</Muted>
          ) : (
            <ol className="mt-2 space-y-2 text-sm">
              {detail.data.log.map((line, index) => (
                <li key={line.runId ?? index}>
                  {line.runId ? (
                    <Link
                      to="/routines/$id/runs/$run"
                      params={{ id: row.routineId, run: line.runId }}
                    >
                      {new Date(line.at).toLocaleString()}
                    </Link>
                  ) : (
                    new Date(line.at).toLocaleString()
                  )}
                  {' · '}
                  {line.reason}
                  {' · '}
                  {line.ended === 'none' ? 'No next step' : line.ended}
                  {line.note && <p className="whitespace-pre-wrap">{line.note}</p>}
                </li>
              ))}
            </ol>
          ))}
      </details>
    </section>
  );
}
