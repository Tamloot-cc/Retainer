import {
  inputSchema,
  type JobPlanVersion,
  type JobPreviewInput,
  type JobPreviewReport,
} from '@retainer/shared';
import { skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { FlaskConical } from 'lucide-react';
import { useId, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Input, Label, Notice } from '../../ui/index.js';
import { objectLabel, useDebounced } from '../state.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey } from './model.js';

/**
 * A version's dry run. Without `onClose` it starts as a button that opens it;
 * with `onClose` it opens at once and closing hands control back.
 */
export function JobPreview({
  version,
  onClose,
}: {
  version: JobPlanVersion;
  onClose?: () => void;
}) {
  const { session } = useWorkspace();
  const [open, setOpen] = useState(!!onClose);
  const close = () => (onClose ? onClose() : setOpen(false));
  const [sample, setSample] = useState<{ id: string; label: string }>();
  const schema = inputSchema.safeParse(version.inputSchema);
  const preview = useMutation({
    mutationFn: (input: JobPreviewInput) => api.previewJob(version.planId, version.id, input),
  });
  const id = preview.data?.id;
  const result = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'preview', id],
    queryFn: id
      ? ({ signal }) => api.jobPreview(version.planId, version.id, id, signal)
      : skipToken,
    initialData: preview.data,
    refetchInterval: ({ state }) =>
      state.data?.status === 'queued' || state.data?.status === 'running' ? 1000 : false,
  });

  if (!schema.success) return null;
  if (!open)
    return (
      <Button
        touch
        className="ms-auto"
        aria-label={`Dry run v${version.number}`}
        onClick={() => setOpen(true)}
      >
        <FlaskConical size={15} aria-hidden />
        Dry run
      </Button>
    );
  const report = result.data;
  const pending = preview.isPending || report?.status === 'queued' || report?.status === 'running';
  return (
    <section aria-label="Dry run" className="w-full space-y-3 rounded-lg border border-border p-4">
      <h3 className="font-semibold">Dry run · Version {version.number}</h3>
      <p className="text-sm text-muted-foreground">
        Test with sample data. Nothing is sent or changed.
      </p>
      {report ? (
        <>
          <PreviewResult report={report} />
          {result.error ? (
            <div className="space-y-2">
              <Notice error>{result.error.message}</Notice>
              <Button type="button" variant="outline" onClick={() => void result.refetch()}>
                Refresh report
              </Button>
            </div>
          ) : null}
          {!pending ? (
            <div className="flex flex-wrap gap-2">
              <Button touch type="button" variant="outline" onClick={() => preview.reset()}>
                Dry run again
              </Button>
              <Button touch variant="ghost" onClick={close}>
                Close preview
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <SampleRecord sample={sample} onChange={setSample} />
          <JobInputForm
            schema={schema.data}
            onSubmit={(input) =>
              preview.mutate({ input, ...(sample ? { focusRecordId: sample.id } : {}) })
            }
          >
            {preview.error ? <Notice error>{preview.error.message}</Notice> : null}
            <div className="flex flex-wrap gap-2">
              <Button touch variant="primary" type="submit" disabled={pending}>
                {pending ? 'Queuing…' : 'Run preview'}
              </Button>
              <Button type="button" touch variant="ghost" disabled={pending} onClick={close}>
                Cancel
              </Button>
            </div>
          </JobInputForm>
        </>
      )}
    </section>
  );
}

const statusText = {
  queued: 'Dry run queued',
  running: 'Dry run in progress…',
  complete: 'Dry run completed',
  incomplete: 'Dry run reached a step that needs a live result',
  failed: 'Dry run failed',
} satisfies Record<JobPreviewReport['status'], string>;

function PreviewResult({ report }: { report: JobPreviewReport }) {
  const evidence = report.evidence;
  return (
    <div className="space-y-2">
      <Notice error={report.status === 'failed'}>{statusText[report.status]}</Notice>
      {evidence?.operations.length ? (
        <ul className="space-y-1 text-sm">
          {evidence.operations.map(({ operation, disposition }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: A settled report is immutable and can repeat the same operation.
            <li key={`${index}:${operation}`}>
              <span className="break-words font-medium">{operation}</span>
              <span className="ml-2 text-muted-foreground">
                {disposition === 'sample_read' ? 'Read sample data' : 'Needs a live result'}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {evidence?.ending ? (
        <p className="text-sm">
          Result{' '}
          {evidence.ending === 'finish'
            ? '· Finish the job'
            : evidence.ending === 'wait'
              ? '· Wait for the next run'
              : '· Ask a question'}
        </p>
      ) : null}
      {evidence?.code || report.problems.length ? (
        <details className="text-sm" open={report.status === 'failed'}>
          <summary className="w-fit cursor-pointer font-medium">Details</summary>
          {evidence?.code ? <p>{evidence.code.replaceAll('_', ' ')}</p> : null}
          {report.problems.map((problem) => (
            <p key={problem}>{problem}</p>
          ))}
        </details>
      ) : null}
    </div>
  );
}

function SampleRecord({
  sample,
  onChange,
}: {
  sample: { id: string; label: string } | undefined;
  onChange: (sample?: { id: string; label: string }) => void;
}) {
  const { session, schema } = useWorkspace();
  const id = useId();
  const [text, setText] = useState('');
  const query = useDebounced(text.trim());
  const enabled = !sample && !!query && query === text.trim();
  const search = useQuery({
    queryKey: [session.workspace.id, 'search', 'job-preview', query],
    queryFn: ({ signal }) => api.search({ query, limit: 8 }, signal),
    enabled,
  });
  if (sample)
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="wrap-anywhere">Sample record · {sample.label}</span>
        <Button type="button" variant="outline" size="small" onClick={() => onChange()}>
          Remove sample
        </Button>
      </div>
    );
  const matches = [
    ...(search.data?.records ?? []).map(({ id, label, object }) => ({
      id,
      title: label,
      type: object,
      untitled: 'Untitled record',
    })),
    ...(search.data?.events ?? []).map(({ id, title, type }) => ({
      id,
      title,
      type,
      untitled: 'Untitled event',
    })),
  ];
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>Sample record (optional)</Label>
      <Input
        id={id}
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="Find a record…"
        autoComplete="off"
      />
      {enabled && search.error ? <Notice error>{search.error.message}</Notice> : null}
      {enabled && search.data ? (
        <ul className="space-y-1">
          {matches.map(({ id, title, type, untitled }) => (
            <li key={id}>
              <Button
                type="button"
                variant="outline"
                size="small"
                touch
                className="h-auto min-h-8 max-w-full justify-start py-1.5 text-start whitespace-normal wrap-anywhere"
                onClick={() => {
                  onChange({ id, label: title ?? objectLabel(schema, type) });
                  setText('');
                }}
              >
                <span>
                  {title ?? untitled}{' '}
                  <span className="text-muted-foreground">{objectLabel(schema, type)}</span>
                </span>
              </Button>
            </li>
          ))}
          {!matches.length ? (
            <li className="text-sm text-muted-foreground">No matching records or events.</li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
