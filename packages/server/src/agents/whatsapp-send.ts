import { type WhatsAppDeliveryStatus, whatsappDeliveryStatus } from '@retainer/shared';
import { z } from 'zod';
import { readAction, resolveJobAction, submitJobAction } from '../assignment-runtime/actions.js';
import { lockJobAdmission } from '../assignment-runtime/authority.js';
import {
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
} from '../assignment-runtime/delivery.js';
import { answeringVersion, lockJob } from '../assignment-runtime/state.js';
import type { AssignmentLease, JobAction } from '../assignment-runtime/types.js';
import { lockWorkspaceTemplates, workspaceTemplates } from '../assignment-runtime/whatsapp.js';
import { CustomerSendRefused, type CustomerTypingSender } from '../channel-runtime/provider.js';
import {
  deliveryAdvances,
  deliveryFailure,
  providerRejected,
  twilioDelivery,
  type WhatsAppProvider,
  type WhatsAppTextSender,
} from '../channel-runtime/whatsapp-transport.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import {
  dropEmptyChat,
  keepSending,
  keepSendResult,
  lockChat,
} from '../whatsapp-channel/messages.js';
import {
  lockAddress,
  refuseOwned,
  refuseSend,
  releaseAddress,
  SendRefused,
  takeAddress,
} from './addresses.js';
import type { HoldGrant, OutsideService } from './mail.js';
import { callAddress, phoneEnvelope } from './phone.js';
import { jobRules } from './rules.js';
import {
  agentNumber,
  checkWindow,
  envelopeAddress,
  templateUnavailable,
  textWindow,
  type WhatsAppEnvelope,
  whatsappEnvelope,
} from './whatsapp.js';

/**
 * An agent's WhatsApp message on its way out (agents-rebuild-step-3 §5.5, §7).
 * One transaction grants it: under the chat's and the address's locks it checks
 * the window and what the person wrote since, takes the address, and saves the
 * message as one that may go out. Twilio is asked after that, once. Its answer
 * or its signed callback, whichever comes first, says what became of it.
 */

export const agentWhatsAppStatusPath = '/agents/hooks/twilio/whatsapp-status';

/** What reaches Twilio: directly, or through the function that can (§9). */
export type AgentWhatsAppProvider = {
  text: WhatsAppTextSender;
  templates: WhatsAppProvider;
  typing?: CustomerTypingSender | undefined;
};

export type SendReceipt = {
  workspace: string;
  actionId: string;
  nonce: string;
  messageSid: string;
  from: string;
  to: string;
  status: WhatsAppDeliveryStatus;
  errorCode?: string | undefined;
};

/** How far a message got, as its action keeps it. */
const deliverySchema = z.object({
  status: whatsappDeliveryStatus,
  reason: z.string().nullable(),
});
export const deliveryOf = (action: Pick<JobAction, 'kind' | 'result'>) =>
  action.kind === 'whatsapp' ? (deliverySchema.safeParse(action.result).data ?? null) : null;

/** Whom a message goes to: the chat first, then the address, everywhere. */
async function lockConversation(tx: Tx, ws: string, envelope: WhatsAppEnvelope) {
  const chat = await lockChat(tx, ws, {
    number: envelope.from,
    contact: envelope.to,
    at: new Date(),
  });
  const address = envelopeAddress(envelope);
  await lockAddress(tx, ws, address);
  return { chat, address };
}

/** Locks what a message's result changes: the chat, the address, then the assignment. */
async function lockSend(tx: Tx, workspaceId: string, actionId: string, nonce: string) {
  await lockSchemaShared(tx, workspaceId);
  await lockJobConfiguration(tx, workspaceId);
  const [ref] = await tx<
    { assignment_id: string; agent_id: string; resolved_input: unknown }[]
  >`select a.assignment_id,j.agent_id,a.resolved_input from assignment_actions a
      join assignments j on j.workspace_id=a.workspace_id and j.id=a.assignment_id
    where a.workspace_id=${workspaceId} and a.id=${actionId} and a.kind='whatsapp'
      and a.dispatch_nonce=${nonce} `;
  if (!ref) return undefined;
  const envelope = whatsappEnvelope.parse(ref.resolved_input);
  const { address } = await lockConversation(tx, workspaceId, envelope);
  await lockPlanRouting(tx, workspaceId, ref.agent_id);
  if (!(await lockJob(tx, workspaceId, ref.assignment_id))) return undefined;
  const action = await readAction(tx, workspaceId, ref.assignment_id, actionId, true);
  return { jobId: ref.assignment_id, planId: ref.agent_id, envelope, address, action };
}

/**
 * Taken before the routing and the job of whoever settles an unknown action by
 * their own word: a member, or the assignment itself.
 */
export async function lockUnknownSend(tx: Tx, ws: string, jobId: string, actionId: string) {
  const [send] = await tx<{ kind: string; resolved_input: unknown }[]>`
    select kind,resolved_input from assignment_actions
    where workspace_id=${ws} and assignment_id=${jobId} and id=${actionId}
      and kind in ('whatsapp','call')`;
  if (send?.kind === 'call')
    return lockAddress(tx, ws, callAddress(phoneEnvelope.parse(send.resolved_input)));
  const envelope = whatsappEnvelope.safeParse(send?.resolved_input).data;
  if (envelope) await lockConversation(tx, ws, envelope);
}

/** That word reaches the chat, and frees an address taken for a message that never went out. */
export async function keepSettledSend(tx: Tx, ws: string, action: JobAction) {
  const { kind, resolved_input: input } = action;
  if (kind !== 'whatsapp' && kind !== 'call') return;
  const failed = action.status === 'failed';
  if (kind === 'whatsapp')
    await keepSendResult(tx, ws, action.id, { status: failed ? 'failed' : 'sent' });
  if (!failed) return;
  const address =
    kind === 'call'
      ? callAddress(phoneEnvelope.parse(input))
      : envelopeAddress(whatsappEnvelope.parse(input));
  await releaseAddress(tx, ws, address, { jobId: action.assignment_id, actionId: action.id });
}

export class AgentWhatsApp implements OutsideService {
  constructor(
    private readonly sql: Sql,
    private readonly provider: AgentWhatsAppProvider,
    private readonly publicOrigin: string,
  ) {}

  dispatch = async (
    lease: AssignmentLease,
    action: JobAction,
    _until?: number,
    hold?: HoldGrant,
  ): Promise<JobAction> => {
    const envelope = whatsappEnvelope.parse(action.resolved_input);
    const ws = lease.workspaceId;
    let granted: JobAction;
    try {
      // Asked before the locks: nothing waits for Twilio while they are held.
      const approved =
        envelope.template &&
        (await this.provider.templates.lookup(envelope.template.sid).catch(() => null));
      const grant = (tx: Tx) => this.grant(tx, lease, action, envelope, approved);
      granted = await inWorkspace(this.sql, ws, (tx) => (hold ? hold(tx, grant) : grant(tx)));
    } catch (error) {
      if (!(error instanceof SendRefused)) throw error;
      return refuseSend(this.sql, lease, action.id, error);
    }
    const nonce = granted.dispatch_nonce;
    if (!granted.dispatchGranted || !nonce) return granted;
    return this.send(ws, action.id, nonce, envelope);
  };

  private async grant(
    tx: Tx,
    lease: AssignmentLease,
    action: JobAction,
    envelope: WhatsAppEnvelope,
    approved: unknown,
  ): Promise<JobAction> {
    const ws = lease.workspaceId;
    await lockJobAdmission(tx, lease);
    const number = await agentNumber(tx, ws, envelope.numberId);
    if (!number?.whatsapp)
      throw new SendRefused(
        'channel_unavailable',
        `WhatsApp is no longer available on ${envelope.from}.`,
        { numberId: envelope.numberId },
      );
    // A new version may have left the number since this run began. The answer to what is sent
    // from it would reach nobody.
    const [current] = await tx<{ id: string | null }[]>`
      select v.definition#>>'{channels,whatsapp,numberId}' as id from assignments j
        join agents p on p.workspace_id=j.workspace_id and p.id=j.agent_id
        join agent_versions v on v.workspace_id=p.workspace_id and v.id=${answeringVersion(tx)}
      where j.workspace_id=${ws} and j.id=${lease.jobId}`;
    if (current?.id !== envelope.numberId)
      throw new SendRefused(
        'channel_unavailable',
        `The agent no longer uses ${envelope.from}. Its next run has the channels it uses now.`,
        { numberId: envelope.numberId },
      );
    if (envelope.template) {
      // An operator changes the templates only under this lock.
      await lockWorkspaceTemplates(tx, ws);
      const [stored] = await workspaceTemplates(tx, ws, [envelope.template.id]);
      if (!stored) throw templateUnavailable('missing');
      if (!approved) throw templateUnavailable('not approved');
      if (
        stored.sid !== envelope.template.sid ||
        requestHash(approved) !== requestHash(stored.content)
      )
        throw templateUnavailable('changed');
    }
    const { chat, address } = await lockConversation(tx, ws, envelope);
    await refuseOwned(tx, ws, address, lease.jobId);
    const granted = await submitJobAction(tx, lease, action.id, {}, jobRules);
    if (!granted.dispatchGranted) {
      if (chat.created) await dropEmptyChat(tx, ws, chat.id);
      return granted;
    }
    // Thrown after the grant, it undoes it: the send is refused in a transaction of its own.
    // What the person just wrote is told first, since it also opens the window.
    if (!envelope.template)
      await checkWindow(tx, ws, await textWindow(tx, ws, envelope.from, envelope.to, lease.jobId));
    await takeAddress(tx, ws, address, lease.jobId, action.id);
    const [author] = await tx<{ name: string }[]>`select v.name from assignments j
      join agent_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
      where j.workspace_id=${ws} and j.id=${lease.jobId}`;
    await keepSending(tx, ws, chat.id, {
      key: action.id,
      author: { type: 'agent', id: lease.jobId, ...(author && { name: author.name }) },
      kind: envelope.template ? 'template' : 'text',
      text: envelope.text,
      buttons: envelope.template?.buttons ?? [],
    });
    return granted;
  }

  private async send(ws: string, actionId: string, nonce: string, envelope: WhatsAppEnvelope) {
    const { from, to, text, template } = envelope;
    const url = new URL(agentWhatsAppStatusPath, this.publicOrigin);
    url.search = new URLSearchParams({ workspace: ws, action: actionId, nonce }).toString();
    const statusCallback = url.href;
    try {
      const accepted = template
        ? await this.provider.templates.send({
            from,
            to,
            sid: template.sid,
            variables: template.variables,
            statusCallback,
          })
        : await this.provider.text({ from, to, body: text, statusCallback });
      if (providerRejected(accepted))
        return this.refused(
          ws,
          actionId,
          nonce,
          accepted.errorCode,
          'WhatsApp refused the message.',
        );
      return await this.receive({
        workspace: ws,
        actionId,
        nonce,
        messageSid: accepted.messageSid,
        from,
        to,
        status: twilioDelivery(accepted.status) ?? 'accepted',
      });
    } catch (error) {
      if (error instanceof CustomerSendRefused)
        return this.refused(ws, actionId, nonce, error.code, error.message);
      if (error instanceof AppError) throw error;
      // It may have gone out. Only the callback, a member or the agent's own check settles it.
      return this.settled(ws, actionId, nonce, (tx) =>
        resolveJobAction(tx, ws, actionId, nonce, {
          status: 'unknown',
          errorCode: 'dispatch_unconfirmed',
        }),
      );
    }
  }

  private settled(
    ws: string,
    actionId: string,
    nonce: string,
    settle: (tx: Tx, send: NonNullable<Awaited<ReturnType<typeof lockSend>>>) => Promise<JobAction>,
  ) {
    return inWorkspace(this.sql, ws, async (tx) => {
      const send = await lockSend(tx, ws, actionId, nonce);
      if (!send) throw new AppError(409, 'stale_dispatch', 'this message was sent again since');
      return settle(tx, send);
    });
  }

  /** Twilio said no: nothing went out, and an address taken for it alone is free again. */
  private refused(
    ws: string,
    actionId: string,
    nonce: string,
    code: number | undefined,
    message: string,
  ) {
    return this.settled(ws, actionId, nonce, async (tx, { address, jobId }) => {
      const action = await resolveJobAction(tx, ws, actionId, nonce, {
        status: 'failed',
        errorCode: code ? `twilio_${code}` : 'whatsapp_refused',
        result: { message },
      });
      if (action.status !== 'failed') return action;
      await keepSendResult(tx, ws, actionId, { status: 'failed' });
      await releaseAddress(tx, ws, address, { jobId, actionId });
      return action;
    });
  }

  /** Twilio's word on a message: its answer, or a callback, which may come first or late. */
  receive(receipt: SendReceipt): Promise<JobAction> {
    const { workspace: ws, actionId, nonce, messageSid, status } = receipt;
    return this.settled(ws, actionId, nonce, async (tx, { envelope, action, jobId, planId }) => {
      if (envelope.from !== receipt.from || envelope.to !== receipt.to) return action;
      if (action.provider_message_id && action.provider_message_id !== messageSid) return action;
      await keepSendResult(tx, ws, actionId, {
        status: status === 'failed' ? 'failed' : 'sent',
        providerMessageId: messageSid,
      });
      // Settled as not sent, by a member or its own agent: that word stands.
      if (action.status === 'failed') return action;
      const prior = deliveryOf(action)?.status;
      if (!deliveryAdvances(prior, status)) return action;
      const reason = deliveryFailure(receipt);
      const result = { sent: true, messageId: messageSid, status, reason };
      let saved = action;
      if (action.status === 'done')
        [saved = action] = await tx<JobAction[]>`update assignment_actions
          set result=coalesce(result,'{}'::jsonb) || ${tx.json(result)}::jsonb,
            provider_message_id=${messageSid} where id=${actionId} returning *`;
      else
        saved = await resolveJobAction(
          tx,
          ws,
          actionId,
          nonce,
          { status: 'done', result, providerMessageId: messageSid },
          // One event tells the assignment. A function goes on with its step's result as well.
          !reason || !!action.parent_id,
        );
      if (reason)
        await routeJobDelivery(tx, ws, {
          planId,
          sourceKind: 'whatsapp_failure',
          sourceScope: 'twilio',
          sourceId: actionId,
          kind: 'whatsapp_failure',
          payload: { actionId, to: envelope.to, reason },
          jobIds: [jobId],
        });
      return saved;
    });
  }

  /** Shows typing to whoever wrote what this run is answering. */
  async typing(lease: AssignmentLease) {
    const show = this.provider.typing;
    if (!show) return;
    const rows = await inWorkspace(
      this.sql,
      lease.workspaceId,
      (tx) => tx<{ id: string }[]>`select distinct on (i.payload->>'from')
          i.payload->>'messageId' as id
        from assignment_inbox i join assignment_runs r on r.workspace_id=i.workspace_id and r.id=i.run_id
        where i.workspace_id=${lease.workspaceId} and i.assignment_id=${lease.jobId}
          and i.run_id=${lease.runId} and r.fence=${lease.fence}::bigint and r.state='leased'
          and i.payload->>'channel'='whatsapp' and i.payload ? 'messageId'
        order by i.payload->>'from',i.seq desc`,
    );
    await Promise.all(rows.map(({ id }) => show(id, Date.now() + 5_000)));
  }
}
