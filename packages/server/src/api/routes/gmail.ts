import {
  GmailProviderError,
  gmailFailure,
  gmailRegistrationId,
  readResponse,
} from '@retainer/extension/gmail-provider';
import { type GmailComposeResult, isoDateTimeSchema } from '@retainer/shared';
import type { Hono } from 'hono';
import { z } from 'zod';
import { jobRules } from '../../agents/rules.js';
import { requireScope } from '../../auth/middleware.js';
import type { Caller } from '../../caller.js';
import type { Sql } from '../../db/client.js';
import type { Tx } from '../../db/tx.js';
import { inWorkspace, lockSchemaShared } from '../../db/tx.js';
import { AppError, forbidden } from '../../errors.js';
import { admitRun } from '../../extension-runtime/admission.js';
import type { StoredBindingPlan } from '../../extension-runtime/bindings.js';
import {
  deleteGmailConnection,
  gmailConnectionId,
  gmailUserId,
  proxyGmail,
} from '../../extension-runtime/composio-gmail.js';
import type { ExtensionCatalog } from '../../extensions/catalog.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import {
  claimJobThread,
  isRuleRefusal,
  resolveJobAction,
  submitJobAction,
} from '../../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../../job-runtime/authority.js';
import { findJobThreadOwner } from '../../job-runtime/delivery.js';
import { jobGmailEnvelope } from '../../jobs/gmail-actions.js';
import { withRead, withWrite } from '../../records/service.js';
import { getSchema } from '../../schema/compiled.js';
import {
  appendGmailMessage,
  gmailAddressesSchema,
  gmailConversationSchema,
  gmailMessageSchema,
  matchGmailPeople,
  providerId,
} from '../../sources/gmail.js';
import {
  buildGmailMessage,
  type GmailCompose,
  gmailComposeSchema,
  gmailLink,
  gmailReplyTarget,
  replySubject,
  resolveGmailRecipients,
} from '../../sources/gmail-compose.js';

type Outbox = {
  connection_id: string;
  action: GmailCompose['action'];
  state: 'drafted' | 'sending' | 'sent';
  draft_id: string;
  provider_message_id: string;
  provider_thread_id: string;
};
const gmailDraft = z.object({
  id: providerId,
  message: z.object({ id: providerId, threadId: providerId }),
});
const gmailSent = z.object({ id: providerId, threadId: providerId });
const gmailHeaders = z.object({
  payload: z.object({
    headers: z.array(z.object({ name: z.string(), value: z.string().max(8000) })).default([]),
  }),
});

function composioKey() {
  const apiKey = process.env.COMPOSIO_API_KEY;
  if (!apiKey) throw new AppError(503, 'gmail_unavailable', 'Composio Gmail is not configured');
  return apiKey;
}

async function gmailRun(
  tx: Tx,
  catalog: ExtensionCatalog,
  caller: Caller,
  installationId: string,
  purpose: 'ingest' | 'scan' | 'profile' | 'release' | 'compose' = 'ingest',
) {
  const run = caller.run;
  if (run?.installationId !== installationId || !run.connectionId)
    throw forbidden('a live Gmail mailbox run is required');
  const [installation] = await tx<
    { connection_settings: Record<string, unknown>; bindings: StoredBindingPlan | null }[]
  >`
    select c.settings as connection_settings, i.bindings
    from extension_installations i join extension_connections c on c.installation_id=i.id
    where i.id=${installationId} and c.id=${run.connectionId}`;
  if (!installation) throw forbidden('a live Gmail mailbox run is required');
  const release = catalog.forRun(run);
  const policy = release.manifest.source;
  const permissions = {
    ingest: policy?.syncFunctionIds ?? [],
    scan: policy?.scanFunctionIds ?? [],
    profile: [policy?.verifyFunctionId, ...(policy?.scanFunctionIds ?? [])],
    release: release.manifest.functions
      .filter((fn) => fn.trigger.kind === 'disconnect')
      .map((fn) => fn.universalId),
    compose: release.manifest.functions
      .filter((fn) => fn.trigger.kind === 'tool' && fn.trigger.effect === 'send')
      .map((fn) => fn.universalId),
  };
  if (
    run.registrationId !== gmailRegistrationId ||
    policy?.provider !== 'gmail' ||
    !permissions[purpose].includes(run.functionId) ||
    release.manifest.createPeople !== 'never'
  )
    throw forbidden('this function has no Gmail ingestion grant');
  const mailbox = z
    .object({
      gmailConnectionId,
      gmailComposioUserId: gmailUserId,
    })
    .safeParse(installation.connection_settings).data;
  if (!mailbox) throw new AppError(409, 'provider_unauthorized', 'Reconnect Gmail');
  return {
    installationId,
    plan: installation.bindings,
    connectionId: run.connectionId,
    isSetup: run.functionId === policy.verifyFunctionId,
    mailbox: { connectionId: mailbox.gmailConnectionId, userId: mailbox.gmailComposioUserId },
    /** The member allowed drafting and sending when they connected. */
    compose: installation.connection_settings.gmailCompose === true,
    account:
      typeof installation.connection_settings.gmailAddress === 'string'
        ? installation.connection_settings.gmailAddress
        : undefined,
  };
}

const pageToken = z.string().min(1).max(8000);
const proxyInput = z.strictObject({
  path: z.string().regex(/^(profile|history|messages(?:\/[a-zA-Z0-9_-]{1,200})?)$/),
  query: z.array(z.tuple([z.string().max(32), z.string().max(8000)])).max(8),
});
const metadataHeaders = ['From', 'To', 'Subject', 'Date', 'Message-ID'];

function proxyQuery(path: string, params: URLSearchParams) {
  if (path === 'profile') return new URLSearchParams({ fields: 'emailAddress,historyId' });
  const query = new URLSearchParams();
  if (path.startsWith('messages/')) {
    const format = z.enum(['METADATA', 'FULL']).parse(params.get('format'));
    query.set('format', format);
    query.set(
      'fields',
      format === 'FULL'
        ? 'id,threadId,labelIds,internalDate,payload'
        : 'id,threadId,labelIds,internalDate,payload/headers(name,value)',
    );
    if (format === 'METADATA')
      for (const header of metadataHeaders) query.append('metadataHeaders', header);
    return query;
  }
  if (path === 'history') {
    query.set(
      'startHistoryId',
      z
        .string()
        .regex(/^\d{1,30}$/)
        .parse(params.get('startHistoryId')),
    );
    query.set(
      'fields',
      'historyId,nextPageToken,history(messagesAdded/message/id,labelsAdded/message/id,labelsRemoved/message/id)',
    );
  } else {
    query.set(
      'q',
      z
        .string()
        .regex(/^(after:\d+ )?before:\d+( \{from:[^\s{}"]+ to:[^\s{}"]+\})?$/)
        .max(800)
        .parse(params.get('q')),
    );
    query.set('includeSpamTrash', 'false');
    query.set('fields', 'messages(id,threadId),nextPageToken');
  }
  query.set('maxResults', '30');
  const token = params.get('pageToken');
  if (token !== null) query.set('pageToken', pageToken.parse(token));
  return query;
}

async function messageReservation(
  tx: Tx,
  caller: Caller,
  binding: { connectionId: string; installationId: string },
  messageId: string,
  sourceItemId?: string,
) {
  const [reservation] = await tx<{ id: string; prepared: boolean | null }[]>`
    select s.id,s.prepared_job_id=j.id and s.prepared_fence=j.fence as prepared from extension_jobs j
    join source_items s on s.id=j.source_item_id and s.workspace_id=j.workspace_id
    join source_bindings b on b.account_id=s.account_id and b.workspace_id=s.workspace_id
    where j.id=${caller.run?.jobId ?? null} and s.external_id=${messageId}
      and (${sourceItemId ?? null}::uuid is null or s.id=${sourceItemId ?? null}::uuid)
      and s.state in ('reserved','live')
      and b.connection_id=${binding.connectionId} and b.installation_id=${binding.installationId}
      and b.generation=j.generation`;
  if (!reservation) throw forbidden('this run cannot access this Gmail message');
  return reservation;
}

async function importWindow(tx: Tx, caller: Caller) {
  const [job] = await tx<{ dedupe_key: string }[]>`
    select dedupe_key from extension_jobs where id=${caller.run?.jobId ?? null}`;
  const parts = /^gmail:(\d+):(\d*):([a-f0-9-]*):[a-f0-9]{64}$/.exec(job?.dedupe_key ?? '');
  if (!parts) throw forbidden('this Gmail message has no admitted import window');
  return {
    from: Number(parts[1]),
    ...(parts[2] ? { through: Number(parts[2]) } : {}),
    targetId: parts[3] ? z.uuid().parse(parts[3]) : null,
  };
}

async function targetForRun(tx: Tx, caller: Caller, targetId: string | null) {
  if (!targetId) return { kind: 'ordinary' as const };
  const [target] = await tx<{ email: string; record_id: string }[]>`
    select a.email,a.record_id from gmail_contact_additions a
    join extension_connections c on c.id=${caller.run?.connectionId ?? null}
    where a.id=${targetId} and a.workspace_id=${caller.workspaceId} and a.created_at>=c.created_at`;
  return target ? { kind: 'targeted' as const, ...target } : { kind: 'missing' as const };
}

export function gmailRuntimeRoutes(app: Hono<AppEnv>, sql: Sql, catalog: ExtensionCatalog) {
  app.post('/extensions/:id/runtime/gmail/proxy', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    const run = caller.run;
    if (!run) throw forbidden('a live Gmail mailbox run is required');
    const id = idParam(c);
    const { path, query: params } = await readBody(c, proxyInput);
    const query = proxyQuery(path, new URLSearchParams(params));
    const messageId = path.startsWith('messages/') ? path.slice('messages/'.length) : null;
    const binding = await inWorkspace(sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitRun(tx, caller.workspaceId, run, false, 'runtime');
      const binding = await gmailRun(
        tx,
        catalog,
        caller,
        id,
        messageId ? 'ingest' : path === 'profile' ? 'profile' : 'scan',
      );
      if (binding.isSetup && binding.plan?.destinations.email?.fields.medium)
        gmailConversationSchema(await getSchema(tx, caller.workspaceId), binding.plan);
      if (messageId) {
        const full = query.get('format') === 'FULL';
        const reservation = await messageReservation(tx, caller, binding, messageId);
        if (full && !reservation.prepared)
          throw new AppError(
            409,
            'source_revision_conflict',
            'the message preparation was replaced',
          );
      }
      return binding;
    });
    try {
      const upstream = await proxyGmail(
        composioKey(),
        binding.mailbox,
        path,
        query,
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20000)]),
      );
      if (path === 'profile' && binding.isSetup && upstream.ok) {
        const profile = await readResponse(
          upstream,
          z.object({
            emailAddress: z.email(),
            historyId: z.string().regex(/^\d{1,30}$/),
          }),
          c.req.raw.signal,
          16 * 1024,
        );
        await inWorkspace(sql, caller.workspaceId, async (tx) => {
          await lockSchemaShared(tx, caller.workspaceId);
          await admitRun(tx, caller.workspaceId, run, false, 'runtime');
          await tx`update extension_connections set settings=settings||${tx.json({ gmailAddress: profile.emailAddress })}::jsonb
            where id=${binding.connectionId} and installation_id=${id}`;
        });
        return c.json(profile, 200, { 'cache-control': 'no-store' });
      }
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          'cache-control': 'no-store',
        },
      });
    } catch (error) {
      if (!(error instanceof GmailProviderError)) throw error;
      if (error.code === 'provider_connection_unavailable')
        return Response.json({ error: {} }, { status: 424 });
      if (error.code === 'provider_rate_limited')
        return Response.json({ error: {} }, { status: 429 });
      throw new AppError(503, 'gmail_unavailable', 'Composio Gmail is temporarily unavailable');
    }
  });
  app.post('/extensions/:id/runtime/gmail/release', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    const run = caller.run;
    if (!run) throw forbidden('a live Gmail mailbox run is required');
    const binding = await inWorkspace(sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitRun(tx, caller.workspaceId, run, false, 'runtime');
      return gmailRun(tx, catalog, caller, idParam(c), 'release');
    });
    const apiKey = composioKey();
    try {
      await deleteGmailConnection(
        apiKey,
        binding.mailbox.connectionId,
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20_000)]),
      );
    } catch (error) {
      if (!(error instanceof GmailProviderError)) throw error;
      throw new AppError(
        503,
        'gmail_unavailable',
        'Composio could not release the Gmail connection',
      );
    }
    return c.json({ released: true });
  });
  app.post('/extensions/:id/runtime/gmail/target', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    const id = idParam(c);
    const input = await readBody(
      c,
      z.strictObject({
        additionId: z.uuid().nullable(),
        complete: z.boolean().default(false),
      }),
    );
    return c.json(
      await withRead(sql, caller, async (tx, schema) => {
        const binding = await gmailRun(tx, catalog, caller, id, 'scan');
        if (binding.plan?.destinations.email?.fields.medium)
          gmailConversationSchema(schema, binding.plan);
        if (input.complete && input.additionId) {
          await tx`insert into gmail_contact_scans(workspace_id,installation_id,connection_id,addition_id)
          select a.workspace_id,${id},${binding.connectionId},a.id
          from gmail_contact_additions a join extension_connections c on c.id=${binding.connectionId}
          where a.workspace_id=${caller.workspaceId} and a.id=${input.additionId} and a.created_at>=c.created_at
          on conflict do nothing`;
          return { target: null };
        }
        const [target] = await tx<
          { id: string; email: string; created_at: Date; history_days: number }[]
        >`
        select a.id,a.email,a.created_at,a.history_days
        from gmail_contact_additions a join extension_connections c on c.id=${binding.connectionId}
        where a.workspace_id=${caller.workspaceId} and a.created_at>=c.created_at and a.history_days>0
          and (${input.additionId}::uuid is null or a.id=${input.additionId}::uuid)
          and not exists(select 1 from gmail_contact_scans s
            where s.workspace_id=a.workspace_id and s.connection_id=c.id and s.addition_id=a.id)
        order by a.created_at,a.id limit 1`;
        return {
          target: target
            ? {
                id: target.id,
                email: target.email,
                through: target.created_at.getTime(),
                from: Math.max(0, target.created_at.getTime() - target.history_days * 86_400_000),
              }
            : null,
        };
      }),
    );
  });
  app.get('/extensions/:id/runtime/gmail/window', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    return c.json(
      await withRead(sql, caller, async (tx) => {
        await gmailRun(tx, catalog, caller, idParam(c));
        const { from, through } = await importWindow(tx, caller);
        return { from, through };
      }),
    );
  });
  app.post('/extensions/:id/runtime/gmail/prepare', requireScope('write'), async (c) => {
    const caller = c.get('caller');
    const id = idParam(c);
    const input = await readBody(
      c,
      gmailAddressesSchema.extend({
        occurredAt: isoDateTimeSchema,
        messageId: providerId,
        threadId: providerId.optional(),
        sourceItemId: z.uuid(),
      }),
    );
    return c.json(
      await withWrite(
        sql,
        caller,
        async (tx, context) => {
          const binding = await gmailRun(tx, catalog, caller, id);
          if (binding.plan?.destinations.email?.fields.medium)
            gmailConversationSchema(context.schema, binding.plan);
          const item = await messageReservation(
            tx,
            caller,
            binding,
            input.messageId,
            input.sourceItemId,
          );
          const { from, through, targetId } = await importWindow(tx, caller);
          const occurredAt = Date.parse(input.occurredAt);
          if (occurredAt < from || (through !== undefined && occurredAt >= through))
            return { prepared: false };
          const target = await targetForRun(tx, caller, targetId);
          if (target.kind === 'missing') return { prepared: false };
          const people = await matchGmailPeople(tx, context, input, binding.plan, {
            connectionId: binding.connectionId,
            occurredAt: input.occurredAt,
          });
          const owner = input.threadId
            ? await findJobThreadOwner(tx, caller.workspaceId, {
                provider: 'gmail',
                accountId: binding.connectionId,
                providerThreadId: input.threadId,
              })
            : undefined;
          if (
            (!people.length && !owner) ||
            (target.kind === 'targeted' &&
              owner?.focusRecordId !== target.record_id &&
              !people.some((p) => p.handle === target.email && p.recordId === target.record_id))
          )
            return { prepared: false };
          await tx`update source_items set prepared_job_id=${caller.run?.jobId ?? null},
        prepared_fence=${caller.run?.fence ?? null}::bigint where id=${item.id}`;
          return { prepared: true };
        },
        { asPerson: false },
      ),
    );
  });
  app.post('/extensions/:id/runtime/gmail/messages', requireScope('write'), async (c) => {
    const caller = c.get('caller');
    const id = idParam(c);
    const { sourceItemId, ...input } = await readBody(
      c,
      gmailMessageSchema.safeExtend({ sourceItemId: z.uuid() }),
    );
    return c.json(
      await withWrite(
        sql,
        caller,
        async (tx, context) => {
          const binding = await gmailRun(tx, catalog, caller, id);
          const reservation = await messageReservation(
            tx,
            caller,
            binding,
            input.messageId,
            sourceItemId,
          );
          if (!reservation.prepared)
            throw new AppError(
              409,
              'source_revision_conflict',
              'the message preparation was replaced',
            );
          const { from, through, targetId } = await importWindow(tx, caller);
          const occurredAt = Date.parse(input.occurredAt);
          if (occurredAt < from || (through !== undefined && occurredAt >= through))
            return { kind: 'no_match' as const };
          const target = await targetForRun(tx, caller, targetId);
          if (target.kind === 'missing') return { kind: 'no_match' as const };
          const result = await appendGmailMessage(tx, context, binding, {
            ...input,
            targetEmail: target.kind === 'targeted' ? target.email : undefined,
            targetPersonId: target.kind === 'targeted' ? target.record_id : undefined,
          });
          if (result.kind === 'imported')
            await tx`update source_items set state='live',updated_at=clock_timestamp() where id=${sourceItemId}`;
          return result;
        },
        { schema: 'exclusive', asPerson: false },
      ),
    );
  });
  app.post('/extensions/:id/runtime/gmail/compose', requireScope('write'), async (c) => {
    const caller = c.get('caller');
    const run = caller.run;
    if (!run) throw forbidden('a live Gmail mailbox run is required');
    const id = idParam(c);
    const input = await readBody(c, gmailComposeSchema);
    const prepared = await inWorkspace(sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const job = await jobGmailEnvelope(tx, caller.workspaceId, run.jobId);
      if (job) await lockJobAdmission(tx, job.lease);
      await admitRun(tx, caller.workspaceId, run, true, 'runtime');
      const binding = await gmailRun(tx, catalog, caller, id, 'compose');
      if (!binding.compose)
        throw new AppError(
          409,
          'gmail_send_not_allowed',
          'Drafting and sending is off for this Gmail. Disconnect it and connect again, allowing drafting and sending.',
        );
      const [done] = await tx<Outbox[]>`
        select * from gmail_outbox where workspace_id=${caller.workspaceId} and job_id=${run.jobId}`;
      if (done && (done.connection_id !== binding.connectionId || done.action !== input.action))
        throw forbidden('this tool call already made a different message');
      if (job) {
        if (
          input.action !== 'send' ||
          job.action.account_binding?.connectionId !== binding.connectionId
        )
          throw forbidden('this job action is bound to a different mailbox or operation');
        if (job.action.status !== 'pending' && job.action.status !== 'done')
          throw new AppError(
            409,
            'gmail_send_unconfirmed',
            'inspect the job action before trying another send',
          );
        if (done) return { binding, done, job };
        return { binding, message: job.envelope, job };
      }
      if (done) return { binding, done, job };
      const schema = await getSchema(tx, caller.workspaceId);
      const [to, cc] = await Promise.all([
        resolveGmailRecipients(tx, caller.workspaceId, schema, binding.plan, input.to),
        resolveGmailRecipients(tx, caller.workspaceId, schema, binding.plan, input.cc ?? []),
      ]);
      const reply = input.replyTo
        ? await gmailReplyTarget(
            tx,
            caller.workspaceId,
            schema,
            binding.plan,
            binding.connectionId,
            input.replyTo,
          )
        : null;
      return { binding, message: { to, cc, reply, body: input.body, subject: input.subject }, job };
    });
    const { binding } = prepared;
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20000)]);
    const gmail = async <T>(
      path: string,
      schema: z.ZodType<T>,
      body?: Record<string, unknown>,
      query = new URLSearchParams(),
    ) => {
      const response = await proxyGmail(composioKey(), binding.mailbox, path, query, signal, body);
      if (!response.ok) {
        if ((await gmailFailure(response, signal, true)) === 'gmail_not_found') return null;
        throw new GmailProviderError('provider_invalid_request');
      }
      return readResponse(response, schema, signal, 256 * 1024);
    };
    const record = (outbox: Outbox): GmailComposeResult => ({
      ...(outbox.action === 'draft' ? { draftId: outbox.draft_id } : {}),
      messageId: outbox.provider_message_id,
      threadId: outbox.provider_thread_id,
      link: gmailLink(
        binding.account,
        outbox.state === 'sent' ? 'sent' : 'draft',
        outbox.provider_message_id,
      ),
    });
    const save = (change: (tx: Tx) => Promise<Outbox[]>) =>
      inWorkspace(sql, caller.workspaceId, async (tx) => {
        if (prepared.job) await lockJobAdmission(tx, prepared.job.lease);
        await admitRun(tx, caller.workspaceId, run, true, 'runtime');
        const [row] = await change(tx);
        return row;
      });
    const job = prepared.job;
    const threadIdentity = (providerThreadId: string) => ({
      provider: 'gmail',
      accountId: binding.connectionId,
      providerThreadId,
    });
    let dispatchNonce: string | null = null;
    try {
      let outbox: Outbox | undefined;
      if ('done' in prepared) outbox = prepared.done;
      else {
        const { message } = prepared;
        let subject = message.subject ?? '';
        let headers: { inReplyTo?: string; references?: string } = {};
        if (message.reply) {
          const original = await gmail(
            `messages/${message.reply.messageId}`,
            gmailHeaders,
            undefined,
            new URLSearchParams([
              ['format', 'METADATA'],
              ['fields', 'payload/headers(name,value)'],
              ['metadataHeaders', 'Subject'],
              ['metadataHeaders', 'Message-ID'],
              ['metadataHeaders', 'References'],
            ]),
          );
          const header = (name: string) =>
            original?.payload.headers.find((h) => h.name.toLowerCase() === name.toLowerCase())
              ?.value;
          if (!message.subject) subject = replySubject(header('Subject') ?? '');
          headers = { inReplyTo: header('Message-ID'), references: header('References') };
        }
        if (job) {
          await inWorkspace(sql, caller.workspaceId, async (tx) => {
            await lockJobAdmission(tx, job.lease);
            await admitRun(tx, caller.workspaceId, run, true, 'runtime');
            if (message.reply)
              await claimJobThread(
                tx,
                job.lease,
                job.action.id,
                threadIdentity(message.reply.threadId),
              );
            else await admitJob(tx, job.lease, { kind: 'tool', operation: 'gmail_send_email' });
          });
        }
        const draft = await gmail('drafts', gmailDraft, {
          message: {
            raw: buildGmailMessage({
              to: message.to,
              cc: message.cc,
              subject,
              body: message.body,
              ...headers,
            }),
            ...(message.reply ? { threadId: message.reply.threadId } : {}),
          },
        });
        if (!draft) throw new GmailProviderError('provider_invalid_response');
        // A send is recorded as sending from the start: it only ever sends this
        // draft. A racing attempt of the same call may have saved its draft
        // first; that one wins, and this attempt's draft stays behind unsent.
        outbox = await save(async (tx) => {
          if (job) {
            if (message.reply && message.reply.threadId !== draft.message.threadId)
              throw new AppError(
                409,
                'gmail_draft_thread_mismatch',
                'Gmail returned a draft in a different thread',
              );
            await claimJobThread(
              tx,
              job.lease,
              job.action.id,
              threadIdentity(draft.message.threadId),
            );
          }
          return tx<Outbox[]>`
          insert into gmail_outbox(workspace_id,job_id,installation_id,connection_id,action,state,
            draft_id,provider_message_id,provider_thread_id)
          values(${caller.workspaceId},${run.jobId},${id},${binding.connectionId},${input.action},
            ${input.action === 'send' ? 'sending' : 'drafted'},
            ${draft.id},${draft.message.id},${draft.message.threadId})
          on conflict (workspace_id,job_id) do update set updated_at=gmail_outbox.updated_at
          returning *`;
        });
      }
      if (!outbox) throw new Error('Gmail outbox row missing');
      if (outbox.action === 'draft' || outbox.state === 'sent') return c.json(record(outbox));
      if (job) {
        const { draft_id, provider_thread_id } = outbox;
        const dispatch = await inWorkspace(sql, caller.workspaceId, async (tx) => {
          await lockJobAdmission(tx, job.lease);
          await admitRun(tx, caller.workspaceId, run, true, 'runtime');
          await claimJobThread(tx, job.lease, job.action.id, threadIdentity(provider_thread_id));
          return submitJobAction(
            tx,
            job.lease,
            job.action.id,
            { providerDraftId: draft_id },
            jobRules,
          );
        });
        if (isRuleRefusal(dispatch))
          throw new AppError(
            409,
            dispatch.error_code ?? 'send_refused',
            'The automation’s stop rule or email setting prevented this send.',
          );
        if (!dispatch.dispatchGranted || !dispatch.dispatch_nonce)
          throw new AppError(
            409,
            'gmail_send_unconfirmed',
            'this job action already reached the send boundary',
          );
        dispatchNonce = dispatch.dispatch_nonce;
      }
      // A draft sends at most once: Gmail removes it as it sends, so sending
      // it again finds nothing rather than sending a second copy.
      const sent = await gmail('drafts/send', gmailSent, { id: outbox.draft_id });
      if (!sent)
        throw new AppError(
          409,
          'gmail_send_unconfirmed',
          'The draft is no longer in Gmail, so it was already sent or was deleted. Check Sent mail.',
        );
      const recordSent = (tx: Tx) => tx<Outbox[]>`
        update gmail_outbox set state='sent',provider_message_id=${sent.id},
          provider_thread_id=${sent.threadId},updated_at=clock_timestamp()
        where workspace_id=${caller.workspaceId} and job_id=${run.jobId} returning *`;
      const nonce = dispatchNonce;
      const final =
        job && nonce
          ? await inWorkspace(sql, caller.workspaceId, async (tx) => {
              // A trusted provider result can settle the ledger after either lease is fenced.
              const sentRecord = record({
                ...outbox,
                state: 'sent',
                provider_message_id: sent.id,
                provider_thread_id: sent.threadId,
              });
              await resolveJobAction(tx, caller.workspaceId, job.action.id, nonce, {
                status: 'done',
                result: sentRecord,
                providerMessageId: sent.id,
                providerThreadId: sent.threadId,
              });
              const [saved] = await recordSent(tx);
              return saved;
            })
          : await save(recordSent);
      if (!final) throw new Error('Gmail outbox row missing');
      return c.json(record(final));
    } catch (error) {
      const nonce = dispatchNonce;
      if (job && nonce) {
        const refused =
          error instanceof GmailProviderError &&
          [
            'provider_unauthorized',
            'provider_forbidden',
            'provider_connection_unavailable',
          ].includes(error.code);
        await inWorkspace(sql, caller.workspaceId, (tx) =>
          resolveJobAction(tx, caller.workspaceId, job.action.id, nonce, {
            status: refused ? 'failed' : 'unknown',
            errorCode: refused ? 'gmail_send_not_allowed' : 'gmail_send_unconfirmed',
          }),
        );
      }
      if (!(error instanceof GmailProviderError)) throw error;
      if (
        ['provider_unauthorized', 'provider_forbidden', 'provider_connection_unavailable'].includes(
          error.code,
        )
      )
        throw new AppError(
          409,
          'gmail_send_not_allowed',
          'Gmail refused to draft or send. Disconnect Gmail and connect again, allowing drafting and sending.',
        );
      if (error.retry)
        throw new AppError(503, 'gmail_unavailable', 'Gmail is temporarily unavailable');
      throw new AppError(422, 'gmail_compose_failed', 'Gmail refused to draft or send the email');
    }
  });
}
