import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { requestHash } from '../idempotency.js';
import type { CompiledSchema } from '../schema/compiled.js';
import type { JobGrantCeiling, PlanKind } from './types.js';

export function canEditJobPlan(
  plan: { kind: PlanKind; owner_user_id: string | null },
  userId: string | null,
  admin: boolean,
) {
  return plan.kind === 'shared' ? admin : userId !== null && plan.owner_user_id === userId;
}

const recordPermission = new Map([
  ['records.get', 'Read'],
  ['records.query', 'Search'],
  ['records.upsert', 'Create or update'],
  ['records.patch', 'Update'],
  ['records.remember', 'Remember facts about'],
]);

const toolPermission = new Map([
  [`${gmailRegistrationId}:gmail_send_email`, 'Send Gmail messages'],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_create_event`,
    'Create Google Calendar events',
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_update_event`,
    'Update Google Calendar events',
  ],
  [
    `${GOOGLE_CALENDAR_REGISTRATION_ID}:google_calendar_cancel_event`,
    'Cancel Google Calendar events',
  ],
]);

/**
 * First-party tools have a label, matched by registration so another
 * extension's tool of the same name never borrows it. Any other tool keeps its
 * exact operation name for review.
 */
const toolPermissionLabel = (registrationId: string, operation: string) =>
  toolPermission.get(`${registrationId}:${operation}`) ?? operation;

/**
 * The permissions in plain words. With `sendsFrom`, each send also names its
 * account: the
 * bound account's label where it is known, or `fallback` (such as "the
 * account of the member who starts it") for a member's account that is not.
 */
export function jobAccess(
  schema: CompiledSchema,
  grant: JobGrantCeiling,
  sendsFrom?: { accounts: { registrationId: string; label: string }[]; fallback?: string },
  /** Sender and reviewed communication content. */
  externalLabels?: string[],
) {
  return [
    ...new Set([
      ...grant.records.map(({ operation, objectTypeId }) => {
        const object = schema.objectsById.get(objectTypeId);
        return `${recordPermission.get(operation) ?? operation} ${object?.state.labelPlural ?? objectTypeId}`;
      }),
      ...grant.tools.map(({ operation, effectClass, registrationId, connection }) => {
        const label = toolPermissionLabel(registrationId, operation);
        if (!sendsFrom || effectClass !== 'send') return label;
        const account =
          sendsFrom.accounts.find((entry) => entry.registrationId === registrationId)?.label ??
          (connection === 'member' ? sendsFrom.fallback : undefined);
        return account ? `${label} from ${account}` : label;
      }),
      ...(externalLabels ?? [
        ...(grant.calls ? ['Call people by phone'] : []),
        ...(grant.messages ? ['Send WhatsApp templates'] : []),
      ]),
      ...(grant.fence
        ? [
            `Family only (focus${grant.fence.family.length ? ` and ${grant.fence.family.join(', ')}` : ''} and their related records). Recipients limited to family.`,
          ]
        : []),
      ...(grant.fence?.calendarEntryField
        ? [
            `Move guestless family bookings referenced by ${schema.fieldOwners.get(grant.fence.calendarEntryField)?.fieldsById.get(grant.fence.calendarEntryField)?.label ?? 'the approved appointment field'}`,
          ]
        : []),
      ...(grant.calendar
        ? [
            grant.fence
              ? 'Read calendar free/busy and coverage'
              : 'Read calendar availability and meetings',
          ]
        : []),
      ...(grant.model ? ['Use a model'] : []),
    ]),
  ];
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
