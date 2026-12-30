import { wakeNumberWaits } from '../db/automation-decisions.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { lockPhoneIngress } from '../voice-agent-runtime/phone-lock.js';
import { attachNumber, detachLine, numberLine } from '../voice-agents/numbers.js';
import { OPERATOR } from './actor.js';

function phoneNumber(value: string) {
  if (!/^\+[1-9][0-9]{7,14}$/.test(value))
    throw new AppError(400, 'invalid_phone', 'Use an international phone number in E.164 format');
  return value;
}

const taken = () =>
  new AppError(409, 'customer_number_assigned', 'This number or Twilio SID is already assigned');

export function listCustomerNumbers(sql: Sql) {
  return sql<
    {
      number: string;
      workspace_id: string;
      workspace: string;
      agent_id: string | null;
      whatsapp: boolean;
    }[]
  >`
    select n.number, n.workspace_id, w.name as workspace, l.agent_id, n.whatsapp
    from customer_numbers n
    join workspaces w on w.id = n.workspace_id
    left join voice_agent_lines l on l.workspace_id = n.workspace_id and l.number_id = n.id
      and l.detached_at is null
    where n.provider = 'twilio' and n.unassigned_at is null
    order by n.number`;
}

export async function assignCustomerNumber(
  sql: Sql,
  input: {
    number: string;
    workspace: string;
    /** Who answers it. Without one, a workspace Admin or their agent decides. */
    agent?: string;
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
  if (input.agent !== undefined && !isUuid(input.agent))
    throw new AppError(400, 'invalid_request', 'Use the agent UUID');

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
    const [agent] = input.agent
      ? await tx<{ id: string; name: string }[]>`
        select id, name from voice_agents where workspace_id = ${workspace.id} and id = ${input.agent}`
      : [];
    if (input.agent && !agent) throw notFound('voice agent in that workspace');
    if (input.confirmWorkspace !== workspace.id) {
      throw new AppError(
        400,
        'customer_number_confirmation_required',
        `Confirm that ${number} belongs to "${workspace.name}"${agent ? ` and reaches "${agent.name}"` : ''}. Re-run with --confirm-workspace ${workspace.id}.`,
      );
    }

    const [assigned] = await tx<
      { id: string; number: string; workspace_id: string; provider_id: string }[]
    >`
      select id, number, workspace_id, provider_id from customer_numbers
      where unassigned_at is null
        and (number = ${number} or (provider = 'twilio' and provider_id = ${providerId}))
      limit 1`;
    if (
      assigned &&
      (assigned.number !== number ||
        assigned.workspace_id !== workspace.id ||
        assigned.provider_id !== providerId)
    )
      throw taken();
    let numberId = assigned?.id;
    if (!numberId) {
      const [row] = await tx<{ id: string }[]>`insert into customer_numbers
        (workspace_id, number, provider, provider_id, assigned_by)
        values (${workspace.id}, ${number}, 'twilio', ${providerId}, ${tx.json(OPERATOR)}) returning id`;
      if (!row) throw new Error('Number insertion returned no id');
      numberId = row.id;
    }
    if (agent) {
      const answers = await numberLine(tx, workspace.id, numberId);
      // Moving a number is the workspace's own decision.
      if (answers && answers.agent_id !== agent.id) throw taken();
      await attachNumber(tx, {
        workspaceId: workspace.id,
        agentId: agent.id,
        numberId,
        actor: OPERATOR,
      });
    }
    await wakeNumberWaits(tx, workspace.id);
    return { number, workspace, agent: agent ?? null };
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
      const line = await numberLine(tx, assignment.workspace_id, assignment.id);
      if (line) await detachLine(tx, assignment.workspace_id, line.id, OPERATOR);
    }
    return { number, unassigned: !!removed };
  });
}

/** The operator registered the number as a WhatsApp sender in Twilio, and Meta approved it. */
export async function setCustomerNumberWhatsApp(sql: Sql, raw: string, whatsapp: boolean) {
  const number = phoneNumber(raw);
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Tx;
    const [assignment] = await tx<{ workspace_id: string }[]>`select workspace_id
      from customer_numbers where number=${number} and provider='twilio' and unassigned_at is null`;
    if (!assignment) throw notFound('assigned customer number');
    // What sends from the number or receives on it holds this lock, shared.
    await lockJobConfiguration(tx, assignment.workspace_id, true);
    await lockPhoneIngress(tx);
    const [row] = await tx<
      { whatsapp: boolean }[]
    >`update customer_numbers set whatsapp = ${whatsapp},
      whatsapp_changed_by = ${tx.json(OPERATOR)}
      where number = ${number} and provider = 'twilio' and unassigned_at is null
        and workspace_id = ${assignment.workspace_id} returning whatsapp`;
    if (!row) throw notFound('assigned customer number');
    return { number, whatsapp: row.whatsapp };
  });
}
