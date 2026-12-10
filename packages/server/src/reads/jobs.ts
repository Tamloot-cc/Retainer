import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import type {
  Actor,
  JobActionView,
  JobDetail,
  JobLimits,
  JobPlan,
  JobPlanDetail,
  JobPlanVersion,
  JobQuestion,
  JobRecordAction,
  JobRecordActionConfig,
  JobRunView,
  JobState,
  JobTrigger,
  JobView,
} from '@retainer/shared';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { hasJobCliElevation } from '../job-runtime/cli-access.js';
import {
  canEditJobPlan,
  jobAccess,
  jobPermissions,
  jobReviewDigest,
} from '../job-runtime/review.js';
import type { JobAccountBinding, JobAuthority } from '../job-runtime/types.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';

type Page = { limit: number; cursor?: string };
type JobFilters = Page & { planId?: string; focusRecordId?: string; state?: JobState };
type PlanRow = {
  id: string;
  kind: JobPlan['kind'];
  status: JobPlan['status'];
  active_version_id: string | null;
  owner_user_id: string | null;
  name: string | null;
  description: string | null;
  goal: string | null;
  created_at: Date;
  stamp: string;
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
  grant_ceiling: JobPlanVersion['grantCeiling'];
  limits: JobLimits;
  intent_steps: JobPlanVersion['intentSteps'];
  record_action: JobRecordActionConfig | null;
  validation: { status: JobPlanVersion['validation']['status']; problems?: unknown };
  source_digest: string;
  source?: string | null;
  sdk_version: string;
  consented_by: string | null;
  consent_digest: string | null;
  consent_withdrawn_at: Date | null;
  approved_at: Date | null;
  withdrawn_at: Date | null;
};
type JobRow = {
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
  ended_at: Date | null;
  expires_at: Date;
  outcome: string | null;
  state_reason: string | null;
  timer_at: Date | null;
  timer_reason: string | null;
  notes: JobDetail['notes'];
  limits: JobLimits;
  runs_started: number;
  send_count: number;
  principal: string | null;
  authority: Pick<JobAuthority, 'records' | 'tools' | 'model' | 'accounts'>;
  stamp: string;
};
type QuestionRow = {
  id: string;
  job_id: string;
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

const member = (caller: Caller) =>
  caller.staff ? null : (caller.userId ?? caller.cli?.userId ?? caller.person?.id ?? null);
const human = (caller: Caller) =>
  !caller.staff &&
  caller.actor.type === 'user' &&
  !!caller.userId &&
  caller.person?.check.kind === 'session';
const admin = (caller: Caller) => human(caller) && caller.scopes.includes('admin');
const editor = (caller: Caller) =>
  human(caller) && caller.scopes.some((scope) => scope === 'admin' || scope === 'write');
const missing = () => new AppError(404, 'not_found', 'job or plan not found');
const ref = (id: string | null, label: string | null) => (id ? { id, label } : null);

type SendAccounts = NonNullable<Parameters<typeof jobAccess>[2]>;
/** Who a shared plan's jobs send as when a member starts them and no member is named. */
export const STARTER_ACCOUNT = 'the account of the member who starts it';
/** Who a one-off plan's job sends as before it starts. */
const OWNER_ACCOUNT = 'the owner’s account';

/** Each binding's account in plain words: its mailbox or calendar owner, or the provider. */
export function jobAccountLabels(tx: Tx, workspaceId: string, accounts: JobAccountBinding[]) {
  return Promise.all(
    accounts.map(async (binding) => {
      const [row] = await tx<{ label: string | null }[]>`
        select case when i.registration_id=${GOOGLE_CALENDAR_REGISTRATION_ID} then cal.owner_email
          when i.registration_id=${gmailRegistrationId} then c.settings->>'gmailAddress'
          else a.identity end as label
        from extension_installations i
        left join extension_connections c on c.installation_id=i.id and c.workspace_id=i.workspace_id
          and c.id=${binding.connectionId} and c.owner_id=${binding.ownerId} and c.generation=${binding.generation}
        left join source_accounts a on a.workspace_id=c.workspace_id and a.id=c.source_account_id
        left join calendars cal on cal.workspace_id=a.workspace_id and cal.source_account_id=a.id
          and cal.connection_id=c.id and cal.owner_id=c.owner_id and cal.state<>'disconnected'
        where i.workspace_id=${workspaceId} and i.id=${binding.installationId}`;
      return {
        registrationId: binding.registrationId,
        provider: binding.provider,
        label:
          row?.label ??
          (binding.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID
            ? 'Google Calendar'
            : binding.registrationId === gmailRegistrationId
              ? 'Gmail'
              : binding.provider),
      };
    }),
  );
}

function presentPlan(row: PlanRow): JobPlan {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    activeVersionId: row.active_version_id,
    name: row.name,
    description: row.description,
    goal: row.goal,
    createdAt: row.created_at.toISOString(),
  };
}

export function presentJobVersion(
  row: JobVersionProjection & { member_name: string | null; account_labels: string[] },
  caller: Caller,
  schema: CompiledSchema,
  sendsFrom?: SendAccounts,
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
    grantCeiling: row.grant_ceiling,
    limits: row.limits,
    intentSteps: row.intent_steps,
    ...(row.record_action ? { recordAction: row.record_action } : {}),
    validation: { status: row.validation.status, ...(problems.length ? { problems } : {}) },
    permissions: jobPermissions(schema, row.grant_ceiling),
    access: jobAccess(
      schema,
      row.grant_ceiling,
      sendsFrom ?? {
        // A named member's accounts are listed in binding order.
        accounts: (triggerMember?.accounts ?? []).flatMap(({ registrationId }, index) => {
          const label = row.account_labels[index];
          return label ? [{ registrationId, label }] : [];
        }),
        fallback: triggerMember ? undefined : STARTER_ACCOUNT,
      },
    ),
    ...(row.source ? { source: row.source } : {}),
    approvalDigest: digest,
    approvedAt: row.approved_at?.toISOString() ?? null,
    withdrawnAt: row.withdrawn_at?.toISOString() ?? null,
    ...(triggerMember
      ? {
          consent: {
            bindingDigest: digest,
            member: row.member_name ?? 'Named workspace member',
            accounts: row.account_labels,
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

function presentJob(row: JobRow): JobView {
  return {
    id: row.id,
    planId: row.plan_id,
    versionId: row.version_id,
    name: row.name,
    description: row.description,
    goal: row.goal,
    focus: ref(row.focus_record_id, row.label),
    state: row.state,
    startedBy: row.started_by,
    startedAt: row.started_at.toISOString(),
    outcome: row.outcome,
  };
}

function presentQuestion(row: QuestionRow): JobQuestion {
  return {
    id: row.id,
    job: { id: row.job_id, name: row.name, description: row.description, goal: row.goal },
    record: ref(row.record_id, row.label),
    question: row.question,
    options: row.options ?? [],
    createdAt: row.created_at.toISOString(),
  };
}

function jobRows(tx: Tx, caller: Caller) {
  return tx`select j.id,j.plan_id,j.version_id,v.name,v.description,v.goal,v.completion_criteria,j.focus_record_id,r.label,
      j.state,j.started_by,j.started_at,j.ended_at,j.expires_at,j.outcome,j.state_reason,j.timer_at,
      j.timer_reason,j.notes,j.limits,j.runs_started,j.send_count,j.started_at::text as stamp,
      j.authority->>'principalUserId' as principal,j.authority
    from jobs j join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    left join records r on r.workspace_id=j.workspace_id and r.id=j.focus_record_id
    where j.workspace_id=${caller.workspaceId} and
      (${admin(caller)} or j.authority->>'principalUserId'=${member(caller)})`;
}

function planRows(tx: Tx, caller: Caller) {
  return tx`select p.id,p.kind,p.status,p.active_version_id,p.owner_user_id,p.created_at,
      p.created_at::text as stamp,coalesce(v.goal,draft.goal) as goal,coalesce(v.name,draft.name) as name,
      case when v.id is null then draft.description else v.description end as description
    from job_plans p
    left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    left join lateral (
      select name,description,goal from job_plan_versions where workspace_id=p.workspace_id and plan_id=p.id
       and (${admin(caller)} or p.owner_user_id=${member(caller)} or grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null})
      order by number desc limit 1
    ) draft on true
    where p.workspace_id=${caller.workspaceId}
      and (${admin(caller)} or p.owner_user_id=${member(caller)} or p.active_version_id is not null and p.kind='shared'
        or exists (select 1 from job_plan_versions candidate where candidate.workspace_id=p.workspace_id
          and candidate.plan_id=p.id and candidate.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null}))`;
}

function questions(tx: Tx, caller: Caller) {
  return tx`select q.id,q.job_id,q.record_id,d.label,v.name,v.description,v.goal,q.question,q.options,q.created_at,q.created_at::text as stamp
    from job_questions q join jobs j on j.workspace_id=q.workspace_id and j.id=q.job_id
    join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    left join records d on d.workspace_id=q.workspace_id and d.id=q.record_id
    where q.workspace_id=${caller.workspaceId} and q.recipient_user_id=${member(caller)} and q.closed_at is null`;
}

export async function jobQuestionsPage(tx: Tx, caller: Caller, { cursor, limit }: Page) {
  const [rows, [count]] = await Promise.all([
    tx<QuestionRow[]>`${questions(tx, caller)}
      and ${after(tx, tx`q.created_at`, tx`q.id`, cursor)}
      order by q.created_at,q.id limit ${limit + 1}`,
    tx<{ total: number }[]>`select count(*)::int as total from job_questions
      where workspace_id=${caller.workspaceId} and recipient_user_id=${member(caller)} and closed_at is null`,
  ]);
  const result = page(rows, limit);
  return { ...result, items: result.items.map(presentQuestion), total: count?.total ?? 0 };
}

export async function ownsJobQuestion(sql: Sql, caller: Caller, id: string) {
  return inWorkspace(
    sql,
    caller.workspaceId,
    async (tx) => {
      const [row] = await tx<{ found: boolean }[]>`select exists (select 1 from job_questions
      where workspace_id=${caller.workspaceId} and id=${id}) as found`;
      return row?.found === true;
    },
    member(caller) ?? undefined,
  );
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
      object_label: string | null;
    }[]
  >`select t.id,t.status,t.mode,t.source_spec,t.key_mode,o.label_singular as object_label
        from job_triggers t left join object_types o on o.workspace_id=t.workspace_id
          and o.id::text=t.source_spec->>'objectTypeId'
        where t.workspace_id=${workspaceId} and t.plan_id=${planId} and (${includeDisabled} or t.status='enabled')
        order by t.created_at,t.id`;
  return triggers.map((trigger) => ({
    id: trigger.id,
    status: trigger.status,
    mode: trigger.mode,
    source: trigger.source_spec,
    ...(trigger.object_label ? { sourceLabel: trigger.object_label } : {}),
    ...(trigger.key_mode ? { keyMode: trigger.key_mode } : {}),
  }));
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

  listPlans(caller: Caller, { cursor, limit }: Page) {
    return this.read(caller, async (tx) => {
      const rows = await tx<PlanRow[]>`${planRows(tx, caller)}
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
      const schema = await getSchema(tx, caller.workspaceId);
      const versions = await tx<
        (JobVersionProjection & { member_name: string | null; account_labels: string[] })[]
      >`select v.id,v.plan_id,v.number,v.name,v.description,v.goal,
        v.completion_criteria,v.input_schema,v.grant_ceiling,v.limits,v.intent_steps,v.record_action,v.validation-'artifact' as validation,v.source_digest,v.sdk_version,
        case when ${canReviewCode} or v.grant_ceiling#>>'{triggerMember,userId}'=${consentingViewer}
          then v.source end as source,
        v.consented_by,v.consent_digest,v.consent_withdrawn_at,v.approved_at,v.withdrawn_at,m.user_name as member_name,
        coalesce(accounts.labels,'{}'::text[]) as account_labels
        from job_plan_versions v
        left join lateral retainer_agent_access((v.grant_ceiling#>>'{triggerMember,userId}')::uuid,v.workspace_id,null) m on m.role is not null
        left join lateral (
          select array_agg(case when binding->>'registrationId'=${GOOGLE_CALENDAR_REGISTRATION_ID}
            then coalesce(cal.owner_email,'Google Calendar')
            -- The verified mailbox, shown only to those who may see the account.
            when binding->>'registrationId'=${gmailRegistrationId}
            then coalesce(case when a.id is not null then c.settings->>'gmailAddress' end,'Gmail')
            else coalesce(a.identity,binding->>'provider') end order by ordinality) as labels
          from jsonb_array_elements(v.grant_ceiling#>'{triggerMember,accounts}') with ordinality as b(binding,ordinality)
          left join extension_connections c on c.workspace_id=v.workspace_id and c.id::text=binding->>'connectionId'
            and c.owner_id::text=binding->>'ownerId' and c.generation::text=binding->>'generation'
          left join source_accounts a on a.workspace_id=c.workspace_id and a.id=c.source_account_id
            and (${canReview} or v.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null})
          left join calendars cal on cal.workspace_id=a.workspace_id and cal.source_account_id=a.id
            and cal.connection_id=c.id and cal.owner_id=c.owner_id and cal.state<>'disconnected'
        ) accounts on true
        where v.workspace_id=${caller.workspaceId} and v.plan_id=${id}
          and (${canReview} or v.id=${plan.active_version_id} or v.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null})
        order by v.number desc limit 100`;
      return {
        ...presentPlan(plan),
        canEdit: editor(caller) && canEditJobPlan(plan, member(caller), admin(caller)),
        versions: versions.map((version) =>
          presentJobVersion(
            version,
            caller,
            schema,
            plan.kind === 'one_off' ? { accounts: [], fallback: OWNER_ACCOUNT } : undefined,
          ),
        ),
        triggers: await readJobTriggers(tx, caller.workspaceId, id, canReview),
      };
    });
  }

  listJobs(caller: Caller, { cursor, limit, planId, focusRecordId, state }: JobFilters) {
    return this.read(caller, async (tx) => {
      const rows = await tx<JobRow[]>`${jobRows(tx, caller)}
        ${planId ? tx`and j.plan_id=${planId}` : tx``}
        ${focusRecordId ? tx`and j.focus_record_id=${focusRecordId}` : tx``}
        ${state ? tx`and j.state=${state}` : tx``}
        and ${after(tx, tx`j.started_at`, tx`j.id`, cursor, true)}
        order by j.started_at desc,j.id desc limit ${limit + 1}`;
      const result = page(rows, limit);
      return { ...result, items: result.items.map(presentJob) };
    });
  }

  job(caller: Caller, id: string): Promise<JobDetail> {
    return this.read(caller, async (tx) => {
      const job = await this.visibleJob(tx, caller, id);
      const [question] = await tx<QuestionRow[]>`${questions(tx, caller)} and q.job_id=${id}`;
      const ownsJob = job.principal === member(caller);
      const canControl =
        (editor(caller) && (admin(caller) || ownsJob)) ||
        (ownsJob && !job.ended_at && (await hasJobCliElevation(tx, caller)));
      const accounts = await jobAccountLabels(tx, caller.workspaceId, job.authority.accounts ?? []);
      return {
        ...presentJob(job),
        completionCriteria: job.completion_criteria,
        access: jobAccess(await getSchema(tx, caller.workspaceId), job.authority, { accounts }),
        stateReason: job.state_reason,
        endedAt: job.ended_at?.toISOString() ?? null,
        expiresAt: job.expires_at.toISOString(),
        timer:
          job.timer_at && job.timer_reason
            ? { at: job.timer_at.toISOString(), reason: job.timer_reason }
            : null,
        question: question ? presentQuestion(question) : null,
        notes: job.notes,
        limits: job.limits,
        runsStarted: job.runs_started,
        sendCount: job.send_count,
        canControl,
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
          state: JobRunView['state'];
          claimed_at: Date;
          finished_at: Date | null;
          log_line: string | null;
          changed: boolean | null;
          failure_code: string | null;
          stamp: string;
        }[]
      >`select id,number,state,claimed_at,finished_at,log_line,changed,failure_code,claimed_at::text as stamp
        from job_runs where workspace_id=${caller.workspaceId} and job_id=${id}
        and ${after(tx, tx`claimed_at`, tx`id`, cursor, true)}
        order by claimed_at desc,id desc limit ${limit + 1}`;
      const result = page(rows, limit);
      return {
        ...result,
        items: result.items.map(
          (row): JobRunView => ({
            id: row.id,
            number: row.number,
            state: row.state,
            claimedAt: row.claimed_at.toISOString(),
            finishedAt: row.finished_at?.toISOString() ?? null,
            logLine: row.log_line,
            changed: row.changed,
            failureCode: row.failure_code,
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
          operation: string;
          status: JobActionView['status'];
          created_at: Date;
          finished_at: Date | null;
          error_code: string | null;
          retry_request_hash: string | null;
          stamp: string;
        }[]
      >`select a.id,a.operation,a.status,a.created_at,a.finished_at,a.error_code,a.created_at::text as stamp,
        case when ${canRetry} and a.status='unknown' and a.effect_class='send' and not exists (
          select 1 from job_actions retry where retry.workspace_id=a.workspace_id and retry.retry_of=a.id
        ) then a.request_hash end as retry_request_hash
        from job_actions a where a.workspace_id=${caller.workspaceId} and a.job_id=${id}
        and ${after(tx, tx`a.created_at`, tx`a.id`, cursor, true)}
        order by a.created_at desc,a.id desc limit ${limit + 1}`;
      const result = page(rows, limit);
      return {
        ...result,
        items: result.items.map(
          (row): JobActionView => ({
            id: row.id,
            operation: row.operation,
            status: row.status,
            createdAt: row.created_at.toISOString(),
            finishedAt: row.finished_at?.toISOString() ?? null,
            errorCode: row.error_code,
            retryRequestHash: row.retry_request_hash,
          }),
        ),
      };
    });
  }
}
