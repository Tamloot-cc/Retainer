import { WHATSAPP } from '@retainer/extension/whatsapp-provider';
import type { Actor } from '@retainer/shared';
import type { Caller } from '../caller.js';
import { ChangeCollector } from '../changes/collect.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { inWorkspace, jsonValue, lockSchemaExclusive, lockSchemaShared } from '../db/tx.js';
import { AppError } from '../errors.js';
import { admitRun } from '../extension-runtime/admission.js';
import type { SecretBroker } from '../extension-runtime/secrets.js';
import { withWrite } from '../records/service.js';
import { getSchema } from '../schema/compiled.js';
import {
  classify,
  type Evidence,
  failureCode,
  type Kapso,
  KapsoError,
  providerPhone,
} from '../sources/kapso.js';
import {
  type Connection,
  disconnectWhatsApp,
  lockWhatsApp,
  recordFailure,
  recordObservation,
  type Scan,
  whatsappInstallation,
} from '../sources/whatsapp.js';

type Receipt = { message_id: string; evidence: Evidence };
type Check = { request_id: string; message_id: string | null; recipient: string };
type Provision = { broker: SecretBroker; origin: string; provider: Kapso };

function runFor(caller: Caller, id: string, allowed: string[]) {
  const run = caller.run;
  if (
    run?.registrationId !== WHATSAPP.registration ||
    run.installationId !== id ||
    run.connectionId ||
    !allowed.includes(run.functionId)
  )
    throw new AppError(403, 'forbidden', 'a pinned WhatsApp run is required');
  return run;
}

export async function whatsappSetup(sql: Sql, caller: Caller, id: string, provision?: Provision) {
  const run = runFor(caller, id, [WHATSAPP.setup]);
  return configureWebhook(sql, caller, run, provision);
}

async function configureWebhook(
  sql: Sql,
  caller: Caller,
  run: NonNullable<Caller['run']>,
  provision?: Provision,
) {
  const id = run.installationId;
  const secret =
    provision &&
    (await provision.broker.readRuntime(
      {
        workspaceId: caller.workspaceId,
        registrationId: run.registrationId,
        installationId: id,
        name: 'signing',
      },
      run,
    ));
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitRun(tx, caller.workspaceId, run, false, 'runtime');
    await lockWhatsApp(tx, caller.workspaceId);
    const [connection] = await tx<Connection[]>`select * from whatsapp_connections
      where installation_id=${id} and state in ('binding','active','attention')`;
    if (!connection?.phone_id || !connection.business)
      throw new AppError(409, 'connection_required', 'Verify a current WhatsApp signup.');
    if (!provision || !secret) return { accountId: connection.phone_id };
    if (
      run.functionId === WHATSAPP.poll &&
      (connection.state !== 'binding' ||
        !connection.active_at ||
        connection.extension_generation !== run.generation)
    )
      return {};
    const [binding] = await tx<{ id: string }[]>`select id from webhook_bindings
      where installation_id=${id} and route=${WHATSAPP.route} and state<>'retired'
      and (${run.functionId === WHATSAPP.setup} or id=${connection.callback_id}::uuid)`;
    if (!binding) throw new AppError(409, 'connection_required', 'Prepare the WhatsApp callback.');
    const { provider } = provision;
    const phone = (await provider.phone(connection.phone_id)).data;
    if (!connectedPhone(connection, phone))
      throw new AppError(409, 'connection_required', 'Reverify the WhatsApp business number.');
    const webhook = await provider.ensureSubscription(
      connection.phone_id,
      callbackUrl(binding.id, provision.origin),
      secret.value,
      connection.project ?? undefined,
    );
    await tx`update whatsapp_connections set state='active',project=${webhook.project_id},
      callback_id=${binding.id},webhook=${webhook.id},extension_generation=${run.generation},
      active_at=coalesce(active_at,clock_timestamp()),next_scan=now() where id=${connection.id}`;
    return { subscriptionId: webhook.id };
  });
}

export function callbackUrl(bindingId: string, origin: string) {
  return new URL(`/extensions/hooks/installations/${bindingId}/${WHATSAPP.route}`, origin).href;
}

function ownsPhone(connection: Connection, phone: Awaited<ReturnType<Kapso['phone']>>['data']) {
  return (
    phone.phone_number_id === connection.phone_id &&
    phone.customer_id === connection.customer &&
    providerPhone(phone.display_phone_number_normalized) === connection.business
  );
}
function connectedPhone(
  connection: Connection,
  phone: Awaited<ReturnType<Kapso['phone']>>['data'],
) {
  return ownsPhone(connection, phone) && phone.is_coexistence && phone.status === 'CONNECTED';
}

async function receiptJob(
  sql: Sql,
  caller: Caller,
  connection: Connection,
  receipt: Receipt,
  provider: Kapso,
) {
  if (!connection.phone_id) return;
  const remote = await provider.lookup(connection.phone_id, receipt.message_id);
  const valid =
    remote.id === receipt.message_id &&
    (!remote.kapso.phone_number_id || remote.kapso.phone_number_id === connection.phone_id);
  const observation = valid ? classify(remote, receipt.evidence) : undefined;
  if (!observation) return;
  await withWrite(
    sql,
    caller,
    async (tx, context) => {
      await lockWhatsApp(tx, caller.workspaceId);
      const [active] = await tx<Connection[]>`select * from whatsapp_connections
      where id=${connection.id} and state='active' and extension_generation=${caller.run?.generation ?? null}`;
      if (!active) return;
      if (
        observation.direction === 'outbound' &&
        observation.source === 'cloud_api' &&
        (receipt.evidence.failed || remote.kapso.status === 'failed')
      )
        await recordFailure(
          tx,
          active,
          receipt.message_id,
          receipt.evidence.code ?? failureCode(remote),
        );
      const installation = await whatsappInstallation(tx, caller.workspaceId);
      if (!receipt.evidence.failed && installation)
        await recordObservation(tx, context, active, observation, installation.bindings);
    },
    { schema: 'exclusive' },
  );
}

function pageState(scan: Scan, ids: string[], next: string | null | undefined) {
  const head = scan.head ?? ids[0];
  const hit = scan.boundary ? ids.indexOf(scan.boundary) : -1;
  if (hit !== -1 || !next) {
    const issue =
      scan.issue === 'subscription'
        ? scan.issue
        : scan.boundary && hit === -1
          ? 'coverage'
          : scan.issue === 'coverage'
            ? scan.issue
            : undefined;
    return {
      state: { ...(head || scan.boundary ? { boundary: head ?? scan.boundary } : {}), issue },
      end: true,
      hit,
    };
  }
  if (next === scan.cursor || scan.cursors?.includes(next)) {
    return { state: { ...scan, issue: 'stalled' as const }, end: true, hit };
  }
  return {
    state: { ...scan, head, cursor: next, cursors: [...(scan.cursors ?? []), next] },
    end: false,
    hit,
  };
}

async function scanPage(sql: Sql, caller: Caller, connection: Connection, provider: Kapso) {
  if (
    !connection.phone_id ||
    !connection.customer ||
    !connection.next_scan ||
    connection.next_scan > new Date()
  )
    return;
  const scan = connection.scan ?? {};
  let phone: Awaited<ReturnType<Kapso['phone']>>['data'];
  try {
    phone = (await provider.phone(connection.phone_id)).data;
  } catch (error) {
    if (!(error instanceof KapsoError)) throw error;
    if ([401, 403, 404].includes(error.status)) {
      await markAttention(sql, caller, connection);
    } else {
      await rescheduleScan(sql, caller, connection, scan);
    }
    return;
  }
  if (!connectedPhone(connection, phone)) {
    await markAttention(sql, caller, connection);
    return;
  }

  let page: Awaited<ReturnType<Kapso['list']>>;
  try {
    page = await provider.list(connection.phone_id, scan.cursor);
  } catch (error) {
    if (!(error instanceof KapsoError)) throw error;
    if ([401, 403].includes(error.status) || (error.status === 404 && !scan.cursor)) {
      await markAttention(sql, caller, connection);
    } else {
      const state: Scan =
        scan.cursor && [400, 404, 422].includes(error.status)
          ? { boundary: scan.boundary, issue: 'coverage' }
          : scan;
      await rescheduleScan(sql, caller, connection, state);
    }
    return;
  }

  const next = pageState(
    scan,
    page.data.map((item) => item.id),
    page.paging?.next,
  );
  await withWrite(
    sql,
    caller,
    async (tx, context) => {
      await lockWhatsApp(tx, caller.workspaceId);
      const [active] = await tx<
        Connection[]
      >`select * from whatsapp_connections where id=${connection.id} and state='active'
      and extension_generation=${caller.run?.generation ?? null}
      and date_trunc('milliseconds',next_scan)=${connection.next_scan}`;
      if (!active || active.scan?.cursor !== scan.cursor) return;
      const installation = await whatsappInstallation(tx, caller.workspaceId);
      if (!installation) return;
      for (const row of page.data.slice(0, next.hit === -1 ? undefined : next.hit)) {
        if (row.kapso.phone_number_id !== active.phone_id) continue;
        const observation = classify(row);
        if (!observation) continue;
        if (
          observation.direction === 'outbound' &&
          observation.source === 'cloud_api' &&
          row.kapso.status === 'failed'
        )
          await recordFailure(tx, active, row.id, failureCode(row));
        await recordObservation(tx, context, active, observation, installation.bindings);
      }
      const state = next.state;
      if (active.scan?.issue === 'subscription') state.issue = 'subscription';
      await tx`update whatsapp_connections set scan=${tx.json(jsonValue(state))},
      next_scan=now()+make_interval(secs=>${next.end ? 60 : 0}) where id=${active.id}`;
    },
    { schema: 'exclusive', asPerson: false },
  );
}

async function rescheduleScan(sql: Sql, caller: Caller, connection: Connection, scan: Scan) {
  await inWorkspace(sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitRun(
      tx,
      caller.workspaceId,
      runFor(caller, connection.installation_id ?? '', [WHATSAPP.poll]),
    );
    await lockWhatsApp(tx, caller.workspaceId);
    await tx`update whatsapp_connections set scan=${tx.json(jsonValue(scan))},next_scan=now()+interval '1 minute'
      where id=${connection.id} and state='active' and date_trunc('milliseconds',next_scan)=${connection.next_scan}`;
  });
}

async function markAttention(sql: Sql, caller: Caller, connection: Connection) {
  await inWorkspace(sql, connection.workspace_id, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitRun(
      tx,
      caller.workspaceId,
      runFor(caller, connection.installation_id ?? '', [WHATSAPP.poll]),
    );
    await lockWhatsApp(tx, connection.workspace_id);
    await tx`update whatsapp_connections set state='attention',replies=false
      where id=${connection.id} and state='active' and date_trunc('milliseconds',next_scan)=${connection.next_scan}`;
  });
}

async function lookupAttempt(connection: Connection, check: Check, provider: Kapso) {
  const messageId = check.message_id;
  const phoneId = connection.phone_id;
  let status: string | undefined;
  let code: number | undefined;
  let observation: ReturnType<typeof classify>;
  if (messageId && phoneId) {
    try {
      const message = await provider.lookup(phoneId, messageId);
      if (
        message.id === messageId &&
        (!message.kapso.phone_number_id || message.kapso.phone_number_id === phoneId)
      ) {
        observation = classify(message, {
          direction: 'outbound',
          origin: 'cloud_api',
          counterparty: check.recipient,
        });
        if (observation) {
          status = message.kapso.status;
          code = failureCode(message);
        }
      }
    } catch (error) {
      if (!(error instanceof KapsoError)) throw error;
    }
  }
  return { observation, status, code };
}

async function checkAttempt(
  sql: Sql,
  caller: Caller,
  connection: Connection,
  check: Check,
  provider: Kapso,
) {
  const messageId = check.message_id;
  const workspace = caller.workspaceId;
  const { observation, status, code } = await lookupAttempt(connection, check, provider);
  await withWrite(
    sql,
    caller,
    async (tx, context) => {
      await lockWhatsApp(tx, workspace);
      const [current] = await tx<
        Connection[]
      >`select * from whatsapp_connections where id=${connection.id}
      and extension_generation=${caller.run?.generation ?? null} and state in ('active','attention')`;
      if (!current) return;
      if (!messageId) {
        await tx`update whatsapp_attempts set state='unconfirmed',next_check=null
        where generation=${connection.id} and request_id=${check.request_id} and state='pending'`;
        return;
      }
      const installation = await whatsappInstallation(tx, workspace);
      if (current.state === 'active' && observation && installation)
        await recordObservation(tx, context, current, observation, installation.bindings);
      if (status === 'failed') await recordFailure(tx, current, messageId, code);
      // An authenticated failure stays terminal even if a later lookup lags behind it.
      // Its missing Activity evidence can be retried for a day without blocking other checks.
      await tx`update whatsapp_attempts a set next_check=case
        when a.state='failed' and (a.dispatched is null
          or a.dispatched<=clock_timestamp()-interval '24 hours'
          or exists(select 1 from whatsapp_messages m where m.workspace_id=a.workspace_id
            and m.business=${current.business} and m.message_id=a.message_id)) then null
        when a.state='accepted' and ${status ?? ''} in ('read','delivered') then null
        else clock_timestamp()+interval '5 minutes' end
        where a.generation=${connection.id} and a.request_id=${check.request_id}
          and a.state in ('accepted','failed') and a.next_check is not null`;
    },
    { schema: 'exclusive' },
  );
}

async function ignoreMissing(operation: () => Promise<unknown>) {
  try {
    await operation();
    return false;
  } catch (error) {
    if (error instanceof KapsoError && error.status === 404) return true;
    throw error;
  }
}

/** A retired callback can settle a tracked send without appending provider content. */
async function reconcileAdmittedFailures(tx: Tx, connection: Connection) {
  if (!connection.callback_id) return;
  const receipts = await tx<{ message_id: string; code: unknown }[]>`
    select a.message_id,r.evidence->'code' as code
    from webhook_receipts r
    join source_items s on s.workspace_id=r.workspace_id and s.id=r.source_item_id
    join extension_jobs j on j.workspace_id=r.workspace_id and j.id=r.job_id
    join whatsapp_attempts a on a.workspace_id=r.workspace_id
      and a.generation=${connection.id} and a.message_id=s.external_id
    join whatsapp_threads t on t.workspace_id=a.workspace_id and t.id=a.thread
    where r.workspace_id=${connection.workspace_id} and r.binding_id=${connection.callback_id}
      and j.function_id=${WHATSAPP.sync} and j.generation=${connection.extension_generation}
      and a.state in ('accepted','failed')
      and r.evidence @> '{"failed":true,"direction":"outbound","group":false}'::jsonb
      and coalesce(r.evidence->>'origin','cloud_api')='cloud_api'
      and coalesce(r.evidence->>'counterparty',t.recipient)=t.recipient
    order by r.created_at`;
  const failures = new Map<string, number | undefined>();
  for (const { message_id, code } of receipts) {
    const error =
      typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 2_147_483_647
        ? code
        : undefined;
    if (error === 131047 || failures.get(message_id) === undefined) failures.set(message_id, error);
  }
  for (const [id, code] of failures) await recordFailure(tx, connection, id, code);
}

/** Publish work already authorized and accepted before disconnect, using only the
 * saved human attempt. This grants the cleanup credential no CRM write route and
 * never loads provider content. Preserve the original association across a phone
 * reassignment while keeping erased or suppressed conversations hidden. */
async function publishAcceptedDispatches(tx: Tx, connection: Connection) {
  const workspaceId = connection.workspace_id;
  const attempts = await tx<
    {
      message_id: string;
      body: string;
      actor: Actor;
      recipient: string;
      dispatched: Date;
      period: string;
      person: string;
      began: Date;
    }[]
  >`
    select a.message_id,a.body,a.actor,a.dispatched,t.recipient,t.period,t.person,p.began
    from whatsapp_attempts a join whatsapp_threads t on t.workspace_id=a.workspace_id and t.id=a.thread
    join whatsapp_phone_periods p on p.workspace_id=t.workspace_id and p.id=t.period
      and p.person=t.person and p.phone=t.recipient and p.began<a.dispatched
      and (p.ended is null or a.dispatched<p.ended)
    join records r on r.workspace_id=t.workspace_id and r.id=a.conversation and r.deleted_at is null
      and r.merged_into_id is null and r.private_to_user is null
    join records person on person.workspace_id=t.workspace_id and person.id=t.person
      and person.deleted_at is null and person.merged_into_id is null and person.private_to_user is null
    where a.generation=${connection.id} and a.state in ('accepted','failed')
      and t.business=${connection.business}
      and a.message_id is not null and a.dispatched is not null
      and not exists(select 1 from whatsapp_messages m where m.workspace_id=a.workspace_id
        and m.business=t.business and m.message_id=a.message_id)
    order by a.dispatched,a.request_id`;
  if (!attempts.length) return;
  const installation = await whatsappInstallation(tx, workspaceId);
  if (!installation) return;
  const schema = await getSchema(tx, workspaceId);
  for (const attempt of attempts) {
    const changes = await ChangeCollector.forCaller(
      tx,
      {
        workspaceId,
        actor: attempt.actor,
        scopes: ['read', 'write'],
      },
      schema,
    );
    await recordObservation(
      tx,
      {
        workspaceId,
        actor: attempt.actor,
        schema,
        confidenceThreshold: 1,
        changes,
      },
      connection,
      {
        id: attempt.message_id,
        text: attempt.body,
        time: attempt.dispatched,
        recipient: attempt.recipient,
        source: 'cloud_api',
        direction: 'outbound',
        opensWindow: false,
      },
      installation.bindings,
      {
        providerAccepted: true,
        acceptedAssociation: { id: attempt.period, person: attempt.person, began: attempt.began },
      },
    );
  }
}

async function cleanup(sql: Sql, caller: Caller, id: string, { origin, provider }: Provision) {
  const run = runFor(caller, id, [WHATSAPP.cleanup]);
  const workspace = caller.workspaceId;
  await inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaExclusive(tx, workspace);
    await admitRun(tx, workspace, run, false, 'runtime');
    await disconnectWhatsApp(tx, workspace, id);
    const [row] = await tx<Connection[]>`select * from whatsapp_connections
      where installation_id=${id} and state='cleanup'`;
    if (row?.phone_id && !row.cleanup_confirmed) await publishAcceptedDispatches(tx, row);
  });
  return inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    await admitRun(tx, workspace, run, false, 'runtime');
    await lockWhatsApp(tx, workspace);
    const [row] = await tx<Connection[]>`select * from whatsapp_connections
      where installation_id=${id} and state='cleanup'`;
    if (!row?.phone_id || row.cleanup_confirmed) return { pending: false };

    // Disconnect cancels callback jobs. Use their admitted evidence before any
    // remote lookup or release, including when the provider number is already gone.
    await reconcileAdmittedFailures(tx, row);

    // Read and act under the same lock. A stale read cannot release a newer
    // provider connection after another cleanup confirmed and freed the claim.
    const phoneId = row.phone_id;
    let owned = false;
    const gone = await ignoreMissing(async () => {
      owned = ownsPhone(row, (await provider.phone(phoneId)).data);
    });
    if (gone) {
      await tx`update whatsapp_attempts set state=case when state='pending' then 'unconfirmed' else state end,
        next_check=null where generation=${row.id} and next_check is not null`;
      await tx`update whatsapp_connections set cleanup_confirmed=clock_timestamp(),next_scan=null where id=${row.id}`;
      return { pending: false };
    }
    if (!owned) return { pending: true };

    // Finish a bounded pass over all outstanding IDs before the first release.
    // Once release is requested, keep polling due unresolved IDs while accessible.
    const after = row.scan?.cleanupAfter ?? null;
    const checks = await tx<
      Check[]
    >`select a.request_id,a.message_id,t.recipient from whatsapp_attempts a
      join whatsapp_threads t on t.id=a.thread where a.generation=${row.id} and a.state='accepted'
      and a.message_id is not null and a.next_check is not null
      and (${after}::uuid is null or a.request_id>${after})
      and (${row.cleanup_requested}::timestamptz is null or a.next_check<=now())
      order by a.request_id limit 5`;
    const batch = checks.slice(0, 4);
    const outcomes = await Promise.all(batch.map((check) => lookupAttempt(row, check, provider)));
    for (const [index, check] of batch.entries()) {
      const outcome = outcomes[index];
      if (outcome?.status === 'failed' && check.message_id) {
        await recordFailure(tx, row, check.message_id, outcome.code);
      } else {
        await tx`update whatsapp_attempts set next_check=
          case when ${outcome?.status ?? ''} in ('read','delivered') then null else now()+interval '5 minutes' end
          where generation=${row.id} and request_id=${check.request_id} and state='accepted'`;
      }
    }
    const last = batch.at(-1);
    if (checks.length > batch.length && last) {
      await tx`update whatsapp_connections set scan=coalesce(scan,'{}'::jsonb)
        || jsonb_build_object('cleanupAfter',${last.request_id}::text) where id=${row.id}`;
      return { pending: true, progressed: true };
    }
    if (after)
      await tx`update whatsapp_connections set scan=scan-'cleanupAfter' where id=${row.id}`;
    if (row.cleanup_requested && Date.now() - row.cleanup_requested.getTime() < 3_600_000)
      return { pending: true };

    const [binding] = await tx<{ id: string }[]>`select id from webhook_bindings
      where installation_id=${id} and generation=${row.extension_generation}
      and route=${WHATSAPP.route} order by updated_at desc limit 1`;
    const callback = row.callback_id ?? binding?.id;
    const webhook = row.webhook;
    if (webhook) await ignoreMissing(() => provider.removeSubscription(phoneId, webhook));
    else if (callback)
      await ignoreMissing(() =>
        provider.removeCallback(phoneId, callbackUrl(callback, origin), row.project ?? undefined),
      );
    await tx`update whatsapp_connections set cleanup_requested=clock_timestamp() where id=${row.id}`;
    try {
      await provider.release(phoneId);
    } catch (error) {
      // The request could have reached Kapso. Commit the attempt and check
      // provider state on a later run before retrying.
      if (!(error instanceof KapsoError)) throw error;
    }
    return { pending: true };
  });
}

export async function runWhatsApp(sql: Sql, caller: Caller, id: string, provision: Provision) {
  const run = runFor(caller, id, [WHATSAPP.cleanup, WHATSAPP.poll, WHATSAPP.sync]);
  if (run.functionId === WHATSAPP.cleanup) return cleanup(sql, caller, id, provision);
  const workspace = caller.workspaceId;
  const { connection, receipt, checks } = await inWorkspace(sql, workspace, async (tx) => {
    await lockSchemaShared(tx, workspace);
    await admitRun(tx, workspace, run);
    const [connection] = await tx<Connection[]>`select * from whatsapp_connections
      where installation_id=${id} and extension_generation=${run.generation}
      and state in ('active','attention','binding')`;
    const [receipt] =
      run.functionId === WHATSAPP.sync
        ? await tx<Receipt[]>`
      select s.external_id as message_id,r.evidence
      from extension_jobs j join source_items s on s.id=j.source_item_id
      join webhook_receipts r on r.job_id=j.id and r.binding_id=${connection?.callback_id ?? null}
      where j.id=${run.jobId} and r.evidence is not null and s.state not in ('retracted','deleted')`
        : [];
    const checks =
      run.functionId === WHATSAPP.poll && connection
        ? await tx<Check[]>`select a.request_id,a.message_id,t.recipient from whatsapp_attempts a
          join whatsapp_threads t on t.id=a.thread where a.generation=${connection.id}
          and a.next_check<=now() order by a.next_check,a.request_id limit 12`
        : [];
    return { connection, receipt, checks };
  });
  if (!connection) return {};
  const { provider } = provision;
  if (run.functionId === WHATSAPP.sync) {
    if (connection.state === 'active' && receipt)
      await receiptJob(sql, caller, connection, receipt, provider);
    return {};
  }
  if (connection.state === 'binding') {
    await configureWebhook(sql, caller, run, provision);
    return {};
  }
  for (const check of checks) await checkAttempt(sql, caller, connection, check, provider);
  if (connection.state === 'active') await scanPage(sql, caller, connection, provider);
  return {};
}
