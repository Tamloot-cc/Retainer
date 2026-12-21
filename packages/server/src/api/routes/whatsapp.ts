import { WHATSAPP } from '@retainer/extension/whatsapp-provider';
import type { Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import type { Caller } from '../../caller.js';
import { ChangeCollector } from '../../changes/collect.js';
import type { Sql } from '../../db/client.js';
import { admitStaff } from '../../db/platform-admin.js';
import {
  inWorkspace,
  inWorkspaceTransaction,
  lockExtension,
  lockMemberShared,
  lockSchemaShared,
  lockWhatsAppAuthorization,
  type Tx,
} from '../../db/tx.js';
import { AppError, forbidden, notFound } from '../../errors.js';
import type { Extensions } from '../../extensions/service.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { requestHash } from '../../idempotency.js';
import { log } from '../../log.js';
import { recheckBrowserWrite } from '../../memory/profiles.js';
import { findLiveRecord } from '../../records/read.js';
import { withRead, withWrite } from '../../records/service.js';
import { type CompiledSchema, getSchema } from '../../schema/compiled.js';
import {
  type Kapso,
  KapsoError,
  type KapsoProvider,
  providerPhone,
  replyWindow,
  textPayload,
  whatsappUnavailable as unavailable,
} from '../../sources/kapso.js';
import {
  type Connection,
  closeWindow,
  consentState,
  currentConnection,
  isCurrentAssociation,
  lockWhatsApp,
  lockWhatsAppPhone,
  recordFailure,
  recordObservation,
  type Thread,
  whatsappBindings,
  whatsappInstallation,
} from '../../sources/whatsapp.js';

const conflict = (message: string) => new AppError(409, 'whatsapp_ineligible', message);
const numberUnavailable = () => conflict('This business number is unavailable.');

function human(caller: Caller) {
  if (!caller.userId || caller.actor.type !== 'user' || caller.person?.check.kind !== 'session')
    throw forbidden('Sign in as a workspace member to use WhatsApp.');
  return { id: caller.userId, token: caller.person.check.token };
}

async function admin(tx: Tx, caller: Caller) {
  if (caller.staff) return admitStaff(tx, caller);
  const { id, token } = human(caller);
  await lockWhatsAppAuthorization(tx, caller.workspaceId, id);
  await lockMemberShared(tx, caller.workspaceId, id);
  const [current] = await tx<
    { role: string }[]
  >`select role from retainer_session_access(${token},${caller.workspaceId})`;
  if (current?.role !== 'admin') throw forbidden('Only workspace admins can manage WhatsApp.');
}

function present(connection: Connection | undefined) {
  if (!connection) return null;
  return {
    id: connection.id,
    state:
      ['setup', 'verified'].includes(connection.state) && connection.expires_at <= new Date()
        ? 'expired'
        : connection.state,
    business: connection.business,
    replies: connection.replies,
    history: connection.history ? 'unavailable' : 'new_only',
    syncIssue: connection.scan?.issue ?? null,
  };
}

async function setupRedirect(tx: Tx, caller: Caller, origin: string) {
  const [settings] = await tx<
    { slug: string }[]
  >`select slug from workspaces where id=${caller.workspaceId}`;
  if (!settings) throw unavailable();
  return new URL(
    `/app${caller.staff ? '/staff' : ''}/w/${encodeURIComponent(settings.slug)}/extensions?whatsapp=refresh`,
    origin,
  ).href;
}

function kapsoSignupUrl(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.hostname !== 'kapso.ai' && !url.hostname.endsWith('.kapso.ai'))
  )
    throw unavailable();
  return url.href;
}

async function signupPhones(provider: Kapso, customer: string) {
  try {
    return await provider.phones(customer);
  } catch (error) {
    if (!(error instanceof KapsoError) || error.status !== 404) throw error;
    return [];
  }
}

async function abandonSignup(tx: Tx, row: Connection, provider: Kapso | undefined) {
  const blocksOnboarding = row.state !== 'retired';
  const cleanupState = blocksOnboarding ? 'cleanup' : 'retired';
  const disconnect = async () => {
    await tx`delete from whatsapp_number_claims where connection_id=${row.id}`;
    await tx`update whatsapp_connections set state='disconnected',business=null where id=${row.id}`;
    return false;
  };
  if (!row.customer) return disconnect();
  if (!provider) throw unavailable();
  const customer = row.customer;
  let phones = await signupPhones(provider, customer);
  if (!phones.length && !row.phone_id) {
    const setupLink = row.setup_link;
    if (!setupLink) return disconnect();
    const readLink = async () =>
      (await provider.setupLinks(customer)).data.find((item) => item.id === setupLink);
    let link = await readLink();
    if (link?.status === 'active' && link.whatsapp_setup_status === 'failed') {
      try {
        await provider.revokeSetupLink(customer, setupLink);
      } catch (error) {
        // The request may have succeeded even when its response was lost.
        if (!(error instanceof KapsoError)) throw error;
        if (error.status >= 400 && error.status < 500)
          log.warn('Kapso rejected WhatsApp signup link revocation.', {
            status: error.status,
            code: error.providerCode,
          });
      }
      link = await readLink();
    }
    const settled =
      link?.status === 'expired' ||
      link?.status === 'revoked' ||
      (link?.status === 'used' && link.whatsapp_setup_status === 'failed');
    if (!settled) {
      // A link or onboarding that can still complete may attach a number later.
      await tx`update whatsapp_connections set state=${cleanupState} where id=${row.id}`;
      return blocksOnboarding;
    }
    phones = await signupPhones(provider, customer);
    if (!phones.length) return disconnect();
  }
  if (phones.length > 1) throw numberUnavailable();
  const phone = phones[0];
  const phoneId = row.phone_id ?? phone?.phone_number_id;
  const business = row.business ?? providerPhone(phone?.display_phone_number_normalized);
  if (!phoneId || !business) throw numberUnavailable();
  if (
    phone &&
    (phone.phone_number_id !== phoneId ||
      providerPhone(phone.display_phone_number_normalized) !== business)
  )
    throw numberUnavailable();
  const hash = requestHash(business);
  await tx`insert into whatsapp_number_claims(number_hash,workspace_id,connection_id)
    values(${hash},${row.workspace_id},${row.id}) on conflict do nothing`;
  const [claim] = await tx`select 1 from whatsapp_number_claims
    where number_hash=${hash} and workspace_id=${row.workspace_id} and connection_id=${row.id}`;
  if (!claim) {
    // This signup cannot release the other workspace's canonical number.
    // Keep its dedicated provider references without blocking new onboarding.
    await tx`update whatsapp_connections set state='retired',business=${business},phone_id=${phoneId}
      where id=${row.id}`;
    return false;
  }
  await tx`update whatsapp_connections set state=${cleanupState},business=${business},phone_id=${phoneId} where id=${row.id}`;
  try {
    const { data } = await provider.phone(phoneId);
    if (
      data.customer_id !== row.customer ||
      data.phone_number_id !== phoneId ||
      providerPhone(data.display_phone_number_normalized) !== business
    )
      return blocksOnboarding;
  } catch (error) {
    if (!(error instanceof KapsoError)) throw error;
    if (error.status === 404) return disconnect();
    return blocksOnboarding;
  }
  if (row.cleanup_requested && Date.now() - row.cleanup_requested.getTime() < 60_000)
    return blocksOnboarding;
  await tx`update whatsapp_connections set cleanup_requested=clock_timestamp() where id=${row.id}`;
  try {
    await provider.release(phoneId);
  } catch (error) {
    if (!(error instanceof KapsoError)) throw error;
    // Confirm absence on the next attempt, even after an ambiguous response.
  }
  return blocksOnboarding;
}

async function setupConnection(sql: Sql, caller: Caller, provider: Kapso, origin: string) {
  const workspace = caller.workspaceId;
  const id = await inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    await admin(tx, caller);
    await lockWhatsApp(tx, workspace);
    const current = await currentConnection(tx, workspace);
    if (current?.state === 'cleanup') {
      if (current.installation_id || (await abandonSignup(tx, current, provider))) return null;
    }
    if (
      current?.state === 'active' ||
      current?.state === 'attention' ||
      current?.state === 'binding' ||
      (current?.state === 'verified' && current.expires_at > new Date())
    )
      throw conflict(
        'Finish or disconnect the current WhatsApp connection before starting another.',
      );
    if (current?.state === 'setup' || current?.state === 'verified') {
      if (
        current.state === 'setup' &&
        current.expires_at > new Date() &&
        !current.history &&
        current.created_by.id === caller.actor.id
      )
        return current.id;
      if (await abandonSignup(tx, current, provider)) return null;
    }
    const [next] = await tx<{ id: string }[]>`
      insert into whatsapp_connections(workspace_id,created_by,state,history,expires_at)
      values(${workspace},${tx.json(caller.actor)},'setup',false,now()+interval '24 hours')
      returning id`;
    if (!next) throw unavailable();
    return next.id;
  });
  if (!id) throw conflict('Provider cleanup is still pending.');
  return inWorkspace(sql, workspace, async (tx) => {
    await admin(tx, caller);
    await lockWhatsApp(tx, workspace);
    const current = await currentConnection(tx, workspace);
    if (current?.id !== id || current.state !== 'setup')
      throw conflict('This signup was replaced.');
    const customer = current.customer ?? (await provider.customer(id));
    const existing = (await provider.setupLinks(customer)).data;
    if (existing.length > 1)
      throw conflict('This signup cannot be verified. Start a fresh signup.');
    const redirect = await setupRedirect(tx, caller, origin);
    const link = existing[0] ?? (await provider.createLink(customer, redirect));
    const url = kapsoSignupUrl(link.url);
    await tx`update whatsapp_connections set customer=${customer},setup_link=${link.id},
      expires_at=least(expires_at,${link.expires_at ? new Date(link.expires_at) : current.expires_at}) where id=${id}`;
    return { url };
  });
}

async function recoverSetup(sql: Sql, caller: Caller, provider: Kapso, origin: string) {
  const workspace = caller.workspaceId;
  return inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    await admin(tx, caller);
    await lockExtension(tx, workspace, WHATSAPP.registration, true);
    await lockWhatsApp(tx, workspace);
    const row = await currentConnection(tx, workspace);
    if (row?.state !== 'attention' || !row.customer || !row.business)
      throw conflict('This number does not need reauthorization.');
    const reusable = (await provider.setupLinks(row.customer)).data.find(
      (link) =>
        link.reconnect_phone_number === row.business &&
        link.status === 'active' &&
        link.whatsapp_setup_status !== 'failed' &&
        !!link.expires_at &&
        new Date(link.expires_at) > new Date(),
    );
    const link =
      reusable ??
      (await provider.createLink(
        row.customer,
        await setupRedirect(tx, caller, origin),
        row.business,
      ));
    const url = kapsoSignupUrl(link.url);
    const expiry = Math.min(
      Date.now() + 86_400_000,
      link.expires_at ? Date.parse(link.expires_at) : Infinity,
    );
    await tx`update whatsapp_connections set setup_link=${link.id},expires_at=${new Date(expiry)} where id=${row.id}`;
    return { url };
  });
}

async function completeSetup(sql: Sql, caller: Caller, provider: Kapso) {
  const workspace = caller.workspaceId;
  return inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    await admin(tx, caller);
    await lockExtension(tx, workspace, WHATSAPP.registration, true);
    await lockWhatsApp(tx, workspace);
    const current = await currentConnection(tx, workspace);
    if (!current || !['setup', 'attention'].includes(current.state)) return present(current);
    if (!current.customer || !current.setup_link || current.expires_at <= new Date())
      return present(current);
    const links = (await provider.setupLinks(current.customer)).data;
    const link = links.find((row) => row.id === current.setup_link);
    if (
      link?.whatsapp_setup_status === 'failed' ||
      link?.status === 'expired' ||
      link?.status === 'revoked'
    ) {
      await tx`update whatsapp_connections set expires_at=now() where id=${current.id}`;
      return present({ ...current, expires_at: new Date(0) });
    }
    if (link?.whatsapp_setup_status !== 'completed' || link.status !== 'used')
      return present(current);
    const phones = await provider.phones(current.customer);
    const phone = phones.length === 1 ? phones[0] : undefined;
    const business = providerPhone(phone?.display_phone_number_normalized);
    if (
      !phone?.is_coexistence ||
      phone.status !== 'CONNECTED' ||
      !business ||
      (current.phone_id && current.phone_id !== phone.phone_number_id) ||
      (current.business && current.business !== business)
    )
      throw numberUnavailable();
    if (current.state === 'attention') {
      await tx`update whatsapp_connections set state='binding',next_scan=now() where id=${current.id}`;
      return present({ ...current, state: 'binding' });
    }
    const [verified] = await tx<Connection[]>`update whatsapp_connections set state='verified',
      business=${business},phone_id=${phone.phone_number_id} where id=${current.id}
      and expires_at>clock_timestamp() returning *`;
    return present(verified ?? current);
  });
}

async function threadOf(tx: Tx, workspace: string, schema: CompiledSchema, event: string) {
  const [thread] = await tx<Thread[]>`select t.* from whatsapp_messages m
    join whatsapp_threads t on t.id=m.thread and t.workspace_id=m.workspace_id
    where m.workspace_id=${workspace} and m.event_id=${event}`;
  if (!thread) throw notFound('WhatsApp conversation');
  await findLiveRecord(tx, workspace, schema, event);
  return thread;
}

async function eligibility(tx: Tx, workspace: string, thread: Thread, extensions: Extensions) {
  const connection = await currentConnection(tx, workspace);
  const installation = await whatsappInstallation(tx, workspace);
  const installed =
    installation?.state === 'active' &&
    installation.generation === connection?.extension_generation &&
    extensions.canRunWhatsApp(installation);
  const consent = await consentState(tx, workspace, thread);
  const current = await isCurrentAssociation(tx, workspace, thread);
  const [window] = connection
    ? await tx<{ inbound: Date | null; cutoff: Date | null }[]>`
      select inbound,cutoff from whatsapp_windows where workspace_id=${workspace} and generation=${connection.id}
      and thread=${thread.id}`
    : [];
  const open = replyWindow(window?.inbound ?? null, window?.cutoff ?? null, new Date());
  const reasonCode = !current
    ? 'recipient_unlinked'
    : !installed || connection?.state !== 'active' || connection.business !== thread.business
      ? 'business_disconnected'
      : !connection.replies
        ? 'replies_disabled'
        : !open
          ? 'window_closed'
          : consent !== 'opted_in'
            ? 'consent_required'
            : null;
  const reasons = {
    recipient_unlinked: 'The recipient is no longer uniquely associated with this Person.',
    business_disconnected: 'The business number is disconnected.',
    replies_disabled: 'Workspace replies are disabled.',
    window_closed: 'The customer service window is closed.',
    consent_required: 'Current customer consent is required.',
  };
  const reason = reasonCode ? reasons[reasonCode] : null;
  return { connection, installation, consent, open, reason, reasonCode };
}

async function unresolvedSend(tx: Tx, workspace: string, thread: string) {
  const [row] = await tx<
    { request_id: string; state: 'pending' | 'unconfirmed'; owner: string }[]
  >`select request_id,state,actor->>'id' as owner from whatsapp_attempts where workspace_id=${workspace}
    and thread=${thread} and state in ('pending','unconfirmed') limit 1`;
  return row;
}

type Attempt = {
  request_id: string;
  state: string;
  actor: Caller['actor'];
  conversation: string;
  body: string;
  generation: string;
};
const outcome = (row: Attempt) => ({ id: row.request_id, state: row.state });
const sendInput = z.strictObject({ requestId: z.uuid(), text: textPayload });

async function wakeWorker(wake?: () => Promise<void>) {
  // A committed receipt or attempt is sufficient. The worker's periodic pass
  // can recover it if the hosted executor wake fails.
  await wake?.().catch(() => {});
}

export function whatsappRoutes(
  app: Hono<AppEnv>,
  sql: Sql,
  extensions: Extensions,
  origin: string | undefined,
  wake: (() => Promise<void>) | undefined,
  providerFactory: KapsoProvider,
) {
  const provider = () => {
    const client = providerFactory();
    if (!client) throw unavailable();
    return client;
  };
  const wrap = async <T>(call: () => Promise<T>) => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof KapsoError) throw unavailable();
      throw error;
    }
  };
  app.get('/whatsapp', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    if (!caller.staff) human(caller);
    const released = extensions.catalog
      .list()
      .some((entry) => entry.manifest.universalId === WHATSAPP.registration);
    return c.json(
      await withRead(sql, caller, async (tx, schema) => {
        const installation = await whatsappInstallation(tx, caller.workspaceId);
        let bindingError = false;
        try {
          if (installation?.bindings) whatsappBindings(schema, installation.bindings);
        } catch {
          bindingError = true;
        }
        const connection = await currentConnection(tx, caller.workspaceId);
        const status = present(connection);
        const paused =
          connection?.state === 'active' &&
          (installation?.state !== 'active' ||
            installation.generation !== connection.extension_generation ||
            !extensions.canRunWhatsApp(installation));
        return {
          available: !!(
            origin &&
            providerFactory() &&
            extensions.canActivate(WHATSAPP.registration)
          ),
          registrationId: released ? WHATSAPP.registration : null,
          bindingError,
          connection: paused && status ? { ...status, state: 'paused', replies: false } : status,
        };
      }),
    );
  });
  app.post('/whatsapp/setup', requireScope('admin'), async (c) => {
    // Kapso cannot tie onboarding history to a setup attempt (#279), so setup is new-only.
    await readBody(c, z.strictObject({ history: z.literal(false) }));
    if (!origin || !extensions.canActivate(WHATSAPP.registration)) throw unavailable();
    return c.json(await wrap(() => setupConnection(sql, c.get('caller'), provider(), origin)));
  });
  app.post('/whatsapp/recover', requireScope('admin'), async (c) => {
    if (!origin) throw unavailable();
    return c.json(await wrap(() => recoverSetup(sql, c.get('caller'), provider(), origin)));
  });
  app.post('/whatsapp/verify', requireScope('admin'), async (c) => {
    if (!origin) throw unavailable();
    return c.json(await wrap(() => completeSetup(sql, c.get('caller'), provider())));
  });
  app.patch('/whatsapp/replies', requireScope('admin'), async (c) => {
    const caller = c.get('caller');
    const { enabled } = await readBody(c, z.strictObject({ enabled: z.boolean() }));
    return c.json(
      await inWorkspace(sql, caller.workspaceId, async (tx) => {
        await admin(tx, caller);
        await lockWhatsApp(tx, caller.workspaceId);
        const row = await currentConnection(tx, caller.workspaceId);
        if (row?.state !== 'active') throw conflict('Verify the business number first.');
        await tx`update whatsapp_connections set replies=${enabled} where id=${row.id}`;
        return { enabled };
      }),
    );
  });
  app.delete('/whatsapp', requireScope('admin'), async (c) => {
    const caller = c.get('caller');
    const selected = await inWorkspace(sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admin(tx, caller);
      await lockExtension(tx, caller.workspaceId, WHATSAPP.registration, true);
      await lockWhatsApp(tx, caller.workspaceId);
      const row =
        (await currentConnection(tx, caller.workspaceId)) ??
        (
          await tx<Connection[]>`select * from whatsapp_connections
          where workspace_id=${caller.workspaceId} and state='retired' order by created_at limit 1`
        )[0];
      if (!row) return;
      if (row.installation_id) return { installationId: row.installation_id, connectionId: row.id };
      await wrap(() => abandonSignup(tx, row, providerFactory()));
    });
    if (selected) {
      await extensions.transition(caller, selected.installationId, 'uninstalled', {
        authorize: (tx) => admin(tx, caller),
        check: async (tx) => {
          await lockWhatsApp(tx, caller.workspaceId);
          if ((await currentConnection(tx, caller.workspaceId))?.id !== selected.connectionId)
            throw conflict('The WhatsApp connection changed. Refresh and try again.');
          await admin(tx, caller);
        },
      });
      await wakeWorker(wake);
    }
    return c.json({ disconnected: true });
  });

  app.get('/whatsapp/conversations/:id', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    human(caller);
    const id = idParam(c);
    return c.json(
      await withRead(sql, caller, async (tx, schema) => {
        const thread = await threadOf(tx, caller.workspaceId, schema, id);
        const { consent, open, reason, reasonCode } = await eligibility(
          tx,
          caller.workspaceId,
          thread,
          extensions,
        );
        const attempts = await tx<{ id: string; state: string }[]>`
        select request_id as id,state,case when state='failed' then body end as text from whatsapp_attempts where workspace_id=${caller.workspaceId}
          and thread=${thread.id} and actor->>'id'=${caller.actor.id}
        order by dispatched desc nulls first limit 25`;
        const unresolved = await unresolvedSend(tx, caller.workspaceId, thread.id);
        return {
          business: thread.business,
          recipient: thread.recipient,
          consent,
          open,
          reason,
          reasonCode,
          attempts,
          unresolved: !!unresolved,
          acknowledgeableSendId:
            unresolved?.state === 'unconfirmed' &&
            (unresolved.owner === caller.actor.id || caller.scopes.includes('admin'))
              ? unresolved.request_id
              : null,
        };
      }),
    );
  });
  app.post('/whatsapp/conversations/:id/consent', requireScope('write'), async (c) => {
    const caller = c.get('caller');
    human(caller);
    const id = idParam(c);
    const { affirmative, evidence, givenAt } = await readBody(
      c,
      z.strictObject({
        affirmative: z.boolean(),
        evidence: z.string().trim().min(1).max(2000),
        givenAt: z.iso.datetime(),
      }),
    );
    return c.json(
      await withWrite(
        sql,
        caller,
        async (tx, { schema, workspaceId }) => {
          await recheckBrowserWrite(tx, caller);
          await lockWhatsApp(tx, workspaceId);
          const thread = await threadOf(tx, workspaceId, schema, id);
          await findLiveRecord(tx, workspaceId, schema, thread.person);
          const time = new Date(givenAt);
          if (time > new Date()) throw conflict('Consent evidence cannot be dated in the future.');
          if (affirmative) {
            if (!(await isCurrentAssociation(tx, workspaceId, thread)))
              throw conflict('The recipient association has ended.');
            const [period] = await tx<
              { began: Date }[]
            >`select began from whatsapp_phone_periods where id=${thread.period}`;
            if (!period || time < period.began)
              throw conflict('Opt-in must be given during this recipient association.');
            const [withdrawal] = await tx<
              { given_at: Date }[]
            >`select max(given_at) as given_at from whatsapp_consent
          where workspace_id=${workspaceId} and business=${thread.business} and recipient=${thread.recipient}
            and not affirmative`;
            if (withdrawal?.given_at && time <= withdrawal.given_at)
              throw conflict('Renewed consent must be given after the latest withdrawal.');
          }
          await tx`insert into whatsapp_consent(workspace_id,thread,business,recipient,actor,affirmative,given_at,evidence,recorded_at)
        values(${workspaceId},${thread.id},${thread.business},${thread.recipient},${tx.json(caller.actor)},${affirmative},${time},${evidence},clock_timestamp())`;
          return { consent: await consentState(tx, workspaceId, thread) };
        },
        { schema: 'exclusive' },
      ),
    );
  });
  app.post('/whatsapp/conversations/:id/acknowledge-send', requireScope('write'), async (c) => {
    const caller = c.get('caller');
    const session = human(caller);
    const { requestId } = await readBody(c, z.strictObject({ requestId: z.uuid() }));
    await withWrite(sql, caller, async (tx, { schema, workspaceId }) => {
      await recheckBrowserWrite(tx, caller);
      await lockWhatsApp(tx, workspaceId);
      const thread = await threadOf(tx, workspaceId, schema, idParam(c));
      await findLiveRecord(tx, workspaceId, schema, thread.person);
      const [access] = await tx<
        { role: string }[]
      >`select role from retainer_session_access(${session.token},${workspaceId})`;
      const [attempt] = await tx`update whatsapp_attempts set state='acknowledged',
        acknowledged_at=coalesce(acknowledged_at,clock_timestamp()),
        acknowledged_by=coalesce(acknowledged_by,${tx.json(caller.actor)})
        where workspace_id=${workspaceId} and thread=${thread.id} and request_id=${requestId}
        and (actor->>'id'=${caller.actor.id} or ${access?.role === 'admin'}) and state in ('unconfirmed','acknowledged')
        and message_id is null returning request_id`;
      if (!attempt) throw notFound('unconfirmed WhatsApp send');
    });
    return c.json({ acknowledged: true });
  });
  app.post('/whatsapp/conversations/:id/send', requireScope('write'), async (c) => {
    const caller = c.get('caller');
    human(caller);
    const kapso = provider();
    const id = idParam(c);
    const input = await readBody(c, sendInput);
    const workspace = caller.workspaceId;
    const reservation = await withWrite(
      sql,
      caller,
      async (tx, { schema }) => {
        await recheckBrowserWrite(tx, caller);
        await lockWhatsApp(tx, workspace);
        const thread = await threadOf(tx, workspace, schema, id);
        const [prior] = await tx<Attempt[]>`
        select * from whatsapp_attempts where workspace_id=${workspace} and request_id=${input.requestId}`;
        if (prior) {
          if (
            prior.conversation !== id ||
            prior.actor.id !== caller.actor.id ||
            prior.body !== input.text
          )
            throw conflict('This request ID is already in use.');
          return { row: prior, created: false };
        }
        await findLiveRecord(tx, workspace, schema, thread.person);
        const { connection, reason } = await eligibility(tx, workspace, thread, extensions);
        if (reason || !connection) throw conflict(reason ?? 'The business number is disconnected.');
        if (await unresolvedSend(tx, workspace, thread.id))
          throw conflict('A previous send is unconfirmed. Check the Business App.');
        const [row] = await tx<
          Attempt[]
        >`insert into whatsapp_attempts(workspace_id,request_id,generation,thread,conversation,
        actor,body,state,next_check) values(${workspace},${input.requestId},${connection.id},${thread.id},
        ${id},${tx.json(caller.actor)},${input.text},'pending',now()+interval '1 minute') returning *`;
        if (!row) throw unavailable();
        return { row, created: true };
      },
      { schema: 'exclusive' },
    );
    if (!reservation.created) return c.json(outcome(reservation.row));
    // Generic transaction retries must never repeat a provider dispatch.
    const result = await inWorkspace(
      sql,
      workspace,
      (tx) => dispatchReply(tx, caller, reservation.row, kapso, extensions),
      caller.userId,
    );
    if (result.state === 'accepted') await wakeWorker(wake);
    return c.json(result);
  });
}

async function dispatchReply(
  tx: Tx,
  caller: Caller,
  attempt: Attempt,
  provider: Kapso,
  extensions: Extensions,
) {
  const workspace = caller.workspaceId;
  // This short, bounded provider call holds the same lifecycle lock as disconnect.
  await lockSchemaShared(tx, workspace);
  const { id: userId } = human(caller);
  await lockWhatsAppAuthorization(tx, workspace, userId);
  await lockMemberShared(tx, workspace, userId);
  await lockExtension(tx, workspace, WHATSAPP.registration, true);
  await lockWhatsApp(tx, workspace);
  const [pending] = await tx<
    Attempt[]
  >`select * from whatsapp_attempts where workspace_id=${workspace} and request_id=${attempt.request_id}`;
  if (pending?.state !== 'pending') return outcome(pending ?? attempt);
  const finish = async (state: string, time: Date | null, id: string | null, code?: number) => {
    const [row] = await tx<
      Attempt[]
    >`update whatsapp_attempts set state=${state},dispatched=${time},
      message_id=${id},error_code=${code ?? null},
      next_check=case when ${state}='accepted' then now()+interval '1 minute' else null end
      where workspace_id=${workspace} and request_id=${attempt.request_id} returning *`;
    if (!row) throw unavailable();
    return outcome(row);
  };
  let thread: Thread;
  let schema: CompiledSchema;
  try {
    await recheckBrowserWrite(tx, caller);
    schema = await getSchema(tx, workspace);
    thread = await threadOf(tx, workspace, schema, attempt.conversation);
    await tx`select id from records where workspace_id=${workspace}
      and id in (${thread.person},${attempt.conversation}) order by id for update`;
    await lockWhatsAppPhone(tx, workspace, thread.recipient);
    await findLiveRecord(tx, workspace, schema, attempt.conversation);
    await findLiveRecord(tx, workspace, schema, thread.person);
    await recheckBrowserWrite(tx, caller);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { ...(await finish('failed', null, null)), reason: error.message };
  }
  const { connection, installation, reason } = await eligibility(tx, workspace, thread, extensions);
  if (reason || !installation || !connection?.phone_id || connection.id !== attempt.generation)
    return { ...(await finish('failed', null, null)), reason: reason ?? 'The connection changed.' };
  try {
    whatsappBindings(schema, installation.bindings);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { ...(await finish('failed', null, null)), reason: error.message };
  }
  const now = new Date();
  let id: string;
  try {
    id = await provider.send(connection.phone_id, thread.recipient, attempt.body);
  } catch (error) {
    if (!(error instanceof KapsoError)) throw error;
    const definite = error.status >= 400 && error.status < 500 && error.status !== 408;
    if (error.providerCode === 131047) await closeWindow(tx, connection, thread.id, now);
    return finish(definite ? 'failed' : 'unconfirmed', now, null, error.providerCode);
  }
  const result = await finish('accepted', now, id);
  // The provider response is evidence of acceptance. Journal it before releasing
  // the disconnect fence, even if no echo arrives. Provider status can still
  // reconcile the attempt by message ID.
  try {
    await tx.savepoint((savepoint) =>
      inWorkspaceTransaction(
        savepoint as Tx,
        workspace,
        async (scoped) => {
          const changes = await ChangeCollector.forCaller(scoped, caller, schema);
          await recordObservation(
            scoped,
            {
              workspaceId: workspace,
              actor: caller.actor,
              schema,
              confidenceThreshold: 1,
              person: caller.person,
              changes,
            },
            connection,
            {
              id,
              source: 'cloud_api',
              recipient: thread.recipient,
              direction: 'outbound',
              time: now,
              opensWindow: false,
              text: attempt.body,
            },
            installation.bindings,
            { providerAccepted: true },
          );
        },
        caller.userId,
      ),
    );
  } catch {
    // The accepted attempt stays durable even if Activity persistence fails.
    // The ordinary provider-status check can retry the projection by message ID.
    log.warn('WhatsApp accepted reply could not be added to Activity.');
  }
  const [failure] =
    await tx`select 1 from whatsapp_failures where generation=${connection.id} and message_id=${id}`;
  if (failure) {
    await recordFailure(tx, connection, id);
    return { ...result, state: 'failed' };
  }
  return result;
}
