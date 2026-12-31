import type {
  AutomationChannel,
  AutomationChannelView,
  AutomationContact,
  AutomationConversations,
  AutomationOverview,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { toolRole } from '../job-runtime/tool-roles.js';
import type { JobGrantCeiling } from '../job-runtime/types.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { contactDetails, contacts } from './automation-contacts.js';
import { admin, jobAccountLabels, jobVisible, member, planRows } from './jobs.js';

/**
 * One automation whole (docs/specs/automations.md §3): a voice agent and the
 * plan that belongs to it are the same automation, named by either ID, and a
 * phone line, WhatsApp and a mailbox are the channels it reaches people by.
 */
type Parts = { agentId: string | null; planId: string | null };

/** The agent and plan behind an ID, for a caller who may see them. */
export async function automationParts(tx: Tx, caller: Caller, id: string): Promise<Parts> {
  const [agent] = await tx<{ id: string }[]>`select id from voice_agents
    where workspace_id=${caller.workspaceId} and id=${id}`;
  const [plan] = await tx<{ id: string; agent_id: string | null; status: string }[]>`
    ${planRows(tx, caller)} and p.kind='shared' and (p.id=${id} or p.agent_id=${id})
      order by (p.id=${id}) desc,(p.status<>'archived') desc,p.created_at desc limit 1`;
  if (agent) return { agentId: agent.id, planId: plan?.id ?? null };
  if (!plan) throw notFound('automation', { id });
  // A plan archived by itself no longer stands for its agent.
  return { agentId: plan.status === 'archived' ? null : plan.agent_id, planId: plan.id };
}

type Line = {
  agent_id: string;
  number: string | null;
  whatsapp: boolean;
  slug: string | null;
};
type Grant = {
  plan_id: string;
  grant: JobGrantCeiling;
  owner_user_id: string | null;
  channels_off: AutomationChannel[];
  call_number: string | null;
  message_number: string | null;
};

const emailTools = (grant: JobGrantCeiling) =>
  grant.tools.filter(
    ({ registrationId, operation }) => toolRole(registrationId, operation) === 'email_send',
  );

function channelViews(
  lines: Line[],
  plan: Grant | undefined,
  off: AutomationChannel[],
  mailboxes: string[],
): AutomationChannelView[] {
  const numbers = lines.flatMap(({ number }) => (number ? [number] : []));
  const whatsapp = lines.flatMap((line) => (line.whatsapp && line.number ? [line.number] : []));
  const web = lines.some(({ slug }) => slug);
  const grant = plan?.grant;
  const email = !!grant && emailTools(grant).length > 0;
  const own = (listed: string[], sender: string | null | undefined) =>
    listed.length || !sender ? listed : [sender];
  const found: AutomationChannelView[] = [
    // A reply to an email it sent wakes the job that sent it.
    { kind: 'email', on: true, addresses: mailboxes, starts: email, answers: email },
    {
      kind: 'whatsapp',
      on: true,
      addresses: own(whatsapp, plan?.message_number),
      starts: !!grant?.messages,
      answers: whatsapp.length > 0,
    },
    {
      kind: 'phone',
      on: true,
      addresses: own(numbers, plan?.call_number),
      starts: !!grant?.calls,
      answers: numbers.length > 0 || web,
      ...(web && { webLink: true as const }),
    },
  ];
  return found
    .filter(({ starts, answers }) => starts || answers)
    .map((channel) => ({ ...channel, on: !off.includes(channel.kind) }));
}

/** Each automation's channels, in the order given. Addresses of mailboxes only when asked. */
export async function automationChannels(
  tx: Tx,
  workspaceId: string,
  parts: Parts[],
  /** Who asks for the mailbox addresses. A member's own is shown only to them, an owner or an Admin. */
  mailboxes?: Caller,
): Promise<AutomationChannelView[][]> {
  const agentIds = parts.flatMap(({ agentId }) => (agentId ? [agentId] : []));
  const planIds = parts.flatMap(({ planId }) => (planId ? [planId] : []));
  const lines = await tx<
    Line[]
  >`select l.agent_id,n.number,coalesce(n.whatsapp,false) as whatsapp,l.slug
    from voice_agent_lines l
    left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
    where l.workspace_id=${workspaceId} and l.agent_id=any(${agentIds}::uuid[]) and l.detached_at is null
      and (l.slug is not null or n.id is not null and n.unassigned_at is null)
    order by n.number,l.created_at`;
  const agents = await tx<{ id: string; channels_off: AutomationChannel[] }[]>`
    select id,channels_off from voice_agents
    where workspace_id=${workspaceId} and id=any(${agentIds}::uuid[])`;
  const plans = await tx<
    Grant[]
  >`select p.id as plan_id,v.grant_ceiling as grant,p.owner_user_id,p.channels_off,
      (select number from customer_numbers where workspace_id=p.workspace_id
        and id::text=v.grant_ceiling#>>'{calls,numberId}') as call_number,
      (select number from customer_numbers where workspace_id=p.workspace_id
        and id::text=v.grant_ceiling#>>'{messages,numberId}') as message_number
    from job_plans p join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where p.workspace_id=${workspaceId} and p.id=any(${planIds}::uuid[])`;
  return Promise.all(
    parts.map(async ({ agentId, planId }) => {
      const plan = plans.find(({ plan_id }) => plan_id === planId);
      const off = (agentId ? agents.find(({ id }) => id === agentId) : plan)?.channels_off ?? [];
      return channelViews(
        lines.filter(({ agent_id }) => agent_id === agentId),
        plan,
        off,
        mailboxes && plan ? await mailboxAddresses(tx, mailboxes, plan) : [],
      );
    }),
  );
}

/** The named member's mailbox, or the workspace's own. */
async function mailboxAddresses(tx: Tx, caller: Caller, { grant, owner_user_id: owner }: Grant) {
  const { workspaceId } = caller;
  const registrations = [...new Set(emailTools(grant).map(({ registrationId }) => registrationId))];
  if (!registrations.length) return [];
  const bound = (grant.triggerMember?.accounts ?? []).filter(({ registrationId }) =>
    registrations.includes(registrationId),
  );
  if (bound.length) {
    const own = grant.triggerMember?.userId;
    if (!admin(caller) && ![owner, own].some((id) => id && id === member(caller))) return [];
    return (await jobAccountLabels(tx, workspaceId, bound)).map(({ label }) => label);
  }
  const own = await tx<{ identity: string }[]>`select distinct a.identity
    from extension_installations i
    join source_bindings b on b.workspace_id=i.workspace_id and b.installation_id=i.id and b.connection_id is null
    join source_accounts a on a.workspace_id=b.workspace_id and a.id=b.account_id
    where i.workspace_id=${workspaceId} and i.registration_id=any(${registrations}::uuid[])
      and i.state='active' order by a.identity`;
  return own.map(({ identity }) => identity);
}

/** What each plan follows, one job for each record, and how many jobs the caller sees running. */
export async function automationFollowing(
  tx: Tx,
  caller: Caller,
  schema: CompiledSchema,
  planIds: string[],
) {
  if (!planIds.length) return new Map<string, Following>();
  const rows = await tx<
    {
      id: string;
      object: string | null;
      focus_field: string | null;
      active: number;
      ended: number;
      needs_you: number;
    }[]
  >`select p.id,coalesce(v.record_action->>'objectTypeId',start.object,
      v.rules#>>'{stopWhen,objectTypeId}',
      (select r.object_type_id::text from jobs j join records r on r.workspace_id=j.workspace_id and r.id=j.focus_record_id
        where j.workspace_id=p.workspace_id and j.plan_id=p.id order by j.started_at desc limit 1)) as object,
      case when v.record_action is null then start.focus_field end as focus_field,
      counts.active,counts.ended,counts.needs_you
    from job_plans p left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    left join lateral (select t.source_spec#>>'{records,focusField}' as focus_field,
        case t.source_kind when 'record_event' then t.source_spec#>>'{focus,objectTypeId}'
          when 'record_change' then t.source_spec->>'objectTypeId'
          else t.source_spec#>>'{records,objectTypeId}' end as object
      from job_triggers t where t.workspace_id=p.workspace_id and t.plan_id=p.id and t.mode='start'
        and (t.source_kind in ('record_event','record_change') or t.source_kind='schedule' and t.source_spec ? 'records')
        and t.status<>'disabled'
      order by t.created_at,t.id limit 1) start on true
    cross join lateral (select count(*) filter (where j.ended_at is null)::int as active,
        count(*) filter (where j.ended_at is not null)::int as ended,
        count(*) filter (where j.state='needs_you')::int as needs_you
      from jobs j where j.workspace_id=p.workspace_id and j.plan_id=p.id and ${jobVisible(tx, caller)}) counts
    where p.workspace_id=${caller.workspaceId} and p.id=any(${planIds}::uuid[])`;
  return new Map(
    rows.map((row) => {
      const listed = row.object ? schema.objectsById.get(row.object) : undefined;
      // A schedule can go through one object and follow the record its field points at.
      const target =
        row.focus_field &&
        listed?.activeFields.find(({ key }) => key === row.focus_field)?.settings.targetObjectId;
      const object = target ? schema.objectsByUniversalId.get(target) : listed;
      const shown = object && schema.visibleObjectIds.includes(object.id) ? object : undefined;
      return [
        row.id,
        {
          follows: shown
            ? { id: shown.id, one: shown.state.labelSingular, many: shown.state.labelPlural }
            : null,
          jobs: { active: row.active, ended: row.ended, needsYou: row.needs_you },
        },
      ];
    }),
  );
}
type Following = Pick<AutomationOverview, 'follows' | 'jobs'>;

const noWork: Following = { follows: null, jobs: { active: 0, ended: 0, needsYou: 0 } };

export async function readAutomationOverview(
  tx: Tx,
  caller: Caller,
  id: string,
): Promise<AutomationOverview> {
  const { workspaceId } = caller;
  const parts = await automationParts(tx, caller, id);
  const { agentId, planId } = parts;
  const [agent] = agentId
    ? await tx<{ name: string; live: boolean; reason: string | null }[]>`
        select name,active_version_id is not null as live,pause_reason as reason
        from voice_agents where workspace_id=${workspaceId} and id=${agentId}`
    : [];
  const [plan] = planId
    ? await tx<
        {
          name: string | null;
          description: string | null;
          status: string;
          paused_reason: string | null;
        }[]
      >`${planRows(tx, caller)} and p.id=${planId}`
    : [];
  const schema = await getSchema(tx, workspaceId);
  const [channels = []] = await automationChannels(tx, workspaceId, [parts], caller);
  const following = planId
    ? (await automationFollowing(tx, caller, schema, [planId])).get(planId)
    : undefined;
  return {
    id: agentId ?? planId ?? id,
    agentId,
    planId,
    name: agent?.name ?? plan?.name ?? null,
    description: plan?.description ?? null,
    ...overviewState(agent, plan),
    ...(following ?? noWork),
    channels,
    conversations: await contactCounts(tx, caller, parts),
  };
}

/** The agent's pause comes first. A plan of its own can also pause alone, and the agent then still answers. */
function overviewState(
  agent: { live: boolean; reason: string | null } | undefined,
  plan: { status: string; paused_reason: string | null } | undefined,
): Pick<AutomationOverview, 'state' | 'pausedBy' | 'stillAnswers'> {
  if (agent?.reason === 'archived') return { state: 'archived', pausedBy: null };
  if (agent?.reason)
    return { state: 'paused', pausedBy: agent.reason === 'admin' ? 'person' : 'problem' };
  if (agent && !agent.live) return { state: 'draft', pausedBy: null };
  if (plan?.status === 'paused')
    return {
      state: 'paused',
      pausedBy: plan.paused_reason === 'failures' ? 'failures' : 'person',
      // Failing follow-ups are no reason to leave a caller without an answer.
      ...(agent && { stillAnswers: true as const }),
    };
  if (agent || plan?.status === 'active') return { state: 'on', pausedBy: null };
  return { state: plan?.status === 'archived' ? 'archived' : 'draft', pausedBy: null };
}

export function getAutomationOverview(sql: Sql, caller: Caller, id: string) {
  return inWorkspace(
    sql,
    caller.workspaceId,
    async (tx) => {
      await admitCaller(tx, caller);
      return readAutomationOverview(tx, caller, id);
    },
    member(caller) ?? undefined,
  );
}

const partContacts = (tx: Tx, caller: Caller, { agentId, planId }: Parts) =>
  contacts(tx, caller.workspaceId, {
    agentId,
    jobs: tx`j.plan_id=${planId} and ${jobVisible(tx, caller)}`,
  });

const noContacts = { email: 0, whatsapp: 0, phone: 0 };

async function contactCounts(tx: Tx, caller: Caller, parts: Parts) {
  const rows = await tx<{ channel: AutomationChannel; count: number }[]>`
    with ${partContacts(tx, caller, parts)}
    select channel,count(*)::int as count from contacts group by channel`;
  return {
    ...noContacts,
    ...Object.fromEntries(rows.map(({ channel, count }) => [channel, count])),
  } as Record<AutomationChannel, number>;
}

export function listAutomationConversations(
  sql: Sql,
  caller: Caller,
  input: {
    id: string;
    channel?: AutomationChannel | undefined;
    cursor?: string | undefined;
    limit: number;
  },
): Promise<AutomationConversations> {
  return inWorkspace(
    sql,
    caller.workspaceId,
    async (tx) => {
      await admitCaller(tx, caller);
      const parts = await automationParts(tx, caller, input.id);
      const schema = await getSchema(tx, caller.workspaceId);
      const rows = await tx<
        {
          id: string;
          source: AutomationContact['source'];
          channel: AutomationChannel;
          direction: 'inbound' | 'outbound';
          at: Date;
          stamp: string;
          job_id: string | null;
          event_id: string | null;
          person: string | null;
          label: string | null;
          handle: string | null;
          summary: string | null;
          outcome: string | null;
          seconds: number | null;
          messages: number | null;
          new_person: boolean;
          trouble: AutomationContact['trouble'];
          question_id: string | null;
          counts: Partial<AutomationOverview['conversations']>;
        }[]
      >`with ${partContacts(tx, caller, parts)},
        shown as (select * from contacts c
          where ${input.channel ? tx`c.channel=${input.channel}` : tx`true`}
            and ${after(tx, tx`c.at`, tx`c.id`, input.cursor, true)}
          order by c.at desc,c.id desc limit ${input.limit + 1}),
        detailed as (${contactDetails(tx, caller.workspaceId, tx`shown`, schema.visibleObjectIds)})
        select (select jsonb_object_agg(channel,count) from (select channel,count(*)::int as count
            from contacts group by channel) counted) as counts,
          c.*,c.at::text as stamp,r.id as person,r.label,q.id as question_id,
          case when c.source='conversation' then case
            when exists (select 1 from customer_messages m where m.workspace_id=${caller.workspaceId}
              and m.conversation_id=c.id and m.status='failed') then 'unanswered'
            when exists (select 1 from customer_messages m where m.workspace_id=${caller.workspaceId}
              and m.conversation_id=c.id and m.status='uncertain')
              or exists (select 1 from customer_action_calls x where x.workspace_id=${caller.workspaceId}
                and x.conversation_id=c.id and x.result->>'outcome'='unknown') then 'uncertain' end end as trouble
        from detailed c
        left join records r on r.workspace_id=${caller.workspaceId} and r.id=c.person_id
          and r.deleted_at is null and r.private_to_user is null
          and r.object_type_id=any(${schema.visibleObjectIds}::uuid[])
        left join job_questions q on q.workspace_id=${caller.workspaceId} and q.job_id=c.job_id
          and q.closed_at is null and q.recipient_user_id=${member(caller)}
          and c.direction='inbound' and not exists (select 1 from contacts later
            where later.job_id=c.job_id and (later.at,later.id)>(c.at,c.id))
        order by c.at desc,c.id desc`;
      const { items, nextCursor } = page(rows, input.limit);
      return {
        items: items.map((row) => ({
          id: row.id,
          source: row.source,
          channel: row.channel,
          direction: row.direction,
          at: row.at.toISOString(),
          person: row.person ? { id: row.person, label: row.label } : null,
          handle: row.handle,
          summary: row.summary,
          jobId: row.job_id,
          eventId: row.event_id,
          outcome: row.outcome,
          seconds: row.seconds,
          messages: row.messages,
          newPerson: row.new_person,
          trouble: row.trouble,
          questionId: row.question_id,
        })),
        // An empty page has no row to carry them.
        counts: rows[0]
          ? { ...noContacts, ...rows[0].counts }
          : await contactCounts(tx, caller, parts),
        nextCursor,
      };
    },
    member(caller) ?? undefined,
  );
}
