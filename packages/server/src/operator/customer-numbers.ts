import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { lockPhoneIngress } from '../voice-agent-runtime/phone-lock.js';
import { OPERATOR } from './actor.js';

function phoneNumber(value: string) {
  if (!/^\+[1-9][0-9]{7,14}$/.test(value))
    throw new AppError(400, 'invalid_phone', 'Use an international phone number in E.164 format');
  return value;
}

export function listCustomerNumbers(sql: Sql) {
  return sql<
    {
      number: string;
      workspace_id: string;
      workspace: string;
      agent_id: string;
      whatsapp: boolean;
    }[]
  >`
    select n.number, n.workspace_id, w.name as workspace, l.agent_id, n.whatsapp
    from customer_numbers n
    join workspaces w on w.id = n.workspace_id
    join voice_agent_lines l on l.workspace_id = n.workspace_id and l.number_id = n.id
    where n.provider = 'twilio' and n.unassigned_at is null and l.detached_at is null
    order by n.number`;
}

export async function assignCustomerNumber(
  sql: Sql,
  input: {
    number: string;
    workspace: string;
    agent: string;
    providerId: string;
    confirmWorkspace?: string;
    hosted?: boolean;
  },
) {
  const number = phoneNumber(input.number);
  if (input.hosted && !number.startsWith('+972'))
    throw new AppError(400, 'invalid_phone', 'Hosted voice agents require an Israeli number');
  if (!/^PN[a-fA-F0-9]{32}$/.test(input.providerId))
    throw new AppError(400, 'invalid_request', 'Use the incoming phone number SID from Twilio');
  const providerId = `PN${input.providerId.slice(2).toLowerCase()}`;
  if (!isUuid(input.agent)) throw new AppError(400, 'invalid_request', 'Use the agent UUID');

  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Tx;
    const [candidate] = await tx<{ id: string }[]>`
      select id from workspaces
      where ${isUuid(input.workspace) ? tx`id = ${input.workspace}` : tx`slug = ${input.workspace}`}
        and deletion_scheduled_at is null`;
    if (!candidate) throw notFound('workspace');
    await lockJobConfiguration(tx, candidate.id, true);
    const [workspace] = await tx<{ id: string; name: string }[]>`select id,name from workspaces
      where id=${candidate.id} and deletion_scheduled_at is null for share`;
    if (!workspace) throw notFound('workspace');
    await lockPhoneIngress(tx);
    const [agent] = await tx<{ id: string; name: string; active_version_id: string | null }[]>`
      select id, name, active_version_id from voice_agents
      where workspace_id = ${workspace.id} and id = ${input.agent}
      for share`;
    // A joint setup reserves its first line before the decision. It cannot
    // receive calls until its exact Voice and follow-up are both published.
    const [reserved] =
      agent && !agent.active_version_id
        ? await tx<{ line_id: string }[]>`
        select d.proposed_triggers->0->'source'->>'lineId' as line_id
        from automation_requests a
        join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
        join voice_agent_proposals p on p.workspace_id=a.workspace_id and p.id::text=a.voice_receipt->>'revision'
        where a.workspace_id=${workspace.id} and a.journey and a.job_setup->>'combined'='true'
          and a.cancelled_at is null and d.cancelled_at is null and p.withdrawn_at is null
          and p.published_version_id is null and p.agent_id=${input.agent}
          and d.proposed_triggers->0->'source'->>'agentId'=${input.agent}`
        : [];
    if (!agent || (!agent.active_version_id && !reserved?.line_id))
      throw notFound('published voice agent or pending phone setup in that workspace');
    if (input.confirmWorkspace !== workspace.id) {
      throw new AppError(
        400,
        'customer_number_confirmation_required',
        `Confirm that ${number} should reach "${agent.name}" in "${workspace.name}". Re-run with --confirm-workspace ${workspace.id}.`,
      );
    }

    const [assigned] = await tx<
      { number: string; workspace_id: string; provider_id: string; agent_id: string | null }[]
    >`
      select n.number, n.workspace_id, n.provider_id, l.agent_id
      from customer_numbers n
      left join voice_agent_lines l on l.workspace_id = n.workspace_id and l.number_id = n.id
        and l.detached_at is null
      where n.unassigned_at is null
        and (n.number = ${number} or (n.provider = 'twilio' and n.provider_id = ${providerId}))
      limit 1`;
    if (assigned) {
      if (
        assigned.number !== number ||
        assigned.workspace_id !== workspace.id ||
        assigned.provider_id !== providerId ||
        assigned.agent_id !== agent.id
      )
        throw new AppError(
          409,
          'customer_number_assigned',
          'This number or Twilio SID is already assigned',
        );
      return { number, workspace, agent };
    }

    if (
      reserved &&
      (await tx`select id from voice_agent_lines where id=${reserved.line_id}`).length
    )
      throw new AppError(
        409,
        'automation_line_unavailable',
        'This setup already reserved its line. Prepare a fresh setup if that line was removed.',
      );
    const [row] = await tx<{ id: string }[]>`insert into customer_numbers
      (workspace_id, number, provider, provider_id, assigned_by)
      values (${workspace.id}, ${number}, 'twilio', ${providerId}, ${tx.json(OPERATOR)}) returning id`;
    if (!row) throw new Error('Number insertion returned no id');
    if (reserved)
      await tx`insert into voice_agent_lines (id, workspace_id, agent_id, number_id)
        values (${reserved.line_id}, ${workspace.id}, ${agent.id}, ${row.id})`;
    else
      await tx`insert into voice_agent_lines (workspace_id, agent_id, number_id)
      values (${workspace.id}, ${agent.id}, ${row.id})`;
    return { number, workspace, agent };
  });
}

export async function unassignCustomerNumber(sql: Sql, raw: string) {
  const number = phoneNumber(raw);
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Tx;
    const [assignment] = await tx<{ id: string; workspace_id: string }[]>`select id,workspace_id
      from customer_numbers where number=${number} and provider='twilio' and unassigned_at is null`;
    if (!assignment) return { number, unassigned: false };
    await lockJobConfiguration(tx, assignment.workspace_id, true);
    await lockPhoneIngress(tx);
    const [removed] = await tx`
      update customer_numbers set unassigned_at = now(), unassigned_by = ${tx.json(OPERATOR)}
      where id=${assignment.id} and unassigned_at is null returning id`;
    if (removed) {
      const lines = await tx<{ id: string }[]>`update voice_agent_lines set detached_at=now()
        where workspace_id=${assignment.workspace_id} and number_id=${assignment.id}
          and detached_at is null returning id`;
      await tx`update job_triggers set status='blocked',blocked_code='line_detached',updated_at=clock_timestamp()
        where workspace_id=${assignment.workspace_id} and status='enabled' and source_kind='inbound_call'
          and source_spec->>'lineId'=any(${lines.map(({ id }) => id)}::text[])`;
    }
    return { number, unassigned: !!removed };
  });
}

/** The operator registered the number as a WhatsApp sender in Twilio, and Meta approved it. */
export async function setCustomerNumberWhatsApp(sql: Sql, raw: string, whatsapp: boolean) {
  const number = phoneNumber(raw);
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Tx;
    await lockPhoneIngress(tx);
    const [row] = await tx<
      { whatsapp: boolean }[]
    >`update customer_numbers set whatsapp = ${whatsapp},
      whatsapp_changed_by = ${tx.json(OPERATOR)}
      where number = ${number} and provider = 'twilio' and unassigned_at is null returning whatsapp`;
    if (!row) throw notFound('assigned customer number');
    return { number, whatsapp: row.whatsapp };
  });
}
