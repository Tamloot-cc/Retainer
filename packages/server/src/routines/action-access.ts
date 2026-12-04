import type { ToolContract } from '@retainer/shared';
import type { Caller } from '../caller.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import {
  calendarOwnerTool,
  installedTools,
  sameContract,
  toolContract,
} from '../extensions/tools.js';
import { recheckBrowserWrite } from '../memory/profiles.js';
import { type CalendarOwner, ownerConnection } from './calendar-owner.js';
import type { RoutineConfig } from './capabilities.js';

/** Revalidate an interactive action after taking its domain locks. */
export async function checkActionWrite(tx: Tx, caller: Caller) {
  if (caller.cli) return recheckCliDataWrite(tx, caller.workspaceId, caller.cli);
  await recheckBrowserWrite(tx, caller);
}

export async function checkActionConnections(
  tx: Tx,
  caller: Caller,
  config: RoutineConfig,
  contracts: Record<string, ToolContract>,
  accountOwner?: CalendarOwner | null,
) {
  if (!Object.keys(contracts).length) return;
  // Membership removal takes this lock before disconnecting member tools.
  if (caller.userId) await recheckBrowserWrite(tx, caller);
  const installed = config.catalog ? await installedTools(tx, config.catalog) : [];
  for (const [name, contract] of Object.entries(contracts)) {
    const tool = installed.find((entry) => entry.name === name);
    if (!tool || tool.status === 'conflict' || !sameContract(contract, toolContract(tool)))
      throw new AppError(
        409,
        'tool_changed',
        `The approved tool "${name}" is unavailable or changed.`,
      );
    if (caller.staff && tool.connection === 'member')
      throw new AppError(
        409,
        'tool_not_connected',
        `The tool "${name}" needs a personal connection.`,
      );
    if (calendarOwnerTool(tool)) {
      if (!(await ownerConnection(tx, caller.workspaceId, tool.installationId, accountOwner)))
        throw new AppError(
          409,
          'account_owner_unavailable',
          'The approved Calendar account is disconnected or changed.',
        );
    } else if (tool.connection === 'member') {
      const reviewer = caller.userId;
      if (!reviewer || caller.cli)
        throw forbidden('Open the review link in Retainer to use a member’s connected account');
      const [connection] = await tx`
        select id from extension_connections where installation_id=${tool.installationId}
        and owner_id=${reviewer} and state='active' for share`;
      if (!connection)
        throw new AppError(409, 'tool_not_connected', `Connect your account to use "${name}".`);
    } else if (tool.status !== 'ready') {
      throw new AppError(409, 'tool_not_connected', `The tool "${name}" is not connected.`);
    }
  }
}
