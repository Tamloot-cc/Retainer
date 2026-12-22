import type { CliNoticeEvent, CliNoticePresentation, WorkspaceRole } from '@retainer/shared';
import { AppError, forbidden } from '../errors.js';
import {
  followCommit,
  lockMemberShared,
  lockWhatsAppAuthorization,
  type Tx,
  validateAtCommit,
} from './tx.js';

export const CLI_CLIENT_ID = 'retainer-cli';
export const CLI_LOGIN_CLAIM = 'cli_login';
export const CLI_VIA = 'Retainer CLI';
export const CLI_REDIRECT = 'http://127.0.0.1/callback';

export const CLI_UNATTENDED_VIA = 'Retainer CLI, unattended';
export type ActionNotice = {
  event: CliNoticeEvent;
  /** How to undo it. The stored English undo text is derived from this when set. */
  undoPresentation?: CliNoticePresentation['undo'];
  kind: string;
  detail?: string;
  /** A plain command that undoes it, when `undoPresentation` is not set. */
  undo?: string;
  workspacePath?: string;
  urgent?: boolean;
};
export type CliIdentity = {
  loginId: string;
  userId: string;
  windowId?: string;
  notice?: ActionNotice;
};

export const cliVia = (cli: CliIdentity) => (cli.windowId ? CLI_UNATTENDED_VIA : CLI_VIA);

const undoPrefixes = {
  command: '',
  pause: 'To pause: ',
  restore_workspace: 'Within 7 days, ask an operator to run: ',
  if_applied: 'If applied after checking: ',
} as const;

/** The stored form of a notice, shared by the workspace and account notice writers. */
export function noticeValues(notice: ActionNotice) {
  const undo: CliNoticePresentation['undo'] =
    notice.undoPresentation ??
    (notice.undo ? { kind: 'command', command: notice.undo } : { kind: 'irreversible' });
  return {
    presentation: { event: notice.event, undo } satisfies CliNoticePresentation,
    kind: notice.kind,
    detail: notice.detail ?? notice.kind,
    undo:
      undo.kind === 'irreversible'
        ? "This can't be undone."
        : undoPrefixes[undo.kind] + undo.command,
    urgent: notice.urgent ?? false,
    workspacePath: notice.workspacePath ?? null,
  };
}

async function recordUnattended(
  tx: Tx,
  cli: CliIdentity,
  role: 'admin' | 'editor',
  notice?: ActionNotice,
) {
  if (!cli.windowId) return;
  const content = notice ?? cli.notice;
  if (!content) throw new Error('An unattended mutation requires a notice.');
  const n = noticeValues(content);
  const [row] = await tx<
    { allowed: boolean }[]
  >`select retainer_cli_notice_with_presentation(${cli.userId},${cli.loginId},${cli.windowId},${role},${n.kind},${n.detail},${n.undo},${n.urgent},${n.workspacePath},${tx.json(n.presentation)}) as allowed`;
  if (!row?.allowed) throw elevationRequired();
}

/** `notice` is false when the action changes nothing, so a window records no notice. */
export async function redeemCliAction(
  tx: Tx,
  cli: (CliIdentity & { approvalId?: string }) | undefined,
  operation: string,
  resource: string,
  role: 'admin' | 'editor',
  notice: ActionNotice | false,
  /** The action always takes the person's own yes: trust does not count. */
  personOnly = false,
) {
  if (!cli) return;
  if (!personOnly && !cli.approvalId && !cli.windowId && (await cliTrusted(tx, cli, role))) return;
  if (cli.approvalId || !cli.windowId) {
    const [row] = await tx<
      { allowed: boolean }[]
    >`select retainer_cli_redeem(${cli.userId},${cli.loginId},${cli.approvalId ?? null},${operation},${resource},${role}) as allowed`;
    if (!row?.allowed)
      throw new AppError(409, 'approval_invalid', 'Ask for confirmation of this exact action.');
  }
  if (cli.windowId) return recheckElevation(tx, cli, role, notice);
}

/** The login's role in the workspace now, or undefined when it no longer reaches it. */
export async function currentCliRole(tx: Tx, workspaceId: string, cli: CliIdentity) {
  const [row] = await tx<{ role: WorkspaceRole | null }[]>`
    select role from retainer_cli_access(${cli.userId}::uuid, ${CLI_CLIENT_ID},
      ${cli.loginId}::uuid, ${workspaceId}::uuid)`;
  return row?.role ?? undefined;
}

export type CliDecision = CliIdentity & { elevationId?: string };

/**
 * Whether the login may act for its person now (agent-trust spec 5). It holds
 * the switch until commit. Unattended windows keep their own rules and notices.
 */
async function cliTrusted(tx: Tx, cli: CliIdentity, requiredRole: 'admin' | 'editor') {
  const [trust] = await tx<{ role: string }[]>`
    select role from retainer_agent_trust('cli', ${cli.userId}::uuid, ${cli.loginId})`;
  return trust?.role === 'admin' || trust?.role === requiredRole;
}

/**
 * A decision the person makes through the CLI: a trusted login, or an open
 * window. The caller must take the decision's own locks before these.
 */
export async function recheckElevation(
  tx: Tx,
  cli: CliDecision | undefined,
  requiredRole: 'admin' | 'editor',
  notice?: ActionNotice | false,
): Promise<void> {
  if (cli && !cli.windowId && (await cliTrusted(tx, cli, requiredRole))) return;
  return recheckWindow(tx, cli, requiredRole, notice);
}

/** For decisions trust does not cover yet: only an open window allows them. */
export async function recheckWindow(
  tx: Tx,
  cli: CliDecision | undefined,
  requiredRole: 'admin' | 'editor',
  notice?: ActionNotice | false,
): Promise<void> {
  if (cli?.windowId && notice !== false) {
    await recordUnattended(tx, cli, requiredRole, notice);
    validateAtCommit(tx, async () => {
      if (!(await hasElevation(tx, cli, requiredRole))) throw elevationRequired();
    });
    return;
  }
  if (!cli) return;
  if (!(await hasElevation(tx, cli, requiredRole))) throw elevationRequired();
  await keepWindowOpen(tx, cli);
}

/** Using a window moves its end to an hour from now, up to its limit (agent-trust spec 8). */
async function keepWindowOpen(tx: Tx, cli: CliDecision) {
  // Unattended work has its fixed end.
  if (cli.windowId) return;
  const [scope] = await tx<{ id: string }[]>`select current_setting('app.workspace_id') as id`;
  // Decisions share the window's row until they commit, so none could move it before then.
  if (scope)
    followCommit(
      tx,
      scope.id,
      (after) => after`select retainer_cli_window_used(${cli.loginId}::uuid,
        ${cli.elevationId ?? null}::uuid)`,
    );
}

/** Whether the CLI may decide this now, by trust or by an open window. */
export async function canDecide(tx: Tx, cli: CliDecision, requiredRole: 'admin' | 'editor') {
  return (await cliTrusted(tx, cli, requiredRole)) || hasElevation(tx, cli, requiredRole);
}

async function hasElevation(tx: Tx, cli: CliDecision, requiredRole: 'admin' | 'editor') {
  const [row] = await tx<{ allowed: boolean }[]>`
    select retainer_cli_elevation(${cli.userId}::uuid, ${cli.loginId}::uuid,
      ${cli.windowId ?? cli.elevationId ?? null}::uuid, ${requiredRole}) as allowed`;
  return row?.allowed === true;
}

function elevationRequired() {
  return new AppError(
    403,
    'elevation_required',
    "This is your person's decision. Ask them to elevate in this workspace.",
  );
}

/** Decisions made on the person’s behalf must keep their elevation through commit. */
export async function recheckCliDecisionWrite(
  tx: Tx,
  workspaceId: string,
  cli: CliDecision | undefined,
  requiredRole: 'admin' | 'editor' = 'editor',
  notice?: ActionNotice | false,
) {
  if (!cli) return;
  await lockMemberShared(tx, workspaceId, cli.userId);
  if (!cli.windowId && (await cliTrusted(tx, cli, requiredRole))) return;
  const [approval] = await tx<{ deadline: string | null }[]>`
    select retainer_cli_elevation_deadline(${cli.userId}::uuid, ${cli.loginId}::uuid,
      ${cli.windowId ?? cli.elevationId ?? null}::uuid, ${requiredRole})::text as deadline`;
  const deadline = approval?.deadline;
  if (!deadline) throw elevationRequired();
  if (notice !== false) await recordUnattended(tx, cli, requiredRole, notice);
  await keepWindowOpen(tx, cli);
  validateAtCommit(tx, async () => {
    const [current] = await tx<{ allowed: boolean }[]>`
      select clock_timestamp() < ${deadline}::timestamptz and exists(
        select 1 from retainer_cli_access(${cli.userId}::uuid, 'retainer-cli', ${cli.loginId}::uuid, ${workspaceId}::uuid)
        where role in ('admin', ${requiredRole})
      ) as allowed`;
    if (!current?.allowed) throw elevationRequired();
  });
}

/** Advisory-lock class for CLI login fences. */
const CLI_LOGIN_LOCK_CLASS = 0x524f; // "RO"

/** Fences normal CLI writes with logout, without requiring an approval row. */
export async function lockCliLoginFence(tx: Tx, loginId: string, shared = true) {
  if (shared)
    await tx`select pg_advisory_xact_lock_shared(${CLI_LOGIN_LOCK_CLASS}::int4, hashtext(${loginId}))`;
  else await tx`select pg_advisory_xact_lock(${CLI_LOGIN_LOCK_CLASS}::int4, hashtext(${loginId}))`;
}

/** An ordinary agent write needs a live login and the required workspace role. */
export async function recheckCliDataWrite(
  tx: Tx,
  workspaceId: string,
  cli: CliIdentity | undefined,
  requiredRole: 'admin' | 'editor' = 'editor',
  notice?: ActionNotice | false,
) {
  if (!cli) return;
  // An explicitly unattended request still records its notice atomically.
  if (cli.windowId) return recheckCliDecisionWrite(tx, workspaceId, cli, requiredRole, notice);
  await lockWhatsAppAuthorization(tx, workspaceId, cli.userId);
  await lockMemberShared(tx, workspaceId, cli.userId);
  await lockCliLoginFence(tx, cli.loginId);
  const check = async () => {
    const role = await currentCliRole(tx, workspaceId, cli);
    if (role !== 'admin' && role !== requiredRole)
      throw forbidden('The CLI login no longer has write access to this workspace.');
  };
  await check();
  validateAtCommit(tx, check);
}
