import type { PreparedJobBatch } from '@retainer/shared';
import type { ReactNode } from 'react';
import { Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';

type JobApprovalDetails = {
  title: string;
  goal: string;
  completion: string;
  instructions?: string;
  source?: string;
  input?: string;
  focus?: string;
  member: string;
  account?: string;
  trigger?: string;
  permissions: readonly string[];
  limits: { runs: number; days: number; sends: number };
};

/** The same immutable approval details are shown on a Start or shared-plan card. */
export function JobApproval({
  details,
  reviewing = true,
  actions,
  error,
  status,
  records,
  input,
}: {
  details: JobApprovalDetails;
  reviewing?: boolean;
  actions?: ReactNode;
  error?: string;
  status?: string;
  records?: PreparedJobBatch['records'];
  input?: PreparedJobBatch['input'];
}) {
  return (
    <DraftCard
      actions={actions}
      notice={error ? <Notice error>{error}</Notice> : status ? <Notice>{status}</Notice> : null}
    >
      <div>
        <h3 className="font-semibold">{details.title}</h3>
        <p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{details.goal}</p>
      </div>
      <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
        <dt className="font-medium">Finished when</dt>
        <dd className="whitespace-pre-wrap break-words">{details.completion}</dd>
        {details.focus ? (
          <>
            <dt className="font-medium">Works on</dt>
            <dd className="break-words">{details.focus}</dd>
          </>
        ) : null}
        {records?.length ? (
          <>
            <dt className="font-medium">Works on</dt>
            <dd>
              <ul className="space-y-1">
                {records.map(({ id, label }) => (
                  <li key={id}>{label ?? 'Untitled record'}</li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        {details.trigger ? (
          <>
            <dt className="font-medium">Starts when</dt>
            <dd className="break-words">{details.trigger}</dd>
          </>
        ) : null}
        <dt className="font-medium">Acts for</dt>
        <dd className="break-words">{details.member}</dd>
        {details.account ? (
          <>
            <dt className="font-medium">Sends from</dt>
            <dd className="break-words">{details.account}</dd>
          </>
        ) : null}
        <dt className="font-medium">Limits</dt>
        <dd>
          {details.limits.runs} {details.limits.runs === 1 ? 'run' : 'runs'}, {details.limits.days}{' '}
          {details.limits.days === 1 ? 'day' : 'days'}, {details.limits.sends}{' '}
          {details.limits.sends === 1 ? 'send' : 'sends'}
        </dd>
        <dt className="font-medium">Permissions</dt>
        <dd className="min-w-0 break-words">{details.permissions.join(', ') || 'None'}</dd>
      </dl>
      {input && Object.keys(input).length ? (
        <details className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Job inputs</summary>
          <pre className="mt-2 whitespace-pre-wrap break-words">
            {JSON.stringify(input, null, 2)}
          </pre>
        </details>
      ) : null}
      {details.instructions ? (
        <details open={reviewing} className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Agent instructions</summary>
          <p className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            {details.instructions}
          </p>
        </details>
      ) : null}
      {details.input ? (
        <details open={reviewing} className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Starting inputs</summary>
          <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            {details.input}
          </pre>
        </details>
      ) : null}
      {details.source ? (
        <details open={reviewing} className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Plan code</summary>
          <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            <code>{details.source}</code>
          </pre>
        </details>
      ) : null}
    </DraftCard>
  );
}
