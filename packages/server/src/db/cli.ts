import { AppError } from '../errors.js';
import { lockMemberShared, type Tx, validateAtCommit } from './tx.js';

export const CLI_CLIENT_ID = 'retainer-cli';
export const CLI_LOGIN_CLAIM = 'cli_login';
export const CLI_VIA = 'Retainer CLI';
export const CLI_REDIRECT = 'http://127.0.0.1/callback';

export type CliIdentity = { loginId: string; userId: string };
export async function redeemCliAction(
  tx: Tx,
  cli: (CliIdentity & { approvalId?: string }) | undefined,
  operation: string,
  resource: string,
  role: 'admin' | 'editor',
) {
  if (!cli) return;
  const [row] = await tx<
    { allowed: boolean }[]
  >`select retainer_cli_redeem(${cli.userId},${cli.loginId},${cli.approvalId ?? null},${operation},${resource},${role}) as allowed`;
  if (!row?.allowed)
    throw new AppError(409, 'approval_invalid', 'Ask for confirmation of this exact action.');
}

export type CliDecision = CliIdentity & { elevationId?: string };

/** The caller must take the decision's own locks before taking this lock. */
export async function recheckElevation(
  tx: Tx,
  cli: CliDecision | undefined,
  requiredRole: 'admin' | 'editor',
): Promise<void> {
  if (cli && !(await hasElevation(tx, cli, requiredRole))) throw elevationRequired();
}

export async function hasElevation(tx: Tx, cli: CliDecision, requiredRole: 'admin' | 'editor') {
  const [row] = await tx<{ allowed: boolean }[]>`
    select retainer_cli_elevation(${cli.userId}::uuid, ${cli.loginId}::uuid,
      ${cli.elevationId ?? null}::uuid, ${requiredRole}) as allowed`;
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
) {
  if (!cli) return;
  await lockMemberShared(tx, workspaceId, cli.userId);
  const [approval] = await tx<{ deadline: string | null }[]>`
    select retainer_cli_elevation_deadline(${cli.userId}::uuid, ${cli.loginId}::uuid,
      ${cli.elevationId ?? null}::uuid, ${requiredRole})::text as deadline`;
  const deadline = approval?.deadline;
  if (!deadline) throw elevationRequired();
  validateAtCommit(tx, async () => {
    const [current] = await tx<{ allowed: boolean }[]>`
      select clock_timestamp() < ${deadline}::timestamptz and exists(
        select 1 from retainer_cli_access(${cli.userId}::uuid, 'retainer-cli', ${cli.loginId}::uuid, ${workspaceId}::uuid)
        where role in ('admin', ${requiredRole})
      ) as allowed`;
    if (!current?.allowed) throw elevationRequired();
  });
}
