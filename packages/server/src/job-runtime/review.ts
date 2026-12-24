import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import {
  type AccessItem,
  type Allowed,
  GOOGLE_CALENDAR_REGISTRATION_ID,
  jobGrantCeiling,
  type JobGrantCeiling as PresentedGrant,
  RESEND_INBOX_REGISTRATION_ID,
  type RecordAction,
  type ToolRole,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import { canDecide, currentCliRole } from '../db/cli.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { jobCliIdentity } from './cli-access.js';
import { missedStart, startTimePassed } from './start-time.js';
import type { JobGrantCeiling, JobVersion, JobView, PlanKind } from './types.js';

export function canEditJobPlan(
  plan: { kind: PlanKind; owner_user_id: string | null },
  userId: string | null,
  admin: boolean,
) {
  return plan.kind === 'shared' ? admin : userId !== null && plan.owner_user_id === userId;
}

const recordPermission = new Map<string, { label: string; actions: RecordAction[] }>([
  ['records.get', { label: 'Read', actions: ['read'] }],
  ['records.query', { label: 'Search', actions: ['search'] }],
  ['records.upsert', { label: 'Create or update', actions: ['create', 'update'] }],
  ['records.patch', { label: 'Update', actions: ['update'] }],
  ['records.remember', { label: 'Remember facts about', actions: ['remember'] }],
]);

const toolPermission = new Map<string, { label: string; role: ToolRole }>([
  [`${gmailRegistrationId}:gmail_send_email`, { label: 'Send Gmail messages', role: 'email_send' }],
  [
    `${RESEND_INBOX_REGISTRATION_ID}:inbox_send_email`,
    { label: 'Send email from the workspace inbox', role: 'email_send' },
  ],
  [
    `${RESEND_INBOX_REGISTRATION_ID}:inbox_reply`,
    { label: 'Reply to email in the workspace inbox', role: 'email_send' },
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_create_event`,
    { label: 'Create Google Calendar events', role: 'calendar_book' },
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_update_event`,
    { label: 'Update Google Calendar events', role: 'calendar_move' },
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_cancel_event`,
    { label: 'Cancel Google Calendar events', role: 'calendar_cancel' },
  ],
]);

export function toolRole(registrationId: string, operation: string) {
  return toolPermission.get(`${registrationId}:${operation}`)?.role ?? null;
}

/** `registration:operation` of every tool that emails a person. */
export const EMAIL_TOOLS = [...toolPermission].flatMap(([key, { role }]) =>
  role === 'email_send' ? [key] : [],
);

/** The channel an email arrives on from each source that also sends: Gmail's own, or its extension's. */
export const EMAIL_EVENT_CHANNELS = [
  'gmail',
  ...new Set(EMAIL_TOOLS.map((tool) => `source:${tool.slice(0, tool.lastIndexOf(':'))}`)),
];

/** Project roles when reading a grant; they are derived from tool identity, never stored authority. */
export function presentGrant(grant: JobGrantCeiling): PresentedGrant {
  return {
    ...jobGrantCeiling.parse(grant),
    tools: grant.tools.map((tool) => ({
      ...tool,
      role: toolRole(tool.registrationId, tool.operation),
    })),
  };
}

export function jobAccess(
  schema: CompiledSchema,
  grant: JobGrantCeiling,
  sendsFrom?: { accounts: { registrationId: string; label: string }[]; fallback?: string },
  externalItems: AccessItem[] = [],
): AccessItem[] {
  const items: AccessItem[] = [];
  for (const { operation, objectTypeId } of grant.records) {
    const permission = recordPermission.get(operation);
    if (!permission) continue;
    const object = schema.objectsById.get(objectTypeId)?.state.labelPlural ?? objectTypeId;
    items.push({
      kind: 'records',
      objectTypeId,
      object,
      actions: permission.actions,
      text: `${permission.label} ${object}`,
    });
  }
  for (const { operation, effectClass, registrationId, connection } of grant.tools) {
    const permission = toolPermission.get(`${registrationId}:${operation}`);
    const label = permission?.label ?? operation;
    const account =
      effectClass === 'send' && sendsFrom
        ? (sendsFrom.accounts.find((entry) => entry.registrationId === registrationId)?.label ??
          (connection === 'member' ? sendsFrom.fallback : undefined))
        : undefined;
    items.push({
      kind: 'tool',
      registrationId,
      operation,
      label,
      role: permission?.role ?? null,
      account: account ?? null,
      text: account ? `${label} from ${account}` : label,
    });
  }
  items.push(...externalItems);
  if (grant.fence) {
    const field = grant.fence.calendarEntryField;
    const contacts = grant.fence.outsideContacts
      ?.map(({ name, email }) => `${name} <${email}>`)
      .join(', ');
    const recipients = contacts
      ? `Email may also go to ${contacts}. The assignment can read and answer replies matched to its sends. Calls, WhatsApp and calendar guests remain family only.`
      : 'Recipients limited to family.';
    const calendarEntryLabel = field
      ? (schema.fieldOwners.get(field)?.fieldsById.get(field)?.label ??
        'the approved appointment field')
      : undefined;
    items.push({
      kind: 'fence',
      ...grant.fence,
      calendarEntryLabel,
      text: `Family only (focus${grant.fence.family.length ? ` and ${grant.fence.family.join(', ')}` : ''} and their related records). ${recipients}${calendarEntryLabel ? ` Move guestless family bookings referenced by ${calendarEntryLabel}` : ''}`,
    });
  }
  if (grant.calendar)
    items.push({
      kind: 'calendar_read',
      calendars: grant.fence ? 'availability' : 'meetings',
      text: grant.fence
        ? 'Read calendar free/busy and coverage'
        : 'Read calendar availability and meetings',
    });
  if (grant.model) items.push({ kind: 'model', text: 'Use a model' });
  return items;
}

/**
 * A version's content never changes, so its id already pins the name and
 * description. They stay out of the digest so consents given before versions
 * had names still match.
 */
type ReviewVersion = {
  id: string;
  plan_id: string;
  goal: string;
  completion_criteria: string;
  source_digest: string;
  sdk_version: string;
  input_schema: unknown;
  intent_steps: unknown;
  grant_ceiling: unknown;
  limits: unknown;
  record_action?: unknown;
  rules?: unknown;
};

export function jobReviewDigest(version: ReviewVersion) {
  return requestHash({
    id: version.id,
    planId: version.plan_id,
    goal: version.goal,
    completionCriteria: version.completion_criteria,
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    inputSchema: version.input_schema,
    steps: version.intent_steps,
    grant: version.grant_ceiling,
    limits: version.limits,
    ...(version.record_action ? { recordAction: version.record_action } : {}),
    ...(version.rules ? { rules: version.rules } : {}),
  });
}

/** What an owner's consent to a plan covers, apart from its limits and start rules. */
export function jobConsentUse(
  version: Pick<
    JobVersion,
    'input_schema' | 'intent_steps' | 'grant_ceiling' | 'record_action' | 'rules'
  >,
) {
  return requestHash({
    input: version.input_schema,
    intent: Object.values(version.intent_steps).map(requestHash).sort(),
    authority: version.grant_ceiling,
    action: version.record_action?.objectTypeId ?? null,
    rules: version.rules,
  });
}

export const allowed = (error?: AppError): Allowed =>
  error ? { ok: false, code: error.code } : { ok: true };

export async function jobControlRole(tx: Tx, caller: Caller, scope: 'write' | 'admin') {
  const cli = jobCliIdentity(caller);
  if (cli) {
    const role = await currentCliRole(tx, caller.workspaceId, cli);
    const elevated = scope === 'admin' && (await canDecide(tx, cli, 'admin'));
    return {
      canWrite: (scope === 'write' || elevated) && (role === 'editor' || role === 'admin'),
      // Just as controlMember, job-level CLI controls act on its own jobs.
      admin: elevated && role === 'admin',
      userId: cli.userId,
    };
  }
  if (caller.trusted)
    return {
      canWrite: caller.scopes.includes('write') || caller.scopes.includes('admin'),
      admin: caller.scopes.includes('admin'),
      userId: caller.userId ?? null,
    };
  const human =
    !caller.staff &&
    !caller.agent &&
    caller.actor.type === 'user' &&
    !!caller.userId &&
    caller.person?.check.kind === 'session';
  return {
    canWrite: human && (caller.scopes.includes('admin') || caller.scopes.includes('write')),
    admin: human && caller.scopes.includes('admin'),
    userId: caller.userId ?? null,
  };
}

export function jobRetryError(
  job: Pick<JobView, 'state' | 'start_at' | 'runs_started' | 'expires_at' | 'failing_since'>,
  now: Date,
) {
  if (!job.failing_since || job.state === 'running')
    return new AppError(
      409,
      'job_not_failing',
      'only a job that has an error and is not running now can be retried',
    );
  if (missedStart(job, now)) return startTimePassed();
  if (job.expires_at <= now)
    return new AppError(409, 'job_time_limit', 'the job has reached its time limit');
}

export function jobControlError(
  identity: { canWrite: boolean; admin: boolean; userId: string | null },
  principal: string | null,
) {
  if (!identity.canWrite)
    return forbidden('the workspace role cannot make this job control decision');
  if (!identity.admin && principal !== identity.userId) return notFound('job');
}

type ControlledPlan = { kind: string; status: string; active_version_id: string | null };

export const staleVersion = () =>
  new AppError(409, 'stale_version', 'the plan version has changed');

export function sharedVersionError(
  plan: ControlledPlan,
  versionId: string | null,
  statuses: readonly string[],
) {
  if (
    plan.kind !== 'shared' ||
    !statuses.includes(plan.status) ||
    !versionId ||
    plan.active_version_id !== versionId
  )
    return staleVersion();
}

/** A plan whose jobs an admin can control: paused counts, archived and draft do not. */
export const controllablePlans = ['active', 'paused'] as const;

export function planControlError(identity: { admin: boolean }, plan: ControlledPlan) {
  if (!identity.admin) return forbidden('the workspace role cannot make this job control decision');
  return sharedVersionError(plan, plan.active_version_id, controllablePlans);
}
