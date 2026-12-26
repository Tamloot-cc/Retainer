import {
  type Actor,
  JOB_WHATSAPP_OPERATION,
  jobWhatsAppRequestSchema,
  type WhatsAppDeliveryStatus,
  whatsappDeliveryStatus,
} from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import { requestHash } from '../idempotency.js';
import {
  actionOperation,
  readAction,
  refuseReservedSend,
  reserveJobAction,
  resolveJobAction,
  ruleRefusal,
  submitJobAction,
} from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import {
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
} from '../job-runtime/delivery.js';
import { familyScope, requireFamilyRecord } from '../job-runtime/family-fence.js';
import { lockJob } from '../job-runtime/state.js';
import type {
  JobAction,
  JobAuthority,
  JobCapability,
  JobEffect,
  JobLease,
  JobRules,
  SendRefusal,
} from '../job-runtime/types.js';
import {
  lockWorkspaceTemplates,
  whatsappLines,
  workspaceTemplates,
} from '../job-runtime/whatsapp.js';
import { log } from '../log.js';
import { logWhatsAppEvent } from '../memory/whatsapp-event.js';
import { findLiveRecord } from '../records/read.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { lockPhoneBudget } from '../voice-agent-runtime/phone-lock.js';
import { confirmedContacts, whatsappRefusal } from './capabilities.js';
import { activeField, definitionObject } from './definition.js';
import { callableNumbers } from './scope.js';
import {
  availableWhatsAppLines,
  CustomerSendRefused,
  loadCustomerVersion,
  type VoiceAgents,
} from './service.js';
import { sendWithCopy } from './whatsapp-copy.js';
import { renderWhatsAppTemplate, type WhatsAppProvider } from './whatsapp-provider.js';

export const whatsappStatusPath = '/voice-agents/hooks/twilio/whatsapp-status';
const whatsappOperation = ({ capability }: Pick<JobEffect, 'capability'>) =>
  ({
    kind: 'whatsapp',
    operation: JOB_WHATSAPP_OPERATION,
    ...(capability && { capability }),
  }) as const;

const envelopeSchema = z.object({
  numberId: z.uuid(),
  from: z.e164(),
  to: z.e164(),
  sid: z.string(),
  templateName: z.string().optional(),
  recordId: z.uuid(),
});
type Envelope = z.infer<typeof envelopeSchema>;
const envelopeIdentity = envelopeSchema.omit({ templateName: true });

function sameEnvelope(a: Envelope, b: Envelope): boolean {
  return requestHash(envelopeIdentity.parse(a)) === requestHash(envelopeIdentity.parse(b));
}

const snapshotSchema = envelopeSchema.extend({
  eventType: z.uuid(),
  focus: z.uuid().nullable(),
  summary: z.string(),
});
const resultSchema = z.object({
  status: whatsappDeliveryStatus,
  eventId: z.uuid().nullable(),
  reason: z.string().nullable(),
});
const deliveryRank = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 2 } as const;

export function twilioDelivery(status: string): WhatsAppDeliveryStatus | undefined {
  switch (status) {
    case 'accepted':
    case 'queued':
    case 'sending':
    case 'scheduled':
      return 'accepted';
    case 'sent':
    case 'delivered':
    case 'read':
      return status;
    case 'undelivered':
    case 'failed':
    case 'canceled':
      return 'failed';
  }
}

type Receipt = {
  workspace: string;
  actionId: string;
  nonce: string;
  messageSid: string;
  from: string;
  to: string;
  status: WhatsAppDeliveryStatus;
  errorCode?: string;
};

/** Why a capability's message may no longer go out: consent or its booking changed while it waited. */
async function capabilityRefusal(
  tx: Tx,
  schema: CompiledSchema,
  { name, versionId, booking }: JobCapability,
  contact: { id: string; data: Record<string, unknown> },
): Promise<SendRefusal | null> {
  const { definition } = await loadCustomerVersion(tx, versionId);
  const action = definition.actions.find((entry) => entry.name === name);
  if (action?.kind !== 'whatsapp_send' && action?.kind !== 'whatsapp_template')
    return 'whatsapp_template_unavailable';
  if (whatsappRefusal(schema, action, contact.data)) return 'whatsapp_no_consent';
  if (action.kind === 'whatsapp_send') return null;
  const [record] = await tx<{ id: string; data: Record<string, unknown> }[]>`select id,data
    from records where id=${booking ?? null} and deleted_at is null`;
  const contacts = record && (await confirmedContacts(tx, schema, action, record));
  return contacts?.includes(contact.id) ? null : 'whatsapp_booking_changed';
}

/** The automation a job works for: the agent its plan belongs to, or the plan itself. */
async function jobAuthor(tx: Tx, { workspaceId, jobId }: JobLease): Promise<Actor> {
  const [row] = await tx<{ id: string; name: string }[]>`
    select coalesce(a.id, p.id) as id, coalesce(a.name, v.name) as name from jobs j
    join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    left join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id
    where j.workspace_id=${workspaceId} and j.id=${jobId}`;
  return { type: 'agent', id: row?.id ?? jobId, ...(row && { name: row.name }) };
}

export class OutboundWhatsApp {
  constructor(
    private readonly sql: Sql,
    private readonly agents: VoiceAgents,
    private readonly provider: WhatsAppProvider,
    private readonly publicOrigin: string,
    private readonly rules: JobRules,
  ) {}

  async enqueue(tx: Tx, lease: JobLease, request: JobEffect, guard?: (tx: Tx) => Promise<void>) {
    if (request.operation !== JOB_WHATSAPP_OPERATION)
      throw forbidden('this job operation has no approved adapter');
    const input = jobWhatsAppRequestSchema.parse(request.input);
    const operation = whatsappOperation(request);
    const { authority } = await admitJob(tx, lease, operation);
    await guard?.(tx);
    let envelope: Envelope | undefined;
    const action = await reserveJobAction(tx, lease, {
      rules: this.rules,
      intent: request.intent,
      operation,
      input,
      pinned: (prior) => envelopeSchema.safeParse(prior.resolved_input).success,
      refuse: async () => {
        const current = await this.resolve(tx, lease, authority, input, request.capability);
        if (typeof current === 'string') return current;
        envelope = current.envelope;
        return null;
      },
    });
    if (envelope && action.status === 'pending') {
      const prior = envelopeSchema.safeParse(action.resolved_input);
      if (prior.success && !sameEnvelope(prior.data, envelope))
        return refuseReservedSend(tx, action, 'whatsapp_recipient_changed');
      if (!prior.success)
        await tx`update job_actions set resolved_input=${tx.json(jsonValue(envelope))} where id=${action.id}`;
    }
    return action;
  }

  async retry(_tx: Tx, _lease: JobLease, action: JobAction) {
    // The replacement already carries the original request and envelope.
    return action;
  }

  /** The caller has admitted the job in this transaction, so its authority cannot change. */
  private async resolve(
    tx: Tx,
    lease: JobLease,
    authority: JobAuthority,
    input: z.infer<typeof jobWhatsAppRequestSchema>,
    capability: JobCapability | undefined,
    locked = false,
  ) {
    const workspace = lease.workspaceId;
    const scope = await familyScope(tx, lease);
    if (scope) requireFamilyRecord(scope, input.id, true);
    const grant = authority.messages;
    if (!grant?.templates.includes(input.template)) return 'whatsapp_template_unavailable' as const;
    if (locked) await lockWorkspaceTemplates(tx, workspace);
    const [template] = await workspaceTemplates(tx, workspace, [input.template]);
    if (!template) return 'whatsapp_template_unavailable' as const;
    const summary = renderWhatsAppTemplate(template.content, input.variables);
    if (!summary) return 'whatsapp_invalid_variables' as const;
    const { catalog } = this.agents.options;
    const [line] = await availableWhatsAppLines(tx, workspace, catalog, grant.numberId);
    if (!line) return 'whatsapp_line_unavailable' as const;
    const schema = await getSchema(tx, workspace);
    const object = schema.objectsByName.get(input.object);
    if (
      object?.state.class !== 'entity' ||
      !authority.records.some(
        (entry) => entry.operation === 'records.get' && entry.objectTypeId === object.id,
      )
    )
      throw forbidden('the plan may not read the record it messages');
    const record = await findLiveRecord(tx, workspace, schema, input.id).catch((error: unknown) => {
      if (error instanceof AppError && error.status === 404) return null;
      throw error;
    });
    if (!record || record.object_type_id !== object.id) return 'whatsapp_no_number' as const;
    if (scope) requireFamilyRecord(scope, record.id, true);
    const stop = capability && (await capabilityRefusal(tx, schema, capability, record));
    if (stop) return stop;
    const numbers = await callableNumbers(tx, workspace, schema, line.definition, record.id);
    const [to] = numbers;
    if (numbers.length > 1) return 'whatsapp_number_ambiguous' as const;
    if (!to) return 'whatsapp_no_number' as const;
    if (locked) {
      await lockPhoneBudget(tx);
      // Number reassignment and the operator's WhatsApp switch share this lock.
      const [active] = await whatsappLines(tx, workspace, {
        numberId: grant.numberId,
        lockAgent: true,
      });
      if (!active || active.version !== line.version || active.number !== line.number)
        return 'whatsapp_line_unavailable' as const;
    }
    const event = definitionObject(schema, line.definition.event);
    if (!event?.isEvent || event.state.status !== 'active')
      return 'whatsapp_line_unavailable' as const;
    return {
      envelope: {
        numberId: line.numberId,
        from: line.number,
        to,
        sid: template.sid,
        templateName: template.content.name,
        recordId: record.id,
      },
      template,
      summary,
      eventType: event.id,
    };
  }

  async dispatch(lease: JobLease, actionId: string) {
    const initial = await inWorkspace(this.sql, lease.workspaceId, (tx) =>
      readAction(tx, lease.workspaceId, lease.jobId, actionId),
    );
    if (initial.status !== 'pending' || initial.dispatch_state !== 'reserved') return;
    const envelope = envelopeSchema.parse(initial.resolved_input);
    const input = jobWhatsAppRequestSchema.parse((initial.request as { input: unknown }).input);
    const approval = await this.provider.lookup(envelope.sid).catch(() => null);
    const prepared = await inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      await lockJobAdmission(tx, lease);
      // Record mutations and deletes take this lock before touching their jobs.
      const { capability } = actionOperation(initial);
      const held = [envelope.recordId, ...(capability?.booking ? [capability.booking] : [])];
      await tx`select id from records where workspace_id=${lease.workspaceId}
        and id=any(${held}::uuid[]) order by id for share`;
      const { authority } = await admitJob(tx, lease, actionOperation(initial));
      const action = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
      if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return;
      const refuse = async (reason: SendRefusal) => {
        await refuseReservedSend(tx, action, reason);
        return undefined;
      };
      const stop = await ruleRefusal(tx, lease, action, this.rules, { checkGap: false });
      if (stop) return refuse(stop);
      if (!approval) return refuse('whatsapp_template_unavailable');
      const [job] = await tx<{ focus_record_id: string | null }[]>`select focus_record_id
        from jobs where id=${lease.jobId}`;
      const current = await this.resolve(tx, lease, authority, input, capability, true);
      if (typeof current === 'string') return refuse(current);
      if (requestHash(approval) !== requestHash(current.template.content))
        return refuse('whatsapp_template_unavailable');
      if (!sameEnvelope(envelope, current.envelope)) return refuse('whatsapp_recipient_changed');
      const submitted = await submitJobAction(tx, lease, actionId);
      if (!submitted.dispatchGranted || !submitted.dispatch_nonce) return;
      const snapshot = {
        ...envelope,
        templateName: current.template.content.name,
        eventType: current.eventType,
        focus: job?.focus_record_id ?? null,
        summary: `The business sent a WhatsApp message.\n${current.summary}`,
      };
      await tx`update job_actions set resolved_input=${tx.json(jsonValue(snapshot))} where id=${actionId}`;
      return {
        nonce: submitted.dispatch_nonce,
        author: await jobAuthor(tx, lease),
        text: current.summary,
        buttons: current.template.content.buttons.map((button) => button.text),
      };
    });
    if (!prepared) return;
    const url = new URL(whatsappStatusPath, this.publicOrigin);
    url.search = new URLSearchParams({
      workspace: lease.workspaceId,
      action: actionId,
      nonce: prepared.nonce,
    }).toString();
    let accepted: Awaited<ReturnType<WhatsAppProvider['send']>>;
    try {
      const { author, text, buttons } = prepared;
      const { from, to, sid } = envelope;
      accepted = await sendWithCopy(
        this.sql,
        {
          workspace: lease.workspaceId,
          from,
          to,
          key: `job:${actionId}`,
          author,
          kind: 'template',
          text,
          buttons,
        },
        () =>
          this.provider.send({
            from,
            to,
            sid,
            variables: input.variables,
            statusCallback: url.href,
          }),
      );
    } catch (error) {
      const outcome =
        error instanceof CustomerSendRefused
          ? {
              status: 'failed' as const,
              errorCode: error.code ? `twilio_${error.code}` : 'whatsapp_refused',
            }
          : { status: 'unknown' as const, errorCode: 'dispatch_unconfirmed' };
      await inWorkspace(this.sql, lease.workspaceId, (tx) =>
        resolveJobAction(tx, lease.workspaceId, actionId, prepared.nonce, outcome),
      );
      return;
    }
    await this.receive({
      workspace: lease.workspaceId,
      actionId,
      nonce: prepared.nonce,
      messageSid: accepted.messageSid,
      from: envelope.from,
      to: envelope.to,
      status: twilioDelivery(accepted.status) ?? 'accepted',
      ...(accepted.errorCode ? { errorCode: String(accepted.errorCode) } : {}),
    });
  }

  async receive(receipt: Receipt) {
    const { workspace, actionId, nonce, messageSid, status } = receipt;
    const needsEvent = await inWorkspace(this.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      await lockJobConfiguration(tx, workspace);
      const [ref] = await tx<{ job_id: string; plan_id: string }[]>`select j.id as job_id, j.plan_id
        from job_actions a join jobs j on j.workspace_id=a.workspace_id and j.id=a.job_id
        where a.workspace_id=${workspace} and a.id=${actionId} and a.kind='whatsapp' and a.dispatch_nonce=${nonce}`;
      if (!ref) return false;
      await lockPlanRouting(tx, workspace, ref.plan_id);
      if (!(await lockJob(tx, workspace, ref.job_id))) return false;
      const action = await readAction(tx, workspace, ref.job_id, actionId, true);
      if (
        action.status === 'failed' ||
        (action.provider_message_id && action.provider_message_id !== messageSid)
      )
        return false;
      const stored = snapshotSchema.parse(action.resolved_input);
      if (stored.from !== receipt.from || stored.to !== receipt.to) return false;
      const prior = resultSchema.safeParse(action.result).data;
      const current = prior?.status;
      const eventId = prior?.eventId ?? null;
      // Delivered and failed are terminal alternatives. Read can advance delivered.
      if (current && (current === 'failed' || deliveryRank[status] <= deliveryRank[current]))
        return !eventId;
      const reason =
        status === 'failed'
          ? receipt.errorCode
            ? `twilio_${receipt.errorCode}`
            : 'delivery_failed'
          : null;
      const result = { status, eventId, reason };
      if (action.status !== 'done') {
        await resolveJobAction(tx, workspace, actionId, nonce, {
          status: 'done',
          result,
          providerMessageId: messageSid,
        });
      } else {
        await tx`update job_actions set result=${tx.json(result)} where id=${actionId}`;
      }
      if (reason)
        await routeJobDelivery(tx, workspace, {
          planId: ref.plan_id,
          sourceKind: 'whatsapp_failure',
          sourceScope: 'twilio',
          sourceId: actionId,
          kind: 'whatsapp_failure',
          payload: { actionId, reason },
          jobIds: [ref.job_id],
        });
      return !eventId;
    });
    if (needsEvent) await this.logEvent(workspace, actionId);
  }

  private async logEvent(workspace: string, actionId: string) {
    // Acceptance is already committed. A schema or event error leaves it intact.
    await inWorkspace(this.sql, workspace, async (tx) => {
      await lockSchemaShared(tx, workspace);
      await lockJobConfiguration(tx, workspace);
      const [action] = await tx<
        JobAction[]
      >`select * from job_actions where workspace_id=${workspace}
        and id=${actionId} and status='done' for update`;
      if (!action?.dispatch_at) return;
      const result = resultSchema.parse(action.result);
      if (result.eventId) return;
      const { eventType, focus, summary, recordId, to } = snapshotSchema.parse(
        action.resolved_input,
      );
      const actor = { type: 'agent', id: action.job_id, name: 'Job' } as const;
      const eventId = await logWhatsAppEvent(tx, workspace, actor, {
        id: action.id,
        eventType,
        focus,
        summary,
        recordId,
        to,
        at: action.dispatch_at,
      });
      if (eventId)
        await tx`update job_actions set result=${tx.json({ ...result, eventId })} where id=${actionId}`;
    }).catch(() => log.warn(`Could not log WhatsApp action ${actionId} on the timeline`));
  }
}
