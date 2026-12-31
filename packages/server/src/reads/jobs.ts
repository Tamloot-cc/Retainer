import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import type {
  AccessItem,
  Actor,
  Allowed,
  JobActionDetail,
  JobActionView,
  JobDetail,
  JobEnding,
  JobLimits,
  JobPlan,
  JobPlanDetail,
  JobPlanRules,
  JobPlanVersion,
  JobQuestion,
  JobRecordAction,
  JobRecordActionConfig,
  JobRunEnding,
  JobRunView,
  JobState,
  JobTrigger,
  JobView,
} from '@retainer/shared';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Caller } from '../caller.js';
import { planAgent, planWaits } from '../db/agent-work.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { checkLiveAuthority } from '../job-runtime/authority.js';
import { jobExternalAccess } from '../job-runtime/calls.js';
import {
  allowed,
  canEditJobPlan,
  jobAccess,
  jobControlError,
  jobControlRole,
  jobRetryError,
  jobReviewDigest,
  planControlError,
  presentGrant,
} from '../job-runtime/review.js';
import { jobStartStatus, startTiming } from '../job-runtime/start-time.js';
import { nextTry, runsUsed } from '../job-runtime/state.js';
import { toolRole } from '../job-runtime/tool-roles.js';
import {
  type JobAccountBinding,
  type JobAuthority,
  type JobGrantCeiling,
  SEND_REFUSALS,
} from '../job-runtime/types.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { jobStandings } from './automation-contacts.js';

type Page = { limit: number; cursor?: string };
type JobFilters = Page & {
  planId?: string;
  focusRecordId?: string;
  state?: JobState;
  /** Only live jobs that carry an error (true) or that don't (false). */
  failing?: boolean;
  planKind?: JobPlan['kind'];
  ended?: boolean;
  /** Only jobs whose plan the caller can no longer see, such as an archived plan's. */
  planHidden?: boolean;
};
type PlanRow = {
  id: string;
  kind: JobPlan['kind'];
  status: JobPlan['status'];
  paused_reason: 'admin' | 'failures' | null;
  active_version_id: string | null;
  owner_user_id: string | null;
  agent_id: string | null;
  name: string | null;
  description: string | null;
  goal: string | null;
  created_at: Date;
  stamp: string;
  operator_pauses: NonNullable<JobPlanDetail['operatorPauses']>;
};
export type JobVersionProjection = {
  id: string;
  plan_id: string;
  number: number;
  name: string;
  description: string | null;
  goal: string;
  completion_criteria: string;
  input_schema: JobPlanVersion['inputSchema'];
  grant_ceiling: JobGrantCeiling;
  limits: JobLimits;
  intent_steps: JobPlanVersion['intentSteps'];
  record_action: JobRecordActionConfig | null;
  rules?: JobPlanRules | null;
  validation: { status: JobPlanVersion['validation']['status']; problems?: unknown };
  source_digest: string;
  source?: string | null;
  draft_id?: string | null;
  sdk_version: string;
  consented_by: string | null;
  consent_digest: string | null;
  consent_withdrawn_at: Date | null;
  approved_at: Date | null;
  approved_by?: Actor | null;
  note?: string | null;
  withdrawn_at: Date | null;
  created_at: Date;
  created_by: Actor;
};
export type JobRow = {
  id: string;
  plan_id: string;
  version_id: string;
  name: string;
  description: string | null;
  goal: string;
  completion_criteria: string;
  focus_record_id: string | null;
  label: string | null;
  state: JobState;
  started_by: Actor;
  started_at: Date;
  start_at: Date | null;
  start_zone: string | null;
  start_status: JobView['startStatus'] | null;
  missed_start_acknowledged_at: Date | null;
  ended_at: Date | null;
  expires_at: Date;
  outcome: string | null;
  state_reason: string | null;
  failing_since: Date | null;
  failure_streak: number;
  next_try_at: Date | null;
  timer_at: Date | null;
  timer_reason: string | null;
  notes: JobDetail['notes'];
  limits: JobLimits;
  runs_started: number;
  send_count: number;
  principal: string | null;
  authority: JobAuthority;
  checked_at: Date;
  stamp: string;
};
type QuestionRow = {
  id: string;
  job_id: string;
  job_visible: boolean;
  record_id: string | null;
  label: string | null;
  name: string;
  description: string | null;
  goal: string;
  question: string;
  options: string[] | null;
  created_at: Date;
  stamp: string;
};

export const member = (caller: Caller) =>
  caller.staff ? null : (caller.userId ?? caller.cli?.userId ?? caller.person?.id ?? null);
const human = (caller: Caller) =>
  !caller.staff &&
  caller.actor.type === 'user' &&
  !!caller.userId &&
  caller.person?.check.kind === 'session';
export const admin = (caller: Caller) => human(caller) && caller.scopes.includes('admin');
export const editor = (caller: Caller) =>
  human(caller) && caller.scopes.some((scope) => scope === 'admin' || scope === 'write');
const missing = () => new AppError(404, 'not_found', 'job or plan not found');
const ref = (id: string | null, label: string | null) => (id ? { id, label } : null);

export type JobAccountLabel = { registrationId: string; provider: string; label: string };

/**
 * Each binding's account in plain words, in binding order: the calendar owner
 * or the verified Gmail address, else the source account, else the provider.
 * Where `visible` is false only the generic name is shown.
 */
export function accountLabels(
  tx: Tx,
  workspaceId: Fragment,
  bindings: Fragment,
  visible = tx`true`,
) {
  return tx`select coalesce(jsonb_agg(jsonb_build_object('registrationId',binding->>'registrationId',
      'provider',binding->>'provider','label',
      case when binding->>'registrationId'=${GOOGLE_CALENDAR_REGISTRATION_ID}
        then coalesce(cal.owner_email,'Google Calendar')
      when binding->>'registrationId'=${gmailRegistrationId}
        then coalesce(case when ${visible} then c.settings->>'gmailAddress' end,'Gmail')
      else coalesce(a.identity,binding->>'provider') end) order by ordinality),'[]'::jsonb) as accounts
    from jsonb_array_elements(${bindings}) with ordinality as b(binding,ordinality)
    left join extension_connections c on c.workspace_id=${workspaceId} and c.id::text=binding->>'connectionId'
      and c.owner_id::text=binding->>'ownerId' and c.generation::text=binding->>'generation'
    left join source_accounts a on a.workspace_id=c.workspace_id and a.id=c.source_account_id and (${visible})
    left join calendars cal on cal.workspace_id=a.workspace_id and cal.source_account_id=a.id
      and cal.connection_id=c.id and cal.owner_id=c.owner_id and cal.state<>'disconnected'`;
}

export async function jobAccountLabels(
  tx: Tx,
  workspaceId: string,
  bindings: JobAccountBinding[],
  visible = true,
): Promise<JobAccountLabel[]> {
  const [row] = await tx<{ accounts: JobAccountLabel[] }[]>`${accountLabels(
    tx,
    tx`${workspaceId}::uuid`,
    tx`${tx.json(jsonValue(bindings))}::jsonb`,
    tx`${visible}`,
  )}`;
  return row?.accounts ?? [];
}

/** The Access list, with the sender of a member's account that no binding names yet. */
function versionAccess(
  schema: CompiledSchema,
  grant: JobGrantCeiling,
  kind: JobPlan['kind'],
  accounts: JobAccountLabel[],
  externalItems: AccessItem[] | undefined,
) {
  const fallback = grant.triggerMember
    ? undefined
    : kind === 'one_off'
      ? 'the owner’s account'
      : 'the account of the member who starts it';
  return jobAccess(schema, grant, { accounts, fallback }, externalItems);
}

function presentPlan(row: PlanRow): JobPlan {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    pausedReason: row.status === 'paused' ? (row.paused_reason ?? 'admin') : null,
    activeVersionId: row.active_version_id,
    name: row.name,
    description: row.description,
    goal: row.goal,
    createdAt: row.created_at.toISOString(),
  };
}

export function presentJobVersion(
  row: JobVersionProjection & { member_name: string | null; accounts: JobAccountLabel[] },
  kind: JobPlan['kind'],
  caller: Caller,
  schema: CompiledSchema,
  externalItems?: AccessItem[],
): JobPlanVersion {
  const digest = jobReviewDigest(row);
  const triggerMember = row.grant_ceiling.triggerMember;
  const problems = Array.isArray(row.validation.problems)
    ? row.validation.problems.flatMap((problem: unknown) =>
        typeof problem === 'string'
          ? [problem]
          : problem &&
              typeof problem === 'object' &&
              'message' in problem &&
              typeof problem.message === 'string'
            ? [problem.message]
            : [],
      )
    : [];
  return {
    id: row.id,
    planId: row.plan_id,
    number: row.number,
    name: row.name,
    description: row.description,
    goal: row.goal,
    completionCriteria: row.completion_criteria,
    inputSchema: row.input_schema,
    grantCeiling: presentGrant(row.grant_ceiling),
    limits: row.limits,
    intentSteps: row.intent_steps,
    ...(row.record_action ? { recordAction: row.record_action } : {}),
    ...(row.rules ? { rules: row.rules } : {}),
    validation: { status: row.validation.status, ...(problems.length ? { problems } : {}) },
    permissions: jobAccess(schema, row.grant_ceiling, undefined, externalItems).map(
      ({ text }) => text,
    ),
    access: versionAccess(schema, row.grant_ceiling, kind, row.accounts, externalItems),
    ...(row.source ? { source: row.source } : {}),
    ...(row.draft_id && { reviewDraftId: row.draft_id }),
    approvalDigest: digest,
    note: row.note ?? null,
    approvedAt: row.approved_at?.toISOString() ?? null,
    ...(row.approved_by !== undefined ? { approvedBy: row.approved_by?.name ?? null } : {}),
    withdrawnAt: row.withdrawn_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    createdBy: { type: row.created_by.type, name: row.created_by.name ?? null },
    ...(triggerMember
      ? {
          consent: {
            bindingDigest: digest,
            member: row.member_name ?? 'Named workspace member',
            accounts: row.accounts.map(({ label }) => label),
            granted:
              row.consented_by === triggerMember.userId &&
              row.consent_digest === digest &&
              !row.consent_withdrawn_at,
            canGrant:
              editor(caller) && caller.userId === triggerMember.userId && !row.consent_withdrawn_at,
          },
        }
      : {}),
  };
}

/** An action this item never offers, or whose job is no longer there to check. */
export const notAvailable = { ok: false as const, code: 'not_available' };

/** Whether the caller can retry each job, by job ID. */
export async function retryActions(tx: Tx, caller: Caller, rows: readonly JobRow[]) {
  if (!rows.length) return new Map<string, Allowed>();
  const identity = await jobControlRole(tx, caller, 'write');
  // Jobs of a plan mostly share their authority, so each distinct one is checked once.
  const authorities = new Map<string, Promise<Allowed>>();
  const authorityFor = (row: JobRow) => {
    const key = JSON.stringify([row.plan_id, row.version_id, row.authority]);
    const found =
      authorities.get(key) ??
      checkLiveAuthority(tx, caller.workspaceId, row).then(
        () => allowed(),
        (error: unknown) => {
          if (!(error instanceof AppError)) throw error;
          return allowed(error);
        },
      );
    authorities.set(key, found);
    return found;
  };
  return new Map(
    await Promise.all(
      rows.map(async (row) => {
        const error =
          jobControlError(identity, row.principal) ?? jobRetryError(row, row.checked_at);
        return [row.id, error ? allowed(error) : await authorityFor(row)] as const;
      }),
    ),
  );
}

export function planActions(...args: Parameters<typeof planControlError>) {
  const decision = allowed(planControlError(...args));
  return { retry: decision, stop: decision };
}

function presentJob(row: JobRow, actions: ReadonlyMap<string, Allowed>): JobView {
  return {
    id: row.id,
    planId: row.plan_id,
    versionId: row.version_id,
    name: row.name,
    description: row.description,
    goal: row.goal,
    focus: ref(row.focus_record_id, row.label),
    state: row.state,
    actions: { retry: actions.get(row.id) ?? notAvailable },
    stateReason: row.ended_at && row.state_reason,
    error:
      row.failing_since && row.state_reason
        ? {
            code: row.state_reason,
            since: row.failing_since.toISOString(),
            failedRuns: row.failure_streak,
            nextTryAt: row.next_try_at?.toISOString() ?? null,
          }
        : null,
    startedBy: row.started_by,
    startedAt: row.started_at.toISOString(),
    ...startTiming(row),
    ...(row.start_status && { startStatus: row.start_status }),
    ...(row.missed_start_acknowledged_at && {
      missedStartAcknowledgedAt: row.missed_start_acknowledged_at.toISOString(),
    }),
    endedAt: row.ended_at?.toISOString() ?? null,
    outcome: row.outcome,
    timer:
      row.timer_at && row.timer_reason
        ? { at: row.timer_at.toISOString(), reason: row.timer_reason }
        : null,
  };
}

/** A run's reported ending as the screens read it, with a delay turned into a time. */
export function presentRunEnding(
  ending: JobEnding | null,
  finishedAt: Date | null,
): JobRunEnding | null {
  if (!ending) return null;
  if (ending.kind === 'finish') return { kind: 'finish', outcome: ending.outcome };
  const next = ending.next;
  const at =
    next && 'at' in next
      ? next.at
      : next && finishedAt
        ? new Date(finishedAt.getTime() + next.delayMs).toISOString()
        : null;
  const look = next && at ? { at, reason: next.reason } : null;
  return ending.kind === 'ask'
    ? { kind: 'ask', question: ending.question, next: look }
    : { kind: 'wait', next: look };
}

function presentQuestion(row: QuestionRow): JobQuestion {
  return {
    id: row.id,
    job: row.job_visible
      ? { id: row.job_id, name: row.name, description: row.description, goal: row.goal }
      : null,
    record: row.job_visible && row.label !== null ? ref(row.record_id, row.label) : null,
    question: row.question,
    options: row.options ?? [],
    createdAt: row.created_at.toISOString(),
  };
}

export function jobRows(tx: Tx, caller: Caller) {
  return tx`select j.id,j.plan_id,j.version_id,v.name,v.description,v.goal,v.completion_criteria,j.focus_record_id,r.label,
      j.state,j.started_by,j.started_at,j.ended_at,j.expires_at,j.outcome,j.state_reason,j.failing_since,j.failure_streak,j.timer_at,
      j.timer_reason,j.notes,j.limits,j.runs_started,j.send_count,j.started_at::text as stamp,
      j.start_at,j.start_zone,j.missed_start_acknowledged_at,${jobStartStatus(tx)} as start_status,
      j.authority->>'principalUserId' as principal,j.authority,statement_timestamp() as checked_at,
      case when j.failing_since is not null and not exists (select 1 from job_plans p
        where p.workspace_id=j.workspace_id and p.id=j.plan_id and ${planWaits(tx, tx`p`)})
        then ${nextTry(tx, tx`j`)} end as next_try_at
    from jobs j join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    left join records r on r.workspace_id=j.workspace_id and r.id=j.focus_record_id
    where j.workspace_id=${caller.workspaceId} and ${jobVisible(tx, caller)}`;
}

export function jobVisible(tx: Tx, caller: Caller) {
  // An agent's assignments are read through the agents' own operations.
  return tx`(j.plan_kind<>'agent' and (${admin(caller)} or j.authority->>'principalUserId'=${member(caller)}))`;
}

export function planRows(tx: Tx, caller: Caller) {
  const draftMember = editor(caller) ? member(caller) : null;
  return tx`select p.id,p.kind,p.status,p.paused_reason,p.active_version_id,p.owner_user_id,p.agent_id,p.created_at,
      p.created_at::text as stamp,p.operator_pauses,p.updated_at,p.feed_error,
      shown.name,shown.description,shown.goal,shown.grant_ceiling,shown.intent_steps,shown.record_action,shown.created_at as version_created_at
    from job_plans p
    -- The active version, or before approval the latest version the caller may see.
    left join lateral (
      select v.name,v.description,v.goal,v.grant_ceiling,v.intent_steps,v.record_action,v.created_at from job_plan_versions v
      where v.workspace_id=p.workspace_id and v.plan_id=p.id
       and (v.id=p.active_version_id or ${admin(caller)} or p.owner_user_id=${member(caller)}
         or v.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null}
         or p.kind='shared' and exists (select 1 from job_drafts d where d.workspace_id=v.workspace_id
           and d.version_id=v.id and d.member_id=${draftMember}))
      order by v.id=p.active_version_id desc nulls last,v.number desc limit 1
    ) shown on true
    where p.workspace_id=${caller.workspaceId} and ${planVisible(tx, caller)}`;
}

/** Plan `p` is visible to admins, its owner, and its trigger member. Shared plans are also visible to the drafting editor or once active. */
function planVisible(tx: Tx, caller: Caller) {
  const draftMember = editor(caller) ? member(caller) : null;
  // A plan of kind `agent` is an agent of the rebuild, read through its own operations.
  return tx`(p.kind<>'agent') and (${admin(caller)} or p.owner_user_id=${member(caller)} or p.active_version_id is not null and p.kind='shared'
    or p.kind='shared' and exists (select 1 from job_drafts draft where draft.workspace_id=p.workspace_id
      and draft.plan_id=p.id and draft.member_id=${draftMember})
    or exists (select 1 from job_plan_versions candidate where candidate.workspace_id=p.workspace_id
      and candidate.plan_id=p.id and candidate.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null}))`;
}

function questions(tx: Tx, caller: Caller, visibleObjects: string[]) {
  return tx`select q.id,q.job_id,q.record_id,d.label,v.name,v.description,v.goal,q.question,q.options,q.created_at,q.created_at::text as stamp,
    coalesce(${jobVisible(tx, caller)},false) as job_visible
    from job_questions q join jobs j on j.workspace_id=q.workspace_id and j.id=q.job_id
    join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    left join records d on d.workspace_id=q.workspace_id and d.id=q.record_id
      and d.deleted_at is null and d.object_type_id=any(${visibleObjects}::uuid[])
    where q.workspace_id=${caller.workspaceId} and q.recipient_user_id=${member(caller)} and q.closed_at is null
      and j.plan_kind<>'agent'`;
}

export function getAssignedQuestion(sql: Sql, caller: Caller, id: string) {
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await admitCaller(tx, caller);
    const [row] = await tx<Pick<JobQuestion, 'id' | 'question' | 'options'>[]>`
      select id,question,options from job_questions q where workspace_id=${caller.workspaceId}
        and id=${id} and recipient_user_id=${member(caller)} and closed_at is null
        and not exists (select 1 from jobs j where j.workspace_id=q.workspace_id and j.id=q.job_id
          and j.plan_kind='agent')`;
    if (!row) throw new AppError(404, 'not_found', 'question not found');
    return { ...row, options: row.options ?? [] };
  });
}

export async function jobQuestionsPage(
  tx: Tx,
  caller: Caller,
  { cursor, limit }: Page,
  visibleObjects: string[],
) {
  const [rows, [count]] = await Promise.all([
    tx<QuestionRow[]>`${questions(tx, caller, visibleObjects)}
      and ${after(tx, tx`q.created_at`, tx`q.id`, cursor)}
      order by q.created_at,q.id limit ${limit + 1}`,
    tx<{ total: number }[]>`select count(*)::int as total from job_questions q
      where workspace_id=${caller.workspaceId} and recipient_user_id=${member(caller)} and closed_at is null
        and not exists (select 1 from jobs j where j.workspace_id=q.workspace_id and j.id=q.job_id
          and j.plan_kind='agent')`,
  ]);
  const result = page(rows, limit);
  return { ...result, items: result.items.map(presentQuestion), total: count?.total ?? 0 };
}

export async function readJobTriggers(
  tx: Tx,
  workspaceId: string,
  planId: string,
  includeDisabled: boolean,
): Promise<JobTrigger[]> {
  const triggers = await tx<
    {
      id: string;
      status: JobTrigger['status'];
      mode: JobTrigger['mode'];
      source_spec: JobTrigger['source'];
      key_mode: JobTrigger['keyMode'] | null;
      blocked_code: string | null;
      object_label: string | null;
      last_skipped_reason: string | null;
    }[]
  >`select t.id,t.status,t.mode,t.source_spec,t.key_mode,t.blocked_code,coalesce(n.number,o.label_singular) as object_label,
      skipped.ignored_reason as last_skipped_reason
        from job_triggers t left join object_types o on o.workspace_id=t.workspace_id
          and o.id::text=t.source_spec->>'objectTypeId'
        left join voice_agent_lines l on l.workspace_id=t.workspace_id and t.source_kind='inbound_call'
          and l.id::text=t.source_spec->>'lineId'
        left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
        left join lateral (
          select r.ignored_reason from job_delivery_receipts r
          where ${includeDisabled} and t.source_kind='inbound_call' and r.workspace_id=t.workspace_id
            and r.plan_id=t.plan_id and r.source_kind='inbound_call' and r.disposition='ignored'
            and r.accepted_at>=t.created_at
          order by r.accepted_at desc,r.id desc limit 1
        ) skipped on true
        where t.workspace_id=${workspaceId} and t.plan_id=${planId} and (${includeDisabled} or t.status='enabled')
        order by t.created_at,t.id`;
  return triggers.map((trigger) => ({
    id: trigger.id,
    status: trigger.status,
    mode: trigger.mode,
    source: trigger.source_spec,
    ...(trigger.object_label ? { sourceLabel: trigger.object_label } : {}),
    ...(trigger.key_mode ? { keyMode: trigger.key_mode } : {}),
    ...(trigger.last_skipped_reason ? { lastSkippedReason: trigger.last_skipped_reason } : {}),
    ...(trigger.status === 'blocked' && trigger.blocked_code
      ? { blockedCode: trigger.blocked_code }
      : {}),
  }));
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function string(value: unknown) {
  return typeof value === 'string' ? value : null;
}
export function actionPresentation(row: {
  kind: string;
  operation: string;
  registration_id: string | null;
  request: unknown;
  status: JobActionView['status'];
  resolved_input: unknown;
  result: unknown;
  call_to: string | null;
  template: string | null;
}): Pick<JobActionView, 'tool' | 'detail'> {
  const input = object(row.resolved_input);
  const request = object(row.request);
  const prior = row.status === 'done' ? object(request.calendarBefore) : {};
  const result = object(row.result);
  const role = row.registration_id ? toolRole(row.registration_id, row.operation) : null;
  const tool =
    row.kind === 'tool' && row.registration_id
      ? { registrationId: row.registration_id, role }
      : undefined;
  let detail: JobActionDetail | undefined;
  switch (role) {
    case 'calendar_book':
      detail = {
        kind: role,
        text: 'Book a calendar entry',
        start: string(result.start ?? input.start),
        end: string(result.end ?? input.end),
        title: string(result.title ?? input.title),
      };
      break;
    case 'calendar_move':
      detail = {
        kind: role,
        text: 'Update a calendar entry',
        from: string(result.from ?? prior.start),
        to: string(result.to ?? input.start),
        title: string(result.title ?? input.title ?? prior.title),
      };
      break;
    case 'calendar_cancel':
      detail = {
        kind: role,
        text: 'Cancel a calendar entry',
        start: string(result.start ?? prior.start),
        title: string(result.title ?? prior.title),
      };
      break;
    case 'email_send':
      detail = {
        kind: role,
        text: 'Send an email',
        to: [input.to ?? object(request.input).to]
          .flat()
          .filter((value): value is string => typeof value === 'string'),
        subject: string(input.subject ?? object(request.input).subject),
      };
      break;
  }
  if (row.kind === 'whatsapp')
    detail = {
      kind: 'whatsapp',
      text: 'Send a WhatsApp template',
      to: string(input.to),
      template:
        string(input.templateName) ?? row.template ?? string(object(request.input).template),
    };
  if (row.kind === 'call')
    detail = { kind: 'call', text: 'Call a person', to: row.call_to ?? string(input.number) };
  return { ...(tool && { tool }), ...(detail && { detail }) };
}

export class JobReads {
  constructor(private readonly sql: Sql) {}

  private read<T>(caller: Caller, fn: (tx: Tx) => Promise<T>) {
    return inWorkspace(
      this.sql,
      caller.workspaceId,
      async (tx) => {
        await admitCaller(tx, caller);
        return fn(tx);
      },
      member(caller) ?? undefined,
    );
  }

  private async visibleJob(tx: Tx, caller: Caller, id: string) {
    const [job] = await tx<JobRow[]>`${jobRows(tx, caller)} and j.id=${id}`;
    if (!job) throw missing();
    return job;
  }

  recordActions(caller: Caller, objectTypeId: string): Promise<{ items: JobRecordAction[] }> {
    return this.read(caller, async (tx) => {
      const { workspaceId } = caller;
      if (!(await getSchema(tx, workspaceId)).visibleObjectIds.includes(objectTypeId))
        throw missing();
      const items = await tx<JobRecordAction[]>`
        select p.id as "planId",v.id as "versionId",v.record_action->>'label' as label,
          v.record_action->>'objectTypeId' as "objectTypeId"
        from job_plans p join job_plan_versions v
          on v.workspace_id=p.workspace_id and v.plan_id=p.id and v.id=p.active_version_id
        where p.workspace_id=${workspaceId} and p.status='active' and p.kind='shared'
          and v.record_action->>'objectTypeId'=${objectTypeId}
          and v.approved_at is not null and v.withdrawn_at is null
        order by label,p.id`;
      return { items };
    });
  }

  listPlans(caller: Caller, { cursor, limit, kind }: Page & { kind?: JobPlan['kind'] }) {
    return this.read(caller, async (tx) => {
      const rows = await tx<PlanRow[]>`${planRows(tx, caller)}
        ${kind ? tx`and p.kind=${kind}` : tx``}
        and ${after(tx, tx`p.created_at`, tx`p.id`, cursor, true)}
        order by p.created_at desc,p.id desc limit ${limit + 1}`;
      const result = page(rows, limit);
      return { ...result, items: result.items.map(presentPlan) };
    });
  }

  plan(caller: Caller, id: string): Promise<JobPlanDetail> {
    return this.read(caller, async (tx) => {
      const [plan] = await tx<PlanRow[]>`${planRows(tx, caller)} and p.id=${id}`;
      if (!plan) throw missing();
      const canReview =
        admin(caller) || (plan.owner_user_id !== null && plan.owner_user_id === member(caller));
      const canReviewCode = human(caller) && canReview;
      const consentingViewer = editor(caller) ? member(caller) : null;
      const publishedHistory = tx`p.kind='shared' and v.approved_at is not null`;
      const schema = await getSchema(tx, caller.workspaceId);
      const versions = await tx<
        (JobVersionProjection & { member_name: string | null; accounts: JobAccountLabel[] })[]
      >`select v.id,v.plan_id,v.number,v.name,v.description,v.goal,
        v.completion_criteria,v.input_schema,v.grant_ceiling,v.limits,v.intent_steps,v.record_action,v.rules,v.validation-'artifact' as validation,v.source_digest,v.sdk_version,
        case when ${canReviewCode}
          or d.member_id=${consentingViewer} or v.grant_ceiling#>>'{triggerMember,userId}'=${consentingViewer}
          then v.source end as source,
        v.consented_by,v.consent_digest,v.consent_withdrawn_at,v.approved_at,v.approved_by,v.note,v.withdrawn_at,v.created_at,v.created_by,m.user_name as member_name,
        accounts.accounts,case when ${canReview} or d.member_id=${consentingViewer}
          or v.grant_ceiling#>>'{triggerMember,userId}'=${consentingViewer} then d.id end as draft_id
        from job_plan_versions v
        join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
        left join job_drafts d on d.workspace_id=v.workspace_id and d.version_id=v.id
        left join lateral retainer_agent_access((v.grant_ceiling#>>'{triggerMember,userId}')::uuid,v.workspace_id,null) m on m.role is not null
        left join lateral (${accountLabels(
          tx,
          tx`v.workspace_id`,
          tx`v.grant_ceiling#>'{triggerMember,accounts}'`,
          tx`(${canReview} or v.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null})`,
        )}) accounts on true
        where v.workspace_id=${caller.workspaceId} and v.plan_id=${id}
          and (${canReview} or v.id=${plan.active_version_id} or (${editor(caller)} and ${publishedHistory})
            or d.member_id=${consentingViewer} or v.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null})
        order by v.number desc limit 100`;
      // Versions mostly share their grants, so each distinct one is labeled once.
      const labels = new Map<string, Promise<AccessItem[]>>();
      const labelsFor = (grant: JobGrantCeiling) => {
        const key = JSON.stringify([grant.calls, grant.messages, grant.pages]);
        const found = labels.get(key) ?? jobExternalAccess(tx, caller.workspaceId, grant);
        labels.set(key, found);
        return found;
      };
      const [held] =
        canReview && plan.status === 'paused'
          ? await tx<{ count: number }[]>`select count(*)::int as count
              from job_trigger_occurrences o join job_triggers t
                on t.workspace_id=o.workspace_id and t.plan_id=o.plan_id and t.id=o.trigger_id
              where o.workspace_id=${caller.workspaceId} and o.plan_id=${id} and o.routed_at is null
                and t.source_kind='inbound_call' and t.status='enabled'`
          : [];
      const agent = plan.agent_id && (await planAgent(tx, caller.workspaceId, id));
      return {
        ...presentPlan(plan),
        ...(agent && { agent: { id: agent.id, name: agent.name, paused: !!agent.pause_reason } }),
        ...(held?.count ? { heldInboundCalls: held.count } : {}),
        operatorPauses: plan.operator_pauses,
        canEdit: editor(caller) && canEditJobPlan(plan, member(caller), true),
        actions: planActions(await jobControlRole(tx, caller, 'admin'), plan),
        versions: await Promise.all(
          versions.map(async (version) =>
            presentJobVersion(
              version,
              plan.kind,
              caller,
              schema,
              await labelsFor(version.grant_ceiling),
            ),
          ),
        ),
        triggers: await readJobTriggers(tx, caller.workspaceId, id, canReview),
      };
    });
  }

  listJobs(
    caller: Caller,
    {
      cursor,
      limit,
      planId,
      focusRecordId,
      state,
      failing,
      planKind,
      ended,
      planHidden,
    }: JobFilters,
  ) {
    return this.read(caller, async (tx) => {
      const rows = await tx<JobRow[]>`${jobRows(tx, caller)}
        ${planId ? tx`and j.plan_id=${planId}` : tx``}
        ${focusRecordId ? tx`and j.focus_record_id=${focusRecordId}` : tx``}
        ${state ? tx`and j.state=${state}` : tx``}
        ${failing === undefined ? tx`` : tx`and j.ended_at is null and (j.failing_since is not null)=${failing}`}
        ${planKind ? tx`and j.plan_kind=${planKind}` : tx``}
        ${ended === undefined ? tx`` : ended ? tx`and j.ended_at is not null` : tx`and j.ended_at is null`}
        ${planHidden ? tx`and not exists (select 1 from job_plans p where p.workspace_id=j.workspace_id and p.id=j.plan_id and ${planVisible(tx, caller)})` : tx``}
        and ${after(tx, tx`j.started_at`, tx`j.id`, cursor, true)}
        order by j.started_at desc,j.id desc limit ${limit + 1}`;
      const result = page(rows, limit);
      const retries = await retryActions(tx, caller, result.items);
      const standings = planId
        ? await jobStandings(
            tx,
            caller.workspaceId,
            result.items.map(({ id }) => id),
          )
        : undefined;
      return {
        ...result,
        items: result.items.map((row) => ({
          ...presentJob(row, retries),
          ...standings?.get(row.id),
        })),
      };
    });
  }

  job(caller: Caller, id: string): Promise<JobDetail> {
    return this.read(caller, async (tx) => {
      const job = await this.visibleJob(tx, caller, id);
      const schema = await getSchema(tx, caller.workspaceId);
      const [question] = await tx<
        QuestionRow[]
      >`${questions(tx, caller, schema.visibleObjectIds)} and q.job_id=${id}`;
      const ownsJob = job.principal === member(caller);
      const canControl =
        (editor(caller) && (admin(caller) || ownsJob)) ||
        (ownsJob && !job.ended_at && (await jobControlRole(tx, caller, 'write')).canWrite);
      const [row] = await tx<
        { authority: JobAuthority; reusable: boolean; shown_plan: boolean; runs_used: number }[]
      >`
        select j.authority,${runsUsed(tx, tx`j.id`)} as runs_used,p.kind='one_off' and p.owner_user_id=${member(caller)} as reusable,
          p.kind='shared' and p.status<>'archived' and ${planVisible(tx, caller)} as shown_plan
        from jobs j join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
        where j.workspace_id=${caller.workspaceId} and j.id=${id}`;
      if (!row) throw missing();
      const { authority } = row;
      const accounts = await jobAccountLabels(tx, caller.workspaceId, authority.accounts ?? []);
      const standings = await jobStandings(tx, caller.workspaceId, [id]);
      return {
        ...presentJob(job, await retryActions(tx, caller, [job])),
        ...standings.get(id),
        completionCriteria: job.completion_criteria,
        access: jobAccess(
          schema,
          authority,
          { accounts },
          await jobExternalAccess(tx, caller.workspaceId, authority),
        ),
        expiresAt: job.expires_at.toISOString(),
        question: question ? presentQuestion(question) : null,
        notes: job.notes,
        limits: job.limits,
        runsStarted: job.runs_started,
        runsUsed: row.runs_used,
        sendCount: job.send_count,
        calls: !!authority.calls,
        canControl,
        ...(job.start_at && ownsJob && editor(caller) && { canManageSchedule: true }),
        ...(row.reusable && ownsJob && editor(caller) && { canMakeReusable: true }),
        ...(row.shown_plan && { automationPlanId: job.plan_id }),
        ...(authority.calls && { voiceId: authority.calls.agentId }),
      };
    });
  }

  runs(caller: Caller, id: string, { cursor, limit }: Page) {
    return this.read(caller, async (tx) => {
      await this.visibleJob(tx, caller, id);
      const rows = await tx<
        {
          id: string;
          number: number;
          version_id: string | null;
          state: JobRunView['state'];
          claimed_at: Date;
          finished_at: Date | null;
          log_line: string | null;
          changed: boolean | null;
          failure_code: string | null;
          final_reason: JobRunView['finalReason'];
          reported_ending: JobEnding | null;
          settled_state: JobState | null;
          woke: JobRunView['woke'];
          stamp: string;
        }[]
      >`select r.id,r.number,r.version_id,r.state,r.claimed_at,r.finished_at,r.log_line,r.changed,
          r.failure_code,r.final_reason,r.reported_ending,r.settlement_result->>'state' as settled_state,r.claimed_at::text as stamp,
          coalesce((select jsonb_agg(jsonb_build_object('kind',w.kind,'source',w.source) order by w.first)
            from (select i.kind,case when i.kind='start' then d.source_kind end as source,min(i.seq) as first
              from job_inbox i left join job_delivery_receipts d
                on d.workspace_id=i.workspace_id and d.id=i.receipt_id
              where i.workspace_id=r.workspace_id and i.run_id=r.id group by 1,2) w),'[]'::jsonb) as woke
        from job_runs r where r.workspace_id=${caller.workspaceId} and r.job_id=${id}
        and ${after(tx, tx`r.claimed_at`, tx`r.id`, cursor, true)}
        order by r.claimed_at desc,r.id desc limit ${limit + 1}`;
      const result = page(rows, limit);
      return {
        ...result,
        items: result.items.map(
          (row): JobRunView => ({
            id: row.id,
            number: row.number,
            versionId: row.version_id,
            state: row.state,
            claimedAt: row.claimed_at.toISOString(),
            finishedAt: row.finished_at?.toISOString() ?? null,
            logLine: row.log_line,
            changed: row.changed,
            failureCode: row.failure_code,
            woke: row.woke,
            ending: presentRunEnding(row.reported_ending, row.finished_at),
            finalReason: row.final_reason,
            settledState: row.settled_state,
          }),
        ),
      };
    });
  }

  actions(caller: Caller, id: string, { cursor, limit }: Page) {
    return this.read(caller, async (tx) => {
      const job = await this.visibleJob(tx, caller, id);
      const canRetry =
        editor(caller) &&
        job.principal === member(caller) &&
        job.send_count < job.limits.maxSends &&
        !job.ended_at;
      const rows = await tx<
        {
          id: string;
          first_run_id: string;
          operation: string;
          kind: string;
          registration_id: string | null;
          request: unknown;
          resolved_input: unknown;
          result: unknown;
          call_to: string | null;
          template: string | null;
          effect_class: JobActionView['effectClass'];
          status: JobActionView['status'];
          created_at: Date;
          finished_at: Date | null;
          error_code: string | null;
          retry_request_hash: string | null;
          call: JobActionView['call'] | null;
          whatsapp: JobActionView['whatsapp'] | null;
          stamp: string;
        }[]
      >`select a.id,a.first_run_id,a.operation,a.effect_class,a.status,a.created_at,a.finished_at,a.error_code,a.created_at::text as stamp,
        a.kind,a.account_binding->>'registrationId' as registration_id,a.request,a.resolved_input,a.result,c.caller_number as call_to,
        (select content->>'name' from whatsapp_templates t where t.workspace_id=a.workspace_id and t.id::text=a.request#>>'{input,template}') as template,
        case when ${canRetry} and a.status='unknown' and a.effect_class='send' and not exists (
          select 1 from job_actions retry where retry.workspace_id=a.workspace_id and retry.retry_of=a.id
            and not (retry.status='failed' and retry.dispatch_state='reserved'
              and retry.error_code=any(${SEND_REFUSALS}::text[]))
        ) then a.request_hash end as retry_request_hash,
        case when c.id is not null then jsonb_build_object('outcome',c.outcome,'eventId',c.event_id) end as call,
        case when a.kind='whatsapp' and a.status='done' then a.result end as whatsapp
        from job_actions a left join customer_conversations c
          on c.workspace_id=a.workspace_id and c.job_action_id=a.id
        where a.workspace_id=${caller.workspaceId} and a.job_id=${id}
        and ${after(tx, tx`a.created_at`, tx`a.id`, cursor, true)}
        order by a.created_at desc,a.id desc limit ${limit + 1}`;
      const result = page(rows, limit);
      return {
        ...result,
        items: result.items.map(
          (row): JobActionView => ({
            id: row.id,
            runId: row.first_run_id,
            operation: row.operation,
            ...actionPresentation(row),
            effectClass: row.effect_class,
            status: row.status,
            createdAt: row.created_at.toISOString(),
            finishedAt: row.finished_at?.toISOString() ?? null,
            errorCode: row.error_code,
            retryRequestHash: row.retry_request_hash,
            ...(row.call ? { call: row.call } : {}),
            ...(row.whatsapp ? { whatsapp: row.whatsapp } : {}),
          }),
        ),
      };
    });
  }
}
