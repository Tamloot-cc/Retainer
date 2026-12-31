import type { CustomerFinish } from '@retainer/shared';
import { agentTaskDriver } from '../agent-sessions/dispatch.js';
import { expireCall } from '../agents/call-end.js';
import { isAgentCall } from '../agents/call-view.js';
import { type Config, customerApiConfig } from '../config.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared } from '../db/tx.js';
import { log as serverLog } from '../log.js';
import { logCustomerEvent } from '../memory/customer-event.js';
import { logCallRecording } from '../recordings/customer-call.js';
import { transcriptBody } from '../recordings/log.js';
import type { CustomerMessageSender } from '../voice-agent-runtime/provider.js';
import {
  type ConversationRow,
  callRecordingLogsEvent,
  conversationVersion,
  customerActor,
} from '../voice-agents/conversation.js';
import { CustomerLines } from '../voice-agents/lines.js';
import { logMissedCustomerEvent } from '../voice-agents/missed.js';
import { endOutboundCall } from '../voice-agents/outbound.js';
import { CUSTOMER_TEXT_MODEL } from '../voice-agents/service.js';

/**
 * WhatsApp maintenance. A process with the agent runtime and Twilio moves
 * conversations along; one without them (a split worker, or a deployment
 * whose settings were removed) only ends conversations quiet past the reply
 * window. In split Compose deployments the API process sweeps (index.ts).
 */
export function customerWorkerLines(config: Config, sql: Sql, send?: CustomerMessageSender) {
  const driver = agentTaskDriver(config);
  const { twilio, limits } = customerApiConfig(config);
  const secret = config.RETAINER_AGENT_RUNTIME_SECRET;
  return new CustomerLines(
    sql,
    { ...(driver && secret && { text: { secret, model: CUSTOMER_TEXT_MODEL } }), limits, twilio },
    { driver, send },
  );
}

export async function sweepVoiceAgents(sql: Sql, stopped?: () => boolean, lines?: CustomerLines) {
  const workspaces = await sql<{ workspace_id: string }[]>`
    select workspace_id from retainer_voice_agents_due(100)`;
  // Expired web-link start counts (links.ts), whether or not member WhatsApp runs.
  await sql`delete from agent_whatsapp_rates where key like 'customer-web:%' and resets_at <= now()`;
  for (const { workspace_id: workspace } of workspaces) {
    if (stopped?.()) return;
    const due = await inWorkspace(
      sql,
      workspace,
      (tx) => tx<{ id: string; status: string; outcome: string | null; agents: boolean }[]>`
      select c.id,c.status,c.outcome,${isAgentCall(tx, tx`c.`)} as agents
      from customer_conversations c
      left join recordings r on r.workspace_id=c.workspace_id and r.id=c.id and r.source='call'
      where (c.status='ended' and c.agent_id is not null and c.event_id is null and c.outcome='missed')
        or (c.line_id is null or c.channel = 'voice') and (
        (c.status='ringing' and c.admission_expires_at<=now())
        or (c.status='open' and c.deadline+interval '1 minute'<=now())
        or (c.status='ended' and c.agent_id is not null and c.event_id is null and r.status in ('failed','discarded')))
      order by c.created_at,c.id limit 100`,
    );
    for (const row of due) {
      if (stopped?.()) return;
      try {
        // An agent's call ends in one transaction with everything that follows from it.
        if (row.agents) await expireCall(sql, workspace, row.id);
        else if (row.status === 'ended' && row.outcome === 'missed')
          await logMissedCustomerEvent(sql, workspace, row.id);
        else if (row.status === 'ended')
          await logCallRecording(sql, workspace, row.id, transcriptBody);
        else await endExpired(sql, workspace, row.id);
      } catch (error) {
        serverLog.error(
          `Customer conversation maintenance failed for ${row.id}: ${(error as Error).message}`,
        );
      }
    }
    if (!stopped?.()) await lines?.sweep(workspace, stopped);
  }
}

async function endExpired(sql: Sql, workspace: string, id: string) {
  return inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    const [expired] = await tx<
      ConversationRow[]
    >`select * from customer_conversations where id=${id}
      and (line_id is null or channel = 'voice')
      and ((status='ringing' and admission_expires_at<=now())
        or (status='open' and deadline+interval '1 minute'<=now()))
      for no key update skip locked`;
    if (!expired) return;
    if (expired.direction === 'outbound') return endOutboundCall(tx, expired, 'failed');
    const result: CustomerFinish = {
      outcome: expired.status === 'ringing' ? 'missed' : 'failed',
      summary: '',
      transcript: [],
    };
    const [ended] = await tx<ConversationRow[]>`update customer_conversations
      set status = 'ended', outcome = ${result.outcome}, finish = ${tx.json(jsonValue(result))},
        admission_hash = null, token_hash = null,
        ended_at = case when started_at is null then created_at else deadline end
      where id = ${id} and status = ${expired.status} returning *`;
    if (!ended || ended.preview_by) return;
    if (await callRecordingLogsEvent(tx, id)) return;
    const { definition } = await conversationVersion(tx, ended);
    await logCustomerEvent(tx, ended, definition, customerActor(ended, definition.name));
  });
}
