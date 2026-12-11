import type { JobLimits, JobPlanVersion, PreparedJob, PreparedJobBatch } from '@retainer/shared';
import type { ReactNode } from 'react';
import { api } from '../../api/client.js';
import { Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { limitsText } from './plain.js';

type JobApprovalDetails = {
  /** What is being approved, such as "Shared job plan" or "Version 2". */
  title: string;
  name: string;
  description?: string | null;
  goal: string;
  /** The triggers in plain words, each with anything said under it, such as its match count. */
  when?: readonly { text: readonly string[]; note?: ReactNode }[];
  /** The plan's rules in plain words: when a job stops, the gap between messages. */
  rules?: readonly string[];
  /** How many live jobs continue on this version once it is approved (§11.1). */
  liveJobs?: number;
  version?: string;
  baseVersion?: string;
  completion: string;
  instructions?: string;
  source?: string;
  focus?: string;
  member: string;
  accounts?: readonly string[];
  access: readonly string[];
  limits: JobLimits;
  /** What one send is called, such as "email"; null when the plan cannot send. */
  sendNoun?: string | null;
};

/** The approval details shared by single and batch Start cards. */
export function preparedDetails(prepared: Omit<PreparedJob, 'focus'>) {
  return {
    name: prepared.name,
    description: prepared.description,
    goal: prepared.goal,
    completion: prepared.completionCriteria,
    source: prepared.source,
    instructions: prepared.instructions,
    member: prepared.member.name,
    accounts: prepared.accounts.map(({ label }) => label),
    access: prepared.access,
    limits: prepared.limits,
  };
}

/** Whether the reviewer can still grant this version's account consent themselves. */
export const canGrantConsent = (
  grant: JobPlanVersion['consent'],
): grant is NonNullable<JobPlanVersion['consent']> & { canGrant: true; granted: false } =>
  !!grant?.canGrant && !grant.granted;

/** Grants the reviewer's own account consent when it is still missing, then approves. */
export async function approveWithConsent<T>(
  planId: string,
  version: Pick<JobPlanVersion, 'id' | 'consent'>,
  approve: () => Promise<T>,
) {
  const grant = version.consent;
  if (canGrantConsent(grant))
    await api.consentJobPlanVersion(planId, version.id, grant.bindingDigest);
  return approve();
}

/** The approve button's label, naming the consent it also grants. */
export const approveLabel = (withConsent: boolean) =>
  withConsent ? 'Allow account access and approve' : 'Approve version';

/** The accounts that the Access list does not already name as a sender. */
function otherAccounts(accounts: readonly string[] = [], access: readonly string[]) {
  return accounts
    .filter((label) => !access.some((entry) => entry.endsWith(` from ${label}`)))
    .join(', ');
}

/** The same immutable approval details are shown on a Start or shared-plan card. */
export function JobApproval({
  details,
  embedded = false,
  reviewing = true,
  actions,
  error,
  status,
  records,
  input,
}: {
  details: JobApprovalDetails;
  embedded?: boolean;
  reviewing?: boolean;
  actions?: ReactNode;
  error?: string;
  status?: string;
  records?: PreparedJobBatch['records'];
  input?: PreparedJobBatch['input'];
}) {
  const accounts = otherAccounts(details.accounts, details.access);
  return (
    <DraftCard
      actions={actions}
      notice={error ? <Notice error>{error}</Notice> : status ? <Notice>{status}</Notice> : null}
    >
      {!embedded ? (
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            <span>{details.title}</span>
            {details.version ? ` · Version ${details.version}` : null}
          </p>
          <h3 dir="auto" className="break-words font-semibold">
            {details.name}
          </h3>
          {details.description ? (
            <p dir="auto" className="mt-1 break-words text-sm text-muted-foreground">
              {details.description}
            </p>
          ) : null}
        </div>
      ) : null}
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_minmax(0,1fr)] [&>dt]:text-muted-foreground [&>dd]:min-w-0">
        {details.when?.length ? (
          <>
            <dt className="font-medium">When</dt>
            <dd>
              <ul className="space-y-2">
                {details.when.map((entry) => (
                  <li key={entry.text.join(' ')} className="space-y-0.5">
                    {entry.text.map((line) => (
                      <p key={line}>{line}</p>
                    ))}
                    {entry.note}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        <dt className="font-medium">Instructions</dt>
        <dd dir="auto" className="max-h-64 overflow-auto whitespace-pre-wrap break-words">
          {details.goal}
        </dd>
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
              <ul className="max-h-40 overflow-auto space-y-1">
                {records.map(({ id, label }) => (
                  <li key={id}>{label ?? 'Untitled record'}</li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        <dt className="font-medium">Acts for</dt>
        <dd className="break-words">{details.member}</dd>
        {accounts ? (
          <>
            <dt className="font-medium">Connected accounts</dt>
            <dd className="break-words">{accounts}</dd>
          </>
        ) : null}
        {details.rules ? (
          <>
            <dt className="font-medium">Rules</dt>
            <dd>
              {details.rules.length ? (
                <ul className="space-y-1">
                  {details.rules.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              ) : (
                'None. A job stops only when it finishes or reaches a limit.'
              )}
            </dd>
          </>
        ) : null}
        <dt className="font-medium">Limits</dt>
        <dd>{limitsText(details.limits, details.sendNoun)}</dd>
        {details.liveJobs ? (
          <>
            <dt className="font-medium">Live jobs</dt>
            <dd>
              {details.liveJobs === 1
                ? '1 live job continues on this version at its next run.'
                : `${details.liveJobs} live jobs continue on this version at their next run.`}
            </dd>
          </>
        ) : null}
        <dt className="font-medium">Access</dt>
        <dd className="min-w-0 break-words">
          <JobAccess access={details.access} />
        </dd>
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
        <details className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Agent instructions</summary>
          <p dir="auto" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            {details.instructions}
          </p>
        </details>
      ) : null}
      {details.baseVersion ? (
        <details className="text-sm">
          <summary className="cursor-pointer">Based on an earlier version</summary>
          <p className="break-all text-muted-foreground">{details.baseVersion}</p>
        </details>
      ) : null}
      {details.source ? (
        <details className="text-sm">
          <summary className="w-fit cursor-pointer font-medium">Plan code</summary>
          <pre dir="ltr" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            <code>{details.source}</code>
          </pre>
        </details>
      ) : null}
    </DraftCard>
  );
}

/** What a plan may read, change and send, one line each. */
export function JobAccess({ access }: { access: readonly string[] }) {
  if (!access.length) return <>No records or tools</>;
  return (
    <ul className="space-y-1">
      {access.map((entry) => (
        <li key={entry}>{entry}</li>
      ))}
    </ul>
  );
}
