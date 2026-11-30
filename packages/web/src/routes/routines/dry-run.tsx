import {
  type EnrollmentInput,
  enrollmentInputSchema,
  type RoutineDraft,
  type RoutineProblem,
  type RoutineRunView,
  type RoutineVersionView,
} from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import {
  Badge,
  Button,
  Dialog,
  Disclosure,
  Empty,
  Loading,
  Muted,
  Notice,
  RelativeTime,
  Row,
  Stack,
  type Tone,
} from '../../ui/index.js';
import {
  callError,
  errorText,
  failureText,
  operationText,
  routinesKey,
  runFinished,
  runStatus,
  runStatusText,
} from './model.js';
import { countText, previewAge } from './routine-draft.js';
import { Calls, RecordName } from './run.js';

const DAY = 86_400_000;

/** The dry-run outcome and caveats stay visible while the per-record trace is folded away. */
export function DraftDryRun({
  draft,
  pollError,
  prepared,
}: {
  draft: RoutineDraft;
  pollError?: string | undefined;
  prepared: boolean;
}) {
  const { preview, manifest } = draft;
  const enrollment = manifest.when.kind === 'enrollment';
  const runs = preview?.available ? preview.runs : [];
  const { age, cleared, newest } = previewAge(runs);
  const available = preview?.available && !cleared;
  const running = available && !preview.done;
  const sampled = available && runs.length > 0;
  const count = countText(draft.count);
  const failures = new Set<string>();
  const warnings = new Set<string>();
  if (available) {
    for (const run of runs) {
      if (run.status === 'skipped') {
        warnings.add(runStatusText(run) ?? 'A sample was skipped.');
      } else if (runFinished(run.status) && run.status !== 'succeeded') {
        failures.add(
          failureText(run) ?? runStatusText(run) ?? `Sample run: ${runStatus(run.status).label}.`,
        );
      }
      for (const call of run.calls) {
        if (call.state === 'reported' && call.operation === 'tool' && call.code === 'stop') {
          warnings.add('A sample stopped at a tool call. Later steps were not checked.');
        }
        if (call.state === 'failed') {
          const reason = callError(call) ?? call.code?.replaceAll('_', ' ');
          warnings.add(`${operationText(call.operation)} failed${reason ? `: ${reason}` : '.'}`);
        }
      }
    }
  }
  let outcome: { label: string; tone: Tone } = { label: 'Unavailable', tone: 'neutral' };
  if (failures.size) outcome = { label: 'Failed', tone: 'error' };
  else if (pollError) outcome = { label: 'Update failed', tone: 'error' };
  else if (warnings.size) outcome = { label: 'Warning', tone: 'pending' };
  else if (running) outcome = { label: 'Running', tone: 'pending' };
  else if (sampled) outcome = { label: 'Passed', tone: 'success' };

  const missing = cleared
    ? 'The dry run’s results are no longer kept.'
    : available
      ? 'No samples ran.'
      : preview !== null
        ? 'The attached dry run is unavailable.'
        : prepared
          ? 'No dry run attached.'
          : 'No stored dry run.';
  return (
    <section
      aria-label="Dry run"
      className="flex flex-col gap-2 border-t border-border pt-3 [overflow-wrap:anywhere]"
    >
      <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="text-sm font-medium">Dry run</h3>
        <Badge tone={outcome.tone}>{outcome.label}</Badge>
        {sampled ? (
          <Muted small>
            {runs.length} {runs.length === 1 ? 'sample' : 'samples'}
          </Muted>
        ) : null}
        {running && !pollError && (failures.size > 0 || warnings.size > 0) ? (
          <Muted small>Still running</Muted>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        {count ? <Muted small>{count}</Muted> : null}
        {running || sampled ? (
          <Muted small>
            {enrollment ? 'Covers the enrollment’s start step only. ' : ''}
            Writes and tool calls are reported only.
            {manifest.uses.model ? ' Model responses can vary between runs.' : ''}
          </Muted>
        ) : (
          <Muted small>
            {missing}{' '}
            {enrollment
              ? 'Ask the agent for a preview of the enrollment’s start step.'
              : 'An admin can test this version before approving.'}
          </Muted>
        )}
        {available && age > DAY && newest !== undefined ? (
          <Muted small>
            Last ran <RelativeTime at={new Date(newest).toISOString()} /> on the data available
            then.
          </Muted>
        ) : null}
      </div>
      {pollError ? <Notice error>Couldn’t follow this dry run: {pollError}</Notice> : null}
      {failures.size ? (
        <Notice error>
          {[...failures].map((issue) => (
            <p key={issue}>{issue}</p>
          ))}
        </Notice>
      ) : null}
      {warnings.size ? (
        <Notice warning>
          {[...warnings].map((issue) => (
            <p key={issue}>{issue}</p>
          ))}
        </Notice>
      ) : null}
      {sampled ? (
        <Disclosure summary="Show dry-run details">
          <div className="border-t border-border p-3">
            <DryRunList runs={runs} done={preview.done} />
          </div>
        </Disclosure>
      ) : null}
    </section>
  );
}

/**
 * A dry run of one version (routines spec §5.2, item 5): the code runs on a
 * few recent records, its writes and tool calls are reported, not made. It
 * is how an admin sees a version fail before approving it.
 */
export function DryRunDialog({
  version,
  onClose,
}: {
  version: RoutineVersionView;
  onClose: () => void;
}) {
  const { session } = useWorkspace();
  const enrollment = version.manifest.when.kind === 'enrollment';
  const [sample, setSample] = useState('{}');
  const sampleId = useId();
  const start = useMutation({
    mutationFn: () => {
      let sampleInput: EnrollmentInput | undefined;
      if (enrollment) {
        try {
          sampleInput = enrollmentInputSchema.parse(JSON.parse(sample));
        } catch {
          throw new Error('Enter a valid JSON object for the sample input.');
        }
      }
      return api.previewRoutine({
        manifest: version.manifest,
        code: version.code,
        ...(sampleInput ? { sampleInput } : {}),
      });
    },
  });
  const previewId = start.data?.previewId ?? null;
  const preview = useQuery({
    queryKey: [...routinesKey(session.workspace.id), 'preview', previewId],
    queryFn: ({ signal }) => api.routinePreview(previewId as string, signal),
    enabled: !!previewId,
    refetchInterval: (query) => (query.state.data?.done ? false : 2000),
  });
  const started = start.isPending || !!start.data;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Dry run of version ${version.number}`}
    >
      {!started ? (
        <Stack>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
            <li>It runs the code on up to five recent records.</li>
            <li>Its writes and tool calls are reported, not made. Nothing changes.</li>
            <li>
              It asks the model for real, if the routine uses one. Those calls count toward the
              workspace’s daily model calls.
            </li>
          </ul>
          {enrollment && (
            <div className="space-y-1">
              <label htmlFor={sampleId} className="block text-sm font-medium">
                Sample enrollment input (JSON)
              </label>
              <textarea
                id={sampleId}
                rows={5}
                value={sample}
                onChange={(event) => setSample(event.target.value)}
                className="w-full rounded-md border border-border bg-background p-2 font-mono text-sm"
              />
            </div>
          )}
          {start.error ? <Notice error>{errorText(start.error, 'start a dry run')}</Notice> : null}
          <Row>
            <Button variant="primary" onClick={() => start.mutate()}>
              Start the dry run
            </Button>
            <Button onClick={onClose}>Cancel</Button>
          </Row>
        </Stack>
      ) : !start.data ? (
        <Loading>Starting the dry run…</Loading>
      ) : !start.data.valid ? (
        <Stack>
          <Notice error>The code does not pass Retainer’s checks, so it cannot run.</Notice>
          <Problems problems={start.data.problems} />
          <Row>
            <Button onClick={onClose}>Close</Button>
          </Row>
        </Stack>
      ) : (
        <Stack>
          {start.data.matched !== undefined ? (
            <Matched count={start.data.matched} when={version.manifest.when} />
          ) : null}
          {!previewId ? (
            <Empty quiet title="No matching records to dry-run." />
          ) : preview.error ? (
            <Notice error>{errorText(preview.error, 'see a dry run')}</Notice>
          ) : !preview.data ? (
            <Loading>Waiting for the dry run…</Loading>
          ) : (
            <DryRunList runs={preview.data.runs} done={preview.data.done} />
          )}
          <Row>
            <Button onClick={onClose}>Close</Button>
          </Row>
        </Stack>
      )}
    </Dialog>
  );
}

function Matched({ count, when }: { count: number; when: RoutineVersionView['manifest']['when'] }) {
  if (when.kind === 'schedule' && !when.object)
    return <Muted small>This schedule runs once per tick.</Muted>;
  const records = count === 1 ? '1 record matches' : `${count.toLocaleString()} records match`;
  const window =
    when.kind === 'record' ? ' among records with a matching change in the last 30 days' : '';
  return (
    <Muted small>
      {records} the routine’s criteria now{window}.
    </Muted>
  );
}

export function Problems({ problems }: { problems: RoutineProblem[] }) {
  return (
    <ul aria-label="Problems" className="flex list-disc flex-col gap-1 pl-5 text-sm">
      {problems.map((problem) => (
        <li key={`${problem.part}:${problem.at ?? ''}:${problem.code}`}>
          {problem.at ? `${problem.at}: ` : ''}
          {problem.message}
        </li>
      ))}
    </ul>
  );
}

/** A preview's stored runs, as the dialog and a chat's draft card show them. */
export function DryRunList({ runs, done }: { runs: RoutineRunView[]; done: boolean }) {
  return (
    <Stack>
      {runs.map((run) => (
        <DryRun key={run.id} run={run} />
      ))}
      {done ? null : <Loading>Still running…</Loading>}
    </Stack>
  );
}

function DryRun({ run }: { run: RoutineRunView }) {
  const { label, tone } = runStatus(run.status);
  const finished = runFinished(run.status);
  const failure = failureText(run);
  return (
    <section
      aria-label={`Dry run on ${run.recordId ?? 'no record'}`}
      className="flex flex-col gap-2"
    >
      <Row>
        <Badge tone={tone}>{label}</Badge>
        {run.recordId ? (
          <span className="text-sm">
            <RecordName id={run.recordId} />
          </span>
        ) : (
          <Muted small>Without a record</Muted>
        )}
      </Row>
      {failure ? <Notice error>{failure}</Notice> : null}
      {run.status === 'skipped' ? (
        <Muted small>{runStatusText(run)}</Muted>
      ) : run.calls.length ? (
        <Calls calls={run.calls} finished={finished} label="Dry run calls" />
      ) : finished ? (
        <Muted small>It made no calls.</Muted>
      ) : null}
    </section>
  );
}
