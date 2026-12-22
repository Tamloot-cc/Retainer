import { createHash, randomUUID } from 'node:crypto';
import {
  type AuthenticationResponseJSON,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { type ActionNotice, type CliIdentity, noticeValues } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { log } from '../log.js';
import { stableJson } from '../stable-json.js';
import { type PersonReason, personRequired } from '../trust.js';
import { lockCliLogin } from './cli-logins.js';
import { type CliTarget, queueCliRequest, type RemoteRequest, requireMail } from './cli-mail.js';

export type CliAccountDecision = CliIdentity & {
  approvalId?: string;
  remote?: RemoteRequest;
  workspace?: string;
  origin: string;
};
type Action = { operation: string; arguments: Record<string, unknown> };
type Approval = {
  id: string;
  login_id: string;
  user_id: string;
  machine_name: string;
  trusted: boolean;
  connected_at: Date;
  workspace_id: string | null;
  organization_id: string | null;
  target_name: string;
  kind: 'elevation' | 'action';
  status: 'pending' | 'approved' | 'denied' | 'used' | 'ended' | 'expired';
  action: Action;
  action_hash: string;
  result_id: string | null;
  expires_at: Date;
  ends_at: Date | null;
  bundle_id: string | null;
  workspaces: { id: string; name: string }[] | null;
  server_time: Date;
};

const targetValues = (target: CliTarget) => ({
  workspace: 'workspaceId' in target ? target.workspaceId : null,
  organization: 'organizationId' in target ? target.organizationId : null,
});

const digest = (value: unknown) =>
  createHash('sha256').update(stableJson(value)).digest('base64url');
const actionHash = (target: CliTarget, action: Action) => digest({ target, action });
const challengeFor = ({ id, action_hash }: Approval) => digest([id, action_hash]);
/** A window lasts while it is used: an hour after the last decision, 8 hours at most (agent-trust spec 8). */
/** `retainer_cli_window_used` repeats it for decisions in a workspace. */
const WINDOW_IDLE_MINUTES = 60;
const WINDOW_LIMIT_MINUTES = 8 * 60;
const isUnattended = (action: Action) => action.arguments?.unattended === true;
const windowEnded = () =>
  new AppError(403, 'elevation_required', 'The unattended window has ended.');

async function verifiedEmail(tx: Tx, userId: string, before: string) {
  const [user] = await tx<
    { email: string }[]
  >`select email from users where id=${userId} and email_verified and disabled_at is null`;
  if (!user)
    throw new AppError(
      403,
      'verified_email_required',
      `Verify your email before ${before} unattended work.`,
    );
  return user.email;
}

function present(row: Approval) {
  const expired = row.expires_at <= row.server_time;
  return {
    id: row.id,
    kind: row.kind,
    mode: isUnattended(row.action) ? 'unattended' : 'present',
    status: expired && ['pending', 'approved'].includes(row.status) ? 'expired' : row.status,
    expiresAt: row.expires_at.toISOString(),
    ...(row.ends_at && { endsAt: row.ends_at.toISOString() }),
    action: row.action,
    resultId: row.result_id,
    ...(row.workspace_id
      ? { workspaceId: row.workspace_id }
      : { organizationId: row.organization_id }),
    targetName: row.target_name,
    ...(row.workspaces && { workspaces: row.workspaces }),
    loginId: row.login_id,
    machineName: row.machine_name,
    canActForYou: row.trusted,
    connectedAt: row.connected_at.toISOString(),
  };
}

export async function createApproval(
  tx: Tx,
  identity: CliIdentity,
  target: CliTarget,
  kind: Approval['kind'],
  action: Action,
  origin: string,
  remote?: RemoteRequest,
  bundle?: string,
) {
  const { workspace, organization } = targetValues(target);
  const id = randomUUID();
  const [row] = await tx<{ expires_at: Date }[]>`
    insert into cli_approvals (id, login_id, kind, workspace_id, organization_id, action, action_hash, bundle_id, expires_at)
    values (${id}, ${identity.loginId}, ${kind}, ${workspace}, ${organization},
      ${tx.json(jsonValue(action))}, ${actionHash(target, action)}, ${bundle ?? null},
      clock_timestamp() + make_interval(mins => ${remote ? 720 : 30}))
    returning expires_at`;
  if (!row) throw new Error('approval was not created');
  const request = {
    id,
    url: `${origin}/app/cli/approve/${id}`,
    expiresAt: row.expires_at.toISOString(),
  };
  if (remote)
    await queueCliRequest(tx, identity, target, remote, {
      ...request,
      origin,
      operation:
        kind === 'elevation'
          ? isUnattended(action)
            ? `allow unattended decisions for ${action.arguments.minutes} minutes`
            : 'allow decisions that end after an hour without use'
          : [
              action.operation,
              ...Object.values(action.arguments).filter((value) => typeof value === 'string'),
            ].join(' '),
    });
  return request;
}

export async function startElevation(
  tx: Tx,
  identity: CliIdentity,
  targets: CliTarget[],
  /** For unattended work only. A window with the person present lasts while it is used. */
  minutes: number | undefined,
  reason: string | undefined,
  origin: string,
  remote?: RemoteRequest,
  unattended = false,
) {
  await lockCliLogin(tx, identity);
  if (unattended) await verifiedEmail(tx, identity.userId, 'starting');
  // Only ask for what no open window covers.
  const asked: CliTarget[] = [];
  const open: ReturnType<typeof present>[] = [];
  // Asking counts as using a window, so one returned here doesn't end moments later.
  if (!unattended)
    await tx`
      with used as (
        select id from cli_approvals where login_id=${identity.loginId} and kind='elevation'
          and status='approved' and expires_at>clock_timestamp()
          and ends_at>clock_timestamp()+${RENEW_BEFORE}::interval order by id for update)
      update cli_approvals a set expires_at=least(a.ends_at,
          clock_timestamp()+make_interval(mins=>${WINDOW_IDLE_MINUTES}))
      from used where a.id=used.id
        and (a.workspace_id=any(${targets.map((target) => targetValues(target).workspace)}::uuid[])
          or a.organization_id=any(${targets.map((target) => targetValues(target).organization)}::uuid[]))`;
  for (const target of targets) {
    const [window] = unattended ? [] : await openWindow(tx, identity, target);
    if (window) open.push(present(window));
    else asked.push(target);
  }
  const [first, ...rest] = asked;
  if (!first) {
    const [window, ...others] = open;
    if (!window) throw new Error('an elevation needs a target');
    return others.length ? { ...window, windows: open } : window;
  }
  const action = {
    operation: 'elevate',
    arguments: {
      ...(unattended ? { minutes, unattended: true } : {}),
      ...(reason ? { reason } : {}),
      ...(rest.length ? { workspaces: asked.map((target) => targetValues(target).workspace) } : {}),
    },
  };
  const bundle = rest.length ? randomUUID() : undefined;
  // The elevation's own reason is the one emailed, once, for the whole request.
  const mail = remote && { ...remote, reason, others: rest.length };
  const request = await createApproval(
    tx,
    identity,
    first,
    'elevation',
    action,
    origin,
    mail,
    bundle,
  );
  for (const target of rest)
    await createApproval(tx, identity, target, 'elevation', action, origin, undefined, bundle);
  // One request: its parts wait as long as the emailed one.
  if (bundle)
    await tx`update cli_approvals set expires_at=${request.expiresAt} where bundle_id=${bundle}`;
  return request;
}

/** Closer than this to its limit, a window is no longer offered: the agent asks for the next one. */
const RENEW_BEFORE = '15 minutes';

/** An open window with the person present that covers this target. */
function openWindow(sql: Tx, identity: CliIdentity, target: CliTarget) {
  const { workspace, organization } = targetValues(target);
  return approvals(
    sql,
    sql`a.login_id = ${identity.loginId} and l.user_id = ${identity.userId}
    and l.revoked_at is null and a.kind = 'elevation' and a.status = 'approved'
    and a.expires_at > clock_timestamp()
    and (a.ends_at is null or a.ends_at > clock_timestamp() + ${RENEW_BEFORE}::interval)
    and not (a.action @> '{"arguments":{"unattended":true}}')
    and a.workspace_id is not distinct from ${workspace}::uuid
    and a.organization_id is not distinct from ${organization}::uuid`,
  );
}

function approvals(sql: Sql | Tx, condition: ReturnType<Sql>) {
  return sql<Approval[]>`
    select a.*, l.user_id, l.machine_name, l.trusted_at is not null as trusted, l.created_at as connected_at, clock_timestamp() as server_time,
      coalesce(w.name, o.name) as target_name,
      case when a.bundle_id is not null then (
        select jsonb_agg(jsonb_build_object('id', bw.id, 'name', bw.name) order by bw.name, bw.id)
        from cli_approvals b join workspaces bw on bw.id=b.workspace_id
        where b.bundle_id=a.bundle_id and b.login_id=a.login_id) end as workspaces
    from cli_approvals a join cli_logins l on l.id=a.login_id
    left join workspaces w on w.id=a.workspace_id
    left join organizations o on o.id=a.organization_id
    where ${condition} order by a.created_at desc, a.id`;
}

export async function approvalStatus(sql: Sql, identity: CliIdentity, id: string) {
  const [approval] = await approvals(
    sql,
    sql`a.id = ${id} and l.id = ${identity.loginId} and l.revoked_at is null and l.user_id = ${identity.userId}`,
  );
  if (!approval) throw notFound('CLI approval');
  return present(approval);
}

export async function openElevations(sql: Sql, userId: string, loginId?: string) {
  return (
    await approvals(
      sql,
      sql`
    l.user_id = ${userId} and l.revoked_at is null and ${loginId ? sql`l.id = ${loginId}` : sql`true`}
    and a.kind = 'elevation' and a.status = 'approved' and a.expires_at > clock_timestamp()`,
    )
  ).map(present);
}

export async function endElevation(sql: Sql, userId: string, id: string, loginId?: string) {
  await sql.begin(async (tx) => {
    const [approval] =
      await tx`select a.id from cli_approvals a join cli_logins l on l.id=a.login_id
      where a.id=${id} and l.user_id=${userId} and ${loginId ? tx`l.id = ${loginId}` : tx`true`}
      and a.kind='elevation' for update of a`;
    if (!approval) throw notFound('active CLI elevation');
    const [row] = await tx`update cli_approvals set status='ended' where id=${id}
      and status in ('pending', 'approved') and expires_at > clock_timestamp() returning id`;
    if (!row) throw notFound('active CLI elevation');
  });
}

type Passkey = {
  id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
};
export function enrolledPasskeys(sql: Sql | Tx, userId: string) {
  return sql<
    Passkey[]
  >`select id, credential_id, public_key, counter, transports from passkeys where user_id = ${userId}`;
}

async function browserApproval(sql: Tx | Sql, personId: string, id: string) {
  const [row] = await approvals(sql, sql`a.id = ${id}`);
  if (!row) throw notFound('CLI approval');
  if (row.user_id !== personId) throw forbidden('This request is for another account.');
  return row;
}

export async function approvalForBrowser(sql: Sql, personId: string, id: string, origin: string) {
  const row = await browserApproval(sql, personId, id);
  const keys = await enrolledPasskeys(sql, personId);
  return {
    ...present(row),
    ...(isUnattended(row.action) && row.status !== 'pending'
      ? {
          history: await sql<
            {
              id: string;
              kind: string;
              detail: string;
              undo: string;
              presentation: import('@retainer/shared').CliNoticePresentation | null;
              href: string | null;
              at: Date;
            }[]
          >`select n.id,n.kind,n.detail,n.undo,n.presentation,n.created_at as at,
              '/app/w/' || ws.slug || '/' || n.workspace_path as href
              from cli_notices n join workspaces ws on ws.id=${row.workspace_id}
              where n.window_id=${row.id} order by n.created_at desc,n.id desc`,
        }
      : {}),
    passkey: keys.length
      ? {
          challenge: challengeFor(row),
          rpId: new URL(origin).hostname,
          allowCredentials: keys.map((key) => ({ id: key.credential_id, type: 'public-key' })),
          userVerification: 'required',
        }
      : null,
  };
}

export async function verifyStepUp(
  tx: Tx,
  userId: string,
  origin: string,
  challenge: string,
  assertion: AuthenticationResponseJSON,
  keys: Passkey[],
) {
  const credential = keys.find((key) => key.credential_id === assertion.id);
  if (!credential)
    throw new AppError(403, 'passkey_failed', 'Use a passkey enrolled on this account.');
  const result = await verifyAuthenticationResponse({
    response: assertion,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: new URL(origin).hostname,
    requireUserVerification: true,
    credential: {
      id: credential.credential_id,
      publicKey: Buffer.from(credential.public_key, 'base64'),
      counter: credential.counter,
    },
  }).catch(() => null);
  if (!result?.verified)
    throw new AppError(403, 'passkey_failed', 'The passkey could not verify this request.');
  await tx`update passkeys set counter = greatest(counter, ${result.authenticationInfo.newCounter})
    where id = ${credential.id} and user_id = ${userId}`;
}

export async function decideApproval(
  sql: Sql,
  session: { user: { id: string }; session: { id: string } },
  id: string,
  allow: boolean,
  origin: string,
  assertion?: AuthenticationResponseJSON,
  mailEnabled = false,
) {
  const subject = session.user.id;
  return sql.begin(async (tx) => {
    const row = await browserApproval(tx, subject, id);
    const unattended = isUnattended(row.action);
    await lockCliLogin(tx, { loginId: row.login_id, userId: subject });
    // A row whose lock is released without a write need not have its UPDATE
    // predicate re-evaluated by Postgres. Take the lock before checking time.
    await tx`select id from cli_approvals where id=${id}
      or (bundle_id=${row.bundle_id} and login_id=${row.login_id}) order by id for update`;
    if (allow) {
      await tx`select id from users where id = ${subject} for update`;
      const keys = await enrolledPasskeys(tx, subject);
      if (unattended) {
        requireMail(mailEnabled);
        if (!keys.length)
          throw new AppError(
            403,
            'passkey_required',
            'Add a passkey to your account before approving unattended work.',
          );
      }
      if (keys.length) {
        if (!assertion)
          throw new AppError(403, 'passkey_required', 'Verify this request with a passkey.');
        await verifyStepUp(tx, subject, origin, challengeFor(row), assertion, keys);
      } else {
        const [fresh] =
          await tx`select id from sessions where id = ${session.session.id} and user_id = ${subject}
          and expires_at > clock_timestamp() and created_at > clock_timestamp() - interval '12 hours' for share`;
        if (!fresh)
          throw new AppError(403, 'sign_in_required', 'Sign in again to approve this request.');
      }
    }
    const window = row.kind === 'elevation' && !unattended;
    const minutes = window
      ? WINDOW_IDLE_MINUTES
      : unattended
        ? Number(row.action.arguments.minutes)
        : 10;
    const [written] = await tx`update cli_approvals set
      status = ${allow ? 'approved' : 'denied'}, decided_at = clock_timestamp(), decided_by = ${subject},
      expires_at = case when ${allow} then clock_timestamp() + make_interval(mins => ${minutes}) else expires_at end,
      ends_at = case when ${allow && window} then clock_timestamp() + make_interval(mins => ${WINDOW_LIMIT_MINUTES}) end
      where (id = ${row.id} or (bundle_id = ${row.bundle_id} and login_id = ${row.login_id}))
        and status = 'pending' and expires_at > clock_timestamp()
      returning id`;
    if (!written)
      throw new AppError(409, 'approval_closed', 'This request was already decided or expired.');
    // The users row is locked above, so the recipient is the address verified at approval.
    if (allow && unattended) {
      const recipient = await verifiedEmail(tx, subject, 'approving');
      await tx`insert into cli_windows(approval_id,recipient,origin) values (${id},${recipient},${origin})`;
    }
    return { status: allow ? 'approved' : 'denied' };
  });
}

// Approval and login locks fence revocation. Check the clock again after the final account write.
const accountDeadlines = new WeakMap<Tx, string>();
/** The window each decision used, kept open once it commits. */
const windowsUsed = new WeakMap<Tx, string>();

async function useUnattended(
  tx: Tx,
  binding: CliAccountDecision,
  target: CliTarget,
  notice: ActionNotice,
) {
  if (!binding.windowId || !('workspaceId' in target)) return false;
  const [window] = await tx<
    { expires_at: string }[]
  >`select a.expires_at::text from cli_windows w join cli_approvals a on a.id=w.approval_id
    where a.id=${binding.windowId} and a.login_id=${binding.loginId} and a.workspace_id=${target.workspaceId} and a.status='approved'
    and a.expires_at>clock_timestamp() and not w.summarized for share of a`;
  if (!window) throw windowEnded();
  const n = noticeValues(notice);
  const rows =
    await tx`insert into cli_notices(window_id,kind,detail,undo,urgent,workspace_path,presentation)
    select id,${n.kind},${n.detail},${n.undo},${n.urgent},${n.workspacePath},${tx.json(n.presentation)}
    from cli_approvals where id=${binding.windowId} and expires_at>clock_timestamp() returning id`;
  if (!rows.length) throw windowEnded();
  accountDeadlines.set(tx, window.expires_at);
  return true;
}

export async function accountElevation(
  tx: Tx,
  binding: CliAccountDecision | undefined,
  target: CliTarget,
  notice?: ActionNotice,
  /** A login that can act for its person needs no window for this (agent-trust spec 4). */
  trusted = false,
) {
  if (!binding) return;
  const { workspace, organization } = targetValues(target);
  if (binding.workspace && binding.workspace !== workspace)
    throw new AppError(
      400,
      'wrong_workspace',
      'The workspace header does not match the route target.',
    );
  await lockCliLogin(tx, binding);
  if (notice && (await useUnattended(tx, binding, target, notice))) return;
  if (trusted) {
    const [login] =
      await tx`select 1 from cli_logins where id=${binding.loginId} and trusted_at is not null`;
    if (login) return;
  }
  const [row] = await tx<{ id: string; expires_at: Date }[]>`
    select id, expires_at from cli_approvals where login_id = ${binding.loginId}
      and workspace_id is not distinct from ${workspace}::uuid
      and organization_id is not distinct from ${organization}::uuid
      and kind = 'elevation' and not (action @> '{"arguments":{"unattended":true}}') and status = 'approved' and expires_at > clock_timestamp()
    order by expires_at desc, id limit 1 for share`;
  const [checked] = await tx<
    { allowed: boolean }[]
  >`select ${row?.expires_at ?? null}::timestamptz > clock_timestamp() as allowed`;
  if (!checked?.allowed || !row)
    throw new AppError(403, 'elevation_required', 'Ask your person to elevate for this decision.');
  windowsUsed.set(tx, row.id);
}

/**
 * Using a window keeps it open. Decisions share its row until they commit, so
 * it moves after that. The decision is made: a failure here is only logged.
 */
async function keepWindowOpen(sql: Sql, id: string) {
  try {
    await sql`update cli_approvals set
        expires_at = least(ends_at, clock_timestamp() + make_interval(mins => ${WINDOW_IDLE_MINUTES}))
      where id = ${id} and status = 'approved' and ends_at is not null and expires_at > clock_timestamp()
        and expires_at < least(ends_at, clock_timestamp() + make_interval(mins => ${WINDOW_IDLE_MINUTES - 1}))`;
  } catch (error) {
    log.warn('a CLI window was not kept open', { error: String(error) });
  }
}

/** The answer for the fixed list (agent-trust spec 4), with the approval page already made. */
class PersonRequired extends AppError {
  constructor(reason: PersonReason, approval: { id: string; url: string; expiresAt: string }) {
    const { status, code, message, details } = personRequired(reason, { url: approval.url });
    super(status, code, message, { ...(details as object), ...approval });
  }
}

/** Commit the newly created request while unwinding before the protected write. */
export async function cliDecisionTransaction<T>(sql: Sql, run: (tx: Tx) => Promise<T>): Promise<T> {
  const result = await sql.begin(async (tx) => {
    try {
      const value = await run(tx);
      const deadline = accountDeadlines.get(tx);
      if (deadline) {
        const [valid] = await tx`select 1 where clock_timestamp() < ${deadline}::timestamptz`;
        if (!valid) throw windowEnded();
      }
      return { value, window: windowsUsed.get(tx) };
    } catch (error) {
      if (error instanceof PersonRequired) return { error };
      throw error;
    }
  });
  if ('error' in result && result.error) throw result.error;
  if ('window' in result && result.window) await keepWindowOpen(sql, result.window);
  return result.value as T;
}

export async function confirmAction(
  tx: Tx,
  binding: CliAccountDecision | undefined,
  target: CliTarget,
  action: Action,
  reason: PersonReason,
  /** Given only for an action that an unattended window may take without asking (spec 5.4). */
  unattended?: ActionNotice,
) {
  if (!binding) return;
  const { workspace, organization } = targetValues(target);
  if (binding.workspace && binding.workspace !== workspace)
    throw new AppError(
      400,
      'wrong_workspace',
      'The workspace header does not match the route target.',
    );
  await lockCliLogin(tx, binding);
  if (unattended && (await useUnattended(tx, binding, target, unattended)) && !binding.approvalId)
    return;
  if (!binding.approvalId)
    throw new PersonRequired(
      reason,
      await createApproval(tx, binding, target, 'action', action, binding.origin, binding.remote),
    );
  await tx`select id from cli_approvals where id=${binding.approvalId} and login_id=${binding.loginId} for update`;
  const [used] = await tx`update cli_approvals set status = 'used'
    where id = ${binding.approvalId} and login_id = ${binding.loginId}
      and workspace_id is not distinct from ${workspace}::uuid
      and organization_id is not distinct from ${organization}::uuid
      and kind = 'action' and status = 'approved' and expires_at > clock_timestamp()
      and action_hash = ${actionHash(target, action)} returning id`;
  if (!used)
    throw new AppError(409, 'approval_invalid', 'Ask for a new confirmation of this exact action.');
}

export async function endTargetApprovals(tx: Tx, userId: string, target: CliTarget) {
  const { workspace, organization } = targetValues(target);
  await tx`update cli_approvals a set status = 'ended' from cli_logins l
    where l.id = a.login_id and l.user_id = ${userId}
    and a.workspace_id is not distinct from ${workspace}::uuid
    and a.organization_id is not distinct from ${organization}::uuid
    and a.status in ('pending', 'approved') and a.expires_at > clock_timestamp()`;
}
