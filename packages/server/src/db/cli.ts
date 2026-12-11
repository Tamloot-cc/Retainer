import { AppError } from '../errors.js';
import { lockMemberShared, type Tx, validateAtCommit } from './tx.js';

export const CLI_CLIENT_ID = 'retainer-cli';
export const CLI_LOGIN_CLAIM = 'cli_login';
export const CLI_VIA = 'Retainer CLI';
export const CLI_REDIRECT = 'http://127.0.0.1/callback';

export const CLI_UNATTENDED_VIA = 'Retainer CLI, unattended';
export type ActionNotice = {
  kind: string;
  detail?: string;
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
async function recordUnattended(
  tx: Tx,
  cli: CliIdentity,
  role: 'admin' | 'editor',
  notice?: ActionNotice,
  checkAtCommit = true,
) {
  if (!cli.windowId) return;
  const content = notice ?? cli.notice;
  if (!content) throw new Error('An unattended mutation requires a notice.');
  const [row] = await tx<
    { allowed: boolean }[]
  >`select retainer_cli_notice(${cli.userId},${cli.loginId},${cli.windowId},${role},${content.kind},${content.detail ?? content.kind},${content.undo ?? "This can't be undone."},${content.urgent ?? false},${content.workspacePath ?? null}) as allowed`;
  if (!row?.allowed) throw elevationRequired();
  if (checkAtCommit)
    validateAtCommit(tx, async () => {
      if (!(await hasElevation(tx, cli, role))) throw elevationRequired();
    });
}
export async function redeemCliAction(
  tx: Tx,
  cli: (CliIdentity & { approvalId?: string }) | undefined,
  operation: string,
  resource: string,
  role: 'admin' | 'editor',
  changed = true,
) {
  if (!cli) return;
  if (cli.approvalId || !cli.windowId) {
    const [row] = await tx<
      { allowed: boolean }[]
    >`select retainer_cli_redeem(${cli.userId},${cli.loginId},${cli.approvalId ?? null},${operation},${resource},${role}) as allowed`;
    if (!row?.allowed)
      throw new AppError(409, 'approval_invalid', 'Ask for confirmation of this exact action.');
  }
  if (cli.windowId) {
    if (!changed) return recheckElevation(tx, cli, role, false);
    const enabled = operation === 'enable extension';
    return recordUnattended(tx, cli, role, {
      kind: enabled
        ? 'Enabled extension'
        : operation === 'archive routine'
          ? 'Archived routine'
          : 'Archived job plan',
      detail: `${operation}: ${resource}`,
      urgent: true,
      ...(enabled
        ? {
            undo: `retainer extension disable ${resource}`,
            workspacePath: `extensions/${resource}`,
          }
        : {}),
    });
  }
}

export type CliDecision = CliIdentity & { elevationId?: string };

/** The caller must take the decision's own locks before taking this lock. */
export async function recheckElevation(
  tx: Tx,
  cli: CliDecision | undefined,
  requiredRole: 'admin' | 'editor',
  notice?: ActionNotice | false,
): Promise<void> {
  if (cli?.windowId && notice !== false) return recordUnattended(tx, cli, requiredRole, notice);
  if (cli && !(await hasElevation(tx, cli, requiredRole))) throw elevationRequired();
}

export async function hasElevation(tx: Tx, cli: CliDecision, requiredRole: 'admin' | 'editor') {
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

/** Ordinary CLI writes keep agent attribution and recheck membership after domain locks. */
export async function recheckCliDataWrite(
  tx: Tx,
  workspaceId: string,
  cli: CliDecision | undefined,
  requiredRole: 'admin' | 'editor' = 'editor',
  notice?: ActionNotice | false,
) {
  if (!cli) return;
  await lockMemberShared(tx, workspaceId, cli.userId);
  const [approval] = await tx<{ deadline: string | null }[]>`
    select retainer_cli_elevation_deadline(${cli.userId}::uuid, ${cli.loginId}::uuid,
      ${cli.windowId ?? cli.elevationId ?? null}::uuid, ${requiredRole})::text as deadline`;
  const deadline = approval?.deadline;
  if (!deadline) throw elevationRequired();
  if (notice !== false) await recordUnattended(tx, cli, requiredRole, notice, false);
  validateAtCommit(tx, async () => {
    const [current] = await tx<{ allowed: boolean }[]>`
      select clock_timestamp() < ${deadline}::timestamptz and exists(
        select 1 from retainer_cli_access(${cli.userId}::uuid, 'retainer-cli', ${cli.loginId}::uuid, ${workspaceId}::uuid)
        where role in ('admin', ${requiredRole})
      ) as allowed`;
    if (!current?.allowed) throw elevationRequired();
  });
}
