import type { AutomationChannel, AutomationContact } from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Tx } from '../db/tx.js';
import { EMAIL_TOOLS } from '../job-runtime/review.js';
import type { CompiledSchema } from '../schema/compiled.js';

type Scope = {
  /** Also every call and chat of this agent, whether or not a job had to do with it. */
  agentId?: string | null;
  /** The jobs `j` the caller may see, as a condition. */
  jobs: Fragment;
};

/**
 * Every contact with people: calls and chats, the emails and WhatsApp messages
 * its jobs sent, and the replies those jobs received. A job's emails and
 * messages are listed only for a caller who may see the job.
 */
export function contacts(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  { agentId, jobs }: Scope,
): Fragment {
  const visible = schema.visibleObjectIds;
  return tx`scope as materialized (
      select j.id,j.focus_record_id from jobs j
      where j.workspace_id=${workspace} and ${jobs}
    ),
    heard as (
      select distinct on (c.id) c.id as conversation_id,i.job_id
      from job_inbox i join scope s on s.id=i.job_id
      join customer_conversations c on c.workspace_id=i.workspace_id
        and (c.id=(i.payload->>'conversationId')::uuid or c.event_id=(i.payload->>'recordId')::uuid)
      where i.workspace_id=${workspace} and i.kind in ('call','event')
      order by c.id,i.received_at
    ),
    talks as (
      select c.*,coalesce(s.id,h.job_id) as known_job from customer_conversations c
      left join scope s on s.id=c.job_id
      left join heard h on h.conversation_id=c.id
      where c.workspace_id=${workspace} and c.preview_by is null
        and (s.id is not null or h.job_id is not null or c.agent_id=${agentId ?? null})
    ),
    contacts as (
      select c.id,'conversation' as source,case when c.channel='voice' then 'phone' else 'whatsapp' end as channel,
        c.direction,coalesce(c.started_at,c.created_at) as at,c.known_job as job_id,c.event_id,
        coalesce(who.record_id,c.called_record_id) as person_id,c.caller_number as handle,
        c.finish->>'summary' as summary,coalesce(c.outcome,c.status) as outcome,
        case when c.channel='voice' then extract(epoch from c.ended_at-c.started_at)::int end as seconds,
        case when c.channel='text' then jsonb_array_length(c.text_history) end as messages,
        jsonb_path_exists(coalesce(c.scope,'[]'),'$[*] ? (@.createdContact == true)') as new_person
      from talks c
      left join lateral (select l.record_id from event_links l
        where l.workspace_id=c.workspace_id and l.event_id=c.event_id and l.link='participant'
          and l.record_id is not null order by l.position limit 1) who on true
      union all
      select a.id,'action',case when a.kind='whatsapp' then 'whatsapp' else 'email' end,'outbound',
        coalesce(a.dispatch_at,a.created_at),s.id,
        case when a.kind='whatsapp' then (a.result->>'eventId')::uuid end,
        case when a.kind='whatsapp' then coalesce((a.resolved_input->>'recordId')::uuid,s.focus_record_id)
          else s.focus_record_id end,
        coalesce(a.resolved_input#>>'{to,0}',a.resolved_input->>'to',a.request#>>'{input,to}'),
        left(case when a.kind='whatsapp' then regexp_replace(a.resolved_input->>'summary','^[^\n]*\n','')
          else coalesce(a.resolved_input->>'subject',a.request#>>'{input,subject}',a.request#>>'{input,body}') end,300),
        null,null,null,false
      from job_actions a join scope s on s.id=a.job_id
      where a.workspace_id=${workspace} and a.status='done' and a.effect_class='send'
        and (a.kind='whatsapp' or a.account_binding->>'registrationId'||':'||a.operation=any(${EMAIL_TOOLS}::text[]))
      union all
      select i.id,'reply','email','inbound',coalesce(e.occurred_at,i.received_at),s.id,r.id,
        s.focus_record_id,null,left(r.label,300),null,null,null,false
      from job_inbox i join scope s on s.id=i.job_id
      left join records r on r.workspace_id=i.workspace_id and r.id=(i.payload->>'eventId')::uuid
        and r.deleted_at is null and r.object_type_id=any(${visible}::uuid[])
      left join event_records e on e.workspace_id=r.workspace_id and e.record_id=r.id
      where i.workspace_id=${workspace} and i.kind='reply'
    )`;
}

/** For jobs the caller may see: where each stands in its latest run's words, and its last contact with the person. */
export async function jobStandings(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  jobIds: string[],
) {
  if (!jobIds.length) return new Map<string, JobStanding>();
  const rows = await tx<
    {
      id: string;
      standing: string | null;
      channel: AutomationChannel | null;
      direction: 'inbound' | 'outbound';
      at: Date;
    }[]
  >`with ${contacts(tx, workspace, schema, { jobs: tx`j.id=any(${jobIds}::uuid[])` })}
    select s.id,(select r.log_line from job_runs r where r.workspace_id=${workspace}
        and r.job_id=s.id and r.state='settled' and r.log_line is not null
        order by r.number desc limit 1) as standing,
      last.channel,last.direction,last.at
    from scope s left join lateral (select c.channel,c.direction,c.at from contacts c
      where c.job_id=s.id order by c.at desc,c.id desc limit 1) last on true`;
  return new Map(
    rows.map(({ id, standing, channel, direction, at }) => [
      id,
      {
        standing,
        lastContact: channel ? { channel, direction, at: at.toISOString() } : null,
      },
    ]),
  );
}
type JobStanding = {
  standing: string | null;
  lastContact: Pick<AutomationContact, 'channel' | 'direction' | 'at'> | null;
};
