import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JobBulkStartReceipt, JobPlanVersion, PreparedJobBatch } from '@retainer/shared';
import { useMutation, useQueries } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { Notice } from '../../ui/index.js';
import { OperationFailure, PartialStopError } from '../automations/failure.js';
import { englishI18n } from '../records/words.js';
import { Decide, DecisionRows, DoneStrip, linkClass } from './decision.js';
import { inputRows } from './input-fields.js';
import { jobsKey, useRefreshJobs, useVersionWords } from './model.js';
import { countFocus, shortLimitsText } from './plain.js';

/** "Start 3 jobs", or "Start job" for one. */
export const startJobsLabel = (n: number, i18n = englishI18n()) =>
  n === 1 ? translate(i18n)`Start job` : translate(i18n)`Start ${n} jobs`;

/** What a batch asks, in words: the question, what each job does and whose account it uses. */
export function useBatchWords(evidence: PreparedJobBatch, version: JobPlanVersion | undefined) {
  const { t, i18n } = useLingui();
  const { member, accounts, description, goal, records } = evidence;
  const name = isolate(evidence.name);
  const words = useVersionWords(version, {
    member: member.name,
    accounts: accounts.map(({ label }) => label),
  });
  const who = countFocus(words.focus, records.length);
  return {
    ...words,
    who,
    question: t`Start ${name} for ${who}?`,
    does: `${description ?? goal}${accounts.length ? t` From ${isolate(member.name)}’s account.` : ''}`,
    summary: [
      ...inputRows(evidence.input, i18n),
      ...(words.abilities.length ? [{ label: t`Can do`, value: words.abilities.join(' ') }] : []),
      {
        label: t`Each ${words.focus.one}`,
        value: shortLimitsText(evidence.limits, words.send, i18n),
      },
    ],
  };
}

/** The records a batch starts on, each starting at once. */
export function BatchRecords({
  records,
  label,
}: {
  records: PreparedJobBatch['records'];
  label: string;
}) {
  const { t, i18n } = useLingui();
  return (
    <ul
      aria-label={label}
      className="max-h-96 divide-y divide-border overflow-y-auto rounded-xl border border-border text-sm"
    >
      {records.map(({ id, label }) => (
        <li key={id} className="flex min-h-12 items-center justify-between gap-4 px-4 py-3">
          <bdi className="min-w-0 font-medium wrap-anywhere">{label ?? t`Untitled record`}</bdi>
          <span className="shrink-0 text-muted-foreground">
            <Trans>Starts at once</Trans>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The batch's decision inside a dialog that already names the action. */
export function JobBatchApproval({
  evidence,
  version,
  pending,
  error,
  startLabel,
  status,
  onStart,
  cancel,
}: {
  evidence: PreparedJobBatch;
  version: JobPlanVersion | undefined;
  pending: boolean;
  error: Error | null;
  startLabel?: string;
  status?: string;
  onStart: () => void;
  cancel?: ReactNode;
}) {
  const { i18n } = useLingui();
  const n = evidence.records.length;
  const words = useBatchWords(evidence, version);
  return (
    <section aria-label={words.question} className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-1 wrap-anywhere">
        <h3 className="font-semibold">{words.question}</h3>
        <p dir="auto" className="text-muted-foreground">
          {words.does}
        </p>
      </div>
      <BatchRecords records={evidence.records} label={words.focus.title} />
      <DecisionRows rows={words.summary} />
      {error ? (
        <Notice error>{<OperationFailure error={error} />}</Notice>
      ) : status ? (
        <p role="status" className="font-medium">
          {status}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
        {cancel}
        <Decide disabled={pending} onClick={onStart}>
          {startLabel ?? startJobsLabel(n, i18n)}
        </Decide>
      </div>
    </section>
  );
}

/** What started, each job by its record, with a way to stop them all again. */
export function JobBatchStarted({
  receipt,
  records = [],
  undoable = false,
}: {
  receipt: JobBulkStartReceipt;
  records?: PreparedJobBatch['records'];
  /** Just started here, so Undo is offered. */
  undoable?: boolean;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const refresh = useRefreshJobs();
  const labels = new Map(records.map(({ id, label }) => [id, label]));
  const missing = receipt.items.filter(({ recordId }) => !labels.has(recordId));
  const jobs = useQueries({
    queries: missing.map(({ jobId }) => ({
      queryKey: [...jobsKey(session.workspace.id), jobId],
      queryFn: ({ signal }) => api.job(jobId, signal),
    })),
  });
  for (const [index, result] of jobs.entries()) {
    const recordId = missing[index]?.recordId;
    if (recordId && result.data?.focus) labels.set(recordId, result.data.focus.label);
  }
  // Stopped jobs stay stopped, so a retry only asks for the ones that failed.
  const [stopped, setStopped] = useState<ReadonlySet<string>>(new Set());
  const stop = useMutation({
    mutationFn: async () => {
      const left = receipt.items.filter(({ jobId }) => !stopped.has(jobId));
      const results = await Promise.allSettled(
        left.map(async ({ jobId }) => {
          await api.stopJob(jobId);
          return jobId;
        }),
      );
      const done = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      setStopped((current) => new Set([...current, ...done]));
      if (done.length < left.length) throw new PartialStopError(left.length - done.length);
    },
    onSettled: refresh,
  });
  const n = receipt.items.length;
  return (
    <div className="flex flex-col gap-3">
      {stop.isSuccess ? (
        <DoneStrip>
          {n === 1 ? t`Stopped it.` : t`Stopped all ${n} jobs.`}{' '}
          <Trans>Anything already sent stays sent.</Trans>
        </DoneStrip>
      ) : (
        <DoneStrip
          undo={
            undoable
              ? { run: () => stop.mutate(), pending: stop.isPending, error: stop.error }
              : undefined
          }
        >
          {n === 1 ? t`Job started.` : t`${n} jobs started.`}
        </DoneStrip>
      )}
      <ul className="flex flex-col gap-1 text-sm">
        {receipt.items.map(({ jobId, recordId }, index) => (
          <li key={jobId}>
            <Link className={linkClass} to="/jobs/$jobId" params={{ jobId }}>
              <bdi>
                {labels.get(recordId) ?? (n === 1 ? t`Open job` : t`Open job ${index + 1}`)}
              </bdi>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
