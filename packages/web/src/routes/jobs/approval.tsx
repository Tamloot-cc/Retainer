import type {
  JobLimits,
  JobPlanVersion,
  JobStartAt,
  PreparedJob,
  PreparedJobBatch,
} from '@retainer/shared';
import { Fragment, type ReactNode } from 'react';
import { api } from '../../api/client.js';
import { Notice } from '../../ui/index.js';
import { Instructions, ReviewFields } from '../agent/automation.js';
import { DraftCard } from '../agent/draft-card.js';
import { fieldLabel } from './input-fields.js';
import { limitsText } from './plain.js';
import { JobStartWindow, jobTimingCopy } from './start-window.js';

type JobApprovalDetails = {
  /** What is being approved, such as "Shared job plan" or "Version 2". */
  title: string;
  name: string;
  description?: string | null;
  goal: string;
  /** The triggers in plain words, each with anything said under it, such as its match count. */
  when?: readonly { text: readonly string[]; summary?: string; note?: ReactNode }[];
  startAt?: JobStartAt | null;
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

function inputText(value: unknown) {
  if (value === null) return 'No value';
  if (typeof value === 'string') return value || 'Empty text';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return JSON.stringify(value, null, 2);
}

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
export function otherAccounts(accounts: readonly string[] = [], access: readonly string[]) {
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
  const timing = jobTimingCopy();
  const concise = !embedded && !!details.description && details.description !== details.goal;
  const instructions = (
    <>
      <dt>Instructions</dt>
      <dd dir="auto" className="whitespace-pre-wrap">
        <Instructions text={details.goal} />
      </dd>
      <dt>Finished when</dt>
      <dd dir="auto" className="whitespace-pre-wrap">
        {details.completion}
      </dd>
    </>
  );
  const rules = details.rules?.length ? (
    <>
      <dt>Rules</dt>
      <dd>
        <ul className="space-y-1">
          {details.rules.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </dd>
    </>
  ) : null;
  const fields = (
    <>
      <ReviewFields>
        {!concise && instructions}
        {details.startAt !== undefined && (
          <>
            <dt>{details.startAt ? timing.timing : timing.start}</dt>
            <dd>{details.startAt ? <JobStartWindow startAt={details.startAt} /> : timing.now}</dd>
          </>
        )}
        {details.when?.length ? (
          <>
            <dt>When</dt>
            <dd>
              <ul className="space-y-2">
                {details.when.map((entry) => (
                  <li key={entry.text.join(' ')} className="space-y-0.5">
                    {entry.summary ? (
                      <details>
                        <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
                          {entry.summary}
                        </summary>
                        {entry.text.map((line) => (
                          <p key={line}>{line}</p>
                        ))}
                      </details>
                    ) : (
                      entry.text.map((line) => <p key={line}>{line}</p>)
                    )}
                    {entry.note}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        {details.focus ? (
          <>
            <dt>Works on</dt>
            <dd className="break-words">{details.focus}</dd>
          </>
        ) : null}
        {records?.length ? (
          <>
            <dt>Works on</dt>
            <dd>
              <ul className="max-h-40 overflow-auto space-y-1">
                {records.map(({ id, label }) => (
                  <li key={id}>{label ?? 'Untitled record'}</li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        <dt>Acts for</dt>
        <dd className="break-words">{details.member}</dd>
        {accounts ? (
          <>
            <dt>Connected accounts</dt>
            <dd className="break-words">{accounts}</dd>
          </>
        ) : null}
        {!concise && rules}
        <dt>Limits</dt>
        <dd>{limitsText(details.limits, details.sendNoun)}</dd>
        {details.liveJobs !== undefined ? (
          <>
            <dt>Live jobs</dt>
            <dd>
              {details.liveJobs === 0
                ? 'No live jobs will adopt this change.'
                : details.liveJobs === 1
                  ? '1 live job continues on this version at its next run.'
                  : `${details.liveJobs} live jobs continue on this version at their next run.`}
            </dd>
          </>
        ) : null}
        <dt>Access</dt>
        <dd className="min-w-0 break-words">
          <JobAccess access={details.access} />
        </dd>
      </ReviewFields>
      {concise && (
        <details className="space-y-2 text-sm">
          <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
            {rules ? 'Instructions and rules' : 'Instructions and completion'}
          </summary>
          <ReviewFields>
            {instructions}
            {rules}
          </ReviewFields>
        </details>
      )}
      {input && Object.keys(input).length ? (
        <details open={reviewing} className="text-sm">
          <summary className="w-fit cursor-pointer font-medium pointer-coarse:min-h-11">
            Starting inputs
          </summary>
          <div className="mt-2">
            <ReviewFields>
              {Object.entries(input).map(([key, value]) => (
                <Fragment key={key}>
                  <dt>{fieldLabel(key)}</dt>
                  <dd dir="auto" className="whitespace-pre-wrap">
                    {inputText(value)}
                  </dd>
                </Fragment>
              ))}
            </ReviewFields>
          </div>
        </details>
      ) : null}
      {details.instructions ? (
        <details className="text-sm">
          <summary className="w-fit cursor-pointer font-medium pointer-coarse:min-h-11">
            Agent instructions
          </summary>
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
          <summary className="w-fit cursor-pointer font-medium pointer-coarse:min-h-11">
            Plan code
          </summary>
          <pre dir="ltr" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
            <code>{details.source}</code>
          </pre>
        </details>
      ) : null}
    </>
  );
  return (
    <DraftCard
      actions={actions}
      notice={
        error ? (
          <Notice error>{error}</Notice>
        ) : status ? (
          <p role="status" className="text-sm font-medium">
            {status}
          </p>
        ) : null
      }
    >
      {!embedded && (
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            <span>{details.title}</span>
            {details.version ? ` · Version ${details.version}` : null}
          </p>
          <h3 dir="auto" className="wrap-anywhere font-semibold">
            {details.name}
          </h3>
          {concise && (
            <p dir="auto" className="mt-1 wrap-anywhere text-sm text-muted-foreground">
              {details.description}
            </p>
          )}
        </div>
      )}
      {reviewing ? (
        fields
      ) : (
        <details className="space-y-3 text-sm">
          <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
            Review details
          </summary>
          {fields}
        </details>
      )}
    </DraftCard>
  );
}

/** What a plan may read, change and send, one line each. */
export function JobAccess({ access }: { access: readonly string[] }) {
  if (!access.length) return <>No records or tools</>;
  return (
    <ul className="space-y-1">
      {access.map((entry) => (
        <li
          key={entry}
          className="max-w-prose whitespace-pre-wrap [overflow-wrap:anywhere] [unicode-bidi:plaintext]"
        >
          {entry}
        </li>
      ))}
    </ul>
  );
}
