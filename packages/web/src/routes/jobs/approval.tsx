import type { JobLimits, PreparedJob, PreparedJobBatch } from '@retainer/shared';
import type { ReactNode } from 'react';
import { Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';

type JobApprovalDetails = {
  title: string;
  goal: string;
  version?: string;
  baseVersion?: string;
  completion: string;
  instructions?: string;
  source?: string;
  focus?: string;
  member: string;
  account?: string;
  permissions: readonly string[];
  limits: JobLimits;
};

/** The approval details shared by single and batch Start cards. */
export function preparedDetails(prepared: Omit<PreparedJob, 'focus'>) {
  return {
    goal: prepared.goal,
    completion: prepared.completionCriteria,
    source: prepared.source,
    instructions: prepared.instructions,
    member: prepared.member.name,
    account: prepared.accounts.map(({ label }) => label).join(', '),
    permissions: prepared.permissions,
    limits: prepared.limits,
  };
}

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
  const { maxRuns, maxDays, maxSends, runSeconds } = details.limits;
  return (
    <DraftCard
      actions={actions}
      notice={error ? <Notice error>{error}</Notice> : status ? <Notice>{status}</Notice> : null}
    >
      <div>
        <h3 className="font-semibold">{details.title}</h3>
        <p
          dir="auto"
          className="mt-1 whitespace-pre-wrap break-words text-sm text-muted-foreground"
        >
          {details.goal}
        </p>
      </div>
      <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
        {details.version ? (
          <>
            <dt className="font-medium">Exact version</dt>
            <dd className="break-words">{details.version}</dd>
          </>
        ) : null}
        {details.baseVersion ? (
          <>
            <dt className="font-medium">Editing version</dt>
            <dd className="break-words">{details.baseVersion}</dd>
          </>
        ) : null}
        <dt className="font-medium">Finished when</dt>
        <dd dir="auto" className="whitespace-pre-wrap break-words">
          {details.completion}
        </dd>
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
        <dt className="font-medium">Acts for</dt>
        <dd className="break-words">{details.member}</dd>
        {details.account ? (
          <>
            <dt className="font-medium">Connected accounts</dt>
            <dd className="break-words">{details.account}</dd>
          </>
        ) : null}
        <dt className="font-medium">Limits</dt>
        <dd>
          {maxRuns} {maxRuns === 1 ? 'run' : 'runs'}, {maxDays} {maxDays === 1 ? 'day' : 'days'},{' '}
          {maxSends} {maxSends === 1 ? 'send' : 'sends'}
          {runSeconds ? ` · ${runSeconds}s per run` : ''}
        </dd>
        <dt className="font-medium">Permissions</dt>
        <dd className="min-w-0 break-words">{details.permissions.join(', ') || 'None'}</dd>
      </dl>
      {input && Object.keys(input).length ? (
        <details open={reviewing} className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Starting inputs</summary>
          <pre dir="ltr" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            {JSON.stringify(input, null, 2)}
          </pre>
        </details>
      ) : null}
      {details.instructions ? (
        <details open={reviewing} className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Agent instructions</summary>
          <p dir="auto" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            {details.instructions}
          </p>
        </details>
      ) : null}
      {details.source ? (
        <details open={reviewing} className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Plan code</summary>
          <pre dir="ltr" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            <code>{details.source}</code>
          </pre>
        </details>
      ) : null}
    </DraftCard>
  );
}
