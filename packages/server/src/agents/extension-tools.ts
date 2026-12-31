import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import {
  type AgentCapabilities,
  type AgentCodeTool,
  type AgentDefinition,
  type AgentExtensionTool,
  RESEND_INBOX_REGISTRATION_ID,
} from '@retainer/shared';
import {
  type JobAccountBinding,
  type JobGrantCeiling,
  sameJobAccount,
} from '../assignment-runtime/types.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { type ExtensionQueue, validateInput } from '../extension-runtime/queue.js';
import { type InstalledTool, installedTools } from '../extensions/tools.js';
import { type OutsideService, queueService } from './mail.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from './tool-contracts.js';

/**
 * Installed extension tools as an agent's own (agents-rebuild-step-2 §4). A
 * definition names each one with its account. The account is found again at
 * every claim, so a reconnect needs no new version.
 */

/** A listed tool as it stands now. */
export type ListedTool = {
  name: string;
  codeOnly: boolean;
  tool: InstalledTool;
  /** Null while nobody can use the account it is on. */
  account: JobAccountBinding | null;
  /** The assignment has another account of this extension now than the code was saved with. */
  moved?: true;
  /** Whose account it is, for a tool on a member's account. */
  owner: string | null;
};

type Connection = {
  id: string;
  installation_id: string;
  generation: number;
  owner_id: string;
  owner: string | null;
  live: boolean;
};

const key = (tool: AgentExtensionTool) =>
  JSON.stringify([
    tool.installationId,
    tool.name,
    tool.connectionId ?? null,
    tool.codeOnly === true,
  ]);

/** Email goes through `channels.email`, so that its ownership and limits always hold. */
const isMail = (tool: InstalledTool) =>
  tool.registrationId === gmailRegistrationId ||
  tool.registrationId === RESEND_INBOX_REGISTRATION_ID;

const refused = (message: string, details?: Record<string, unknown>) =>
  new AppError(422, 'invalid_input', message, details);

export class ExtensionTools {
  readonly service: OutsideService;

  constructor(
    sql: Sql,
    private readonly catalog: RuntimeCatalog,
    queue: ExtensionQueue,
    wake?: () => Promise<void>,
  ) {
    this.service = queueService(sql, catalog, queue, wake);
  }

  private connections(tx: Tx, workspaceId: string, ids: string[]) {
    // The named connection says whose it is and where. Its owner's current one is used.
    return tx<(Connection & { named: string })[]>`
      select named.id as named,c.id,c.installation_id,c.generation,c.owner_id,u.name as owner,
        c.state='active' and c.health<>'needs_reconnect' as live
      from extension_connections named join lateral (
        select * from extension_connections o where o.workspace_id=named.workspace_id
          and o.installation_id=named.installation_id and o.owner_id=named.owner_id
        order by o.state='active' desc,o.id=named.id desc,o.created_at desc limit 1) c on true
      left join retainer_workspace_members() u on u.user_id::text=c.owner_id
      where named.workspace_id=${workspaceId} and named.id=any(${ids}::uuid[])`;
  }

  /** The tools a definition lists that are installed now, with the account each runs on. */
  async listed(tx: Tx, workspaceId: string, definition: AgentDefinition): Promise<ListedTool[]> {
    const entries = definition.extensionTools ?? [];
    if (!entries.length) return [];
    const installed = await installedTools(tx, this.catalog);
    const connections = await this.connections(
      tx,
      workspaceId,
      entries.flatMap(({ connectionId }) => connectionId ?? []),
    );
    return entries.flatMap((entry): ListedTool[] => {
      const tool = installed.find(
        (item) => item.installationId === entry.installationId && item.name === entry.name,
      );
      if (!tool || isMail(tool)) return [];
      const connection = connections.find(({ named }) => named === entry.connectionId);
      const usable =
        jobToolReady(tool) && (tool.connection === 'workspace' || connection?.live === true);
      return [
        {
          name: entry.name,
          codeOnly: entry.codeOnly === true,
          tool,
          account: usable
            ? jobToolBinding(
                tool,
                tool.connection === 'member' ? connection : undefined,
                connection?.owner_id,
              )
            : null,
          owner: connection?.owner ?? null,
        },
      ];
    });
  }

  /**
   * The tools a call's own version lists, on what the assignment is bound to
   * now. A later version may have put another member's account under the same
   * name, and code never reaches an account it was not saved with.
   */
  async boundTo(
    tx: Tx,
    workspaceId: string,
    definition: AgentDefinition,
    accounts: readonly JobAccountBinding[],
  ): Promise<ListedTool[]> {
    return (await this.listed(tx, workspaceId, definition)).map((listed) => {
      const { account } = listed;
      const now = account && accounts.find((o) => o.registrationId === account.registrationId);
      if (!now) return listed;
      return sameJobAccount(account, now)
        ? { ...listed, account: now }
        : { ...listed, account: null, moved: true };
    });
  }

  /** What a claim binds: a lost account fails its own calls and leaves the assignment running. */
  async bind(tx: Tx, workspaceId: string, definition: AgentDefinition) {
    const listed = await this.listed(tx, workspaceId, definition);
    const accounts = new Map<string, JobAccountBinding>();
    for (const { account } of listed) if (account) accounts.set(account.registrationId, account);
    return {
      accounts: [...accounts.values()],
      tools: listed.map(({ tool }): JobGrantCeiling['tools'][number] => jobToolGrant(tool)),
      optionalAccounts: [...new Set(listed.map(({ tool }) => tool.registrationId))],
    };
  }

  /**
   * Checks the tools a member saves. A tool on a member's account can be added
   * only by its owner; one the live version already has may stay as it is. With `codeOnly` the
   * code is what limits the account, so only the owner changes that too.
   */
  async check(
    tx: Tx,
    workspaceId: string,
    userId: string,
    definition: AgentDefinition,
    live: AgentDefinition | null,
  ) {
    const entries = definition.extensionTools ?? [];
    if (!entries.length) return;
    const kept = new Set((live?.extensionTools ?? []).map(key));
    const installed = await installedTools(tx, this.catalog);
    const connections = await this.connections(
      tx,
      workspaceId,
      entries.flatMap(({ connectionId }) => connectionId ?? []),
    );
    for (const entry of entries) {
      const at = { installationId: entry.installationId, name: entry.name };
      const tool = installed.find(
        (item) => item.installationId === entry.installationId && item.name === entry.name,
      );
      if (tool && isMail(tool))
        throw refused(
          `${entry.name} sends email, which goes through channels.email. Take it out of extensionTools and use email_send or email_reply.`,
          at,
        );
      const connection = connections.find(({ named }) => named === entry.connectionId);
      const theirs = !!connection && connection.owner_id !== userId;
      if (kept.has(key(entry))) {
        if (theirs && entry.codeOnly && definition.code !== live?.code)
          throw new AppError(
            403,
            'not_your_account',
            `The code decides what ${entry.name} does on ${connection.owner ?? 'another member'}’s account, so only they can change it. Ask them to save this version, or take ${entry.name} out of extensionTools.`,
            at,
          );
        continue;
      }
      if (!tool)
        throw refused(
          `There is no installed tool ${entry.name} in that installation. Read the capabilities for the ones you can list.`,
          at,
        );
      if (tool.status === 'conflict')
        throw refused(`Two installed extensions have a tool named ${entry.name}.`, at);
      if (tool.connection === 'workspace') {
        if (entry.connectionId)
          throw refused(
            `${entry.name} runs on the workspace’s account: leave connectionId out.`,
            at,
          );
        continue;
      }
      if (!connection || connection.installation_id !== entry.installationId)
        throw refused(
          `${entry.name} runs on a member’s account: name your connection in connectionId.`,
          at,
        );
      if (theirs)
        throw new AppError(
          403,
          'not_your_account',
          `That is ${connection.owner ?? 'another member'}’s account. Only they can add or change a tool that uses it.`,
          at,
        );
    }
  }

  /** Every tool this member could list, with the account it would run on. */
  async capabilities(
    tx: Tx,
    workspaceId: string,
    userId: string | null,
  ): Promise<AgentCapabilities['extensionTools']> {
    const installed = (await installedTools(tx, this.catalog)).filter((tool) => !isMail(tool));
    const mine = userId
      ? await tx<{ id: string; installation_id: string; live: boolean; owner: string | null }[]>`
          select c.id,c.installation_id,c.health<>'needs_reconnect' as live,u.name as owner
          from extension_connections c left join retainer_workspace_members() u on u.user_id::text=c.owner_id
          where c.workspace_id=${workspaceId} and c.owner_id=${userId} and c.state='active'`
      : [];
    return installed.map((tool) => {
      const member = tool.connection === 'member';
      const connection = member
        ? mine.find((row) => row.installation_id === tool.installationId)
        : undefined;
      return {
        installationId: tool.installationId,
        connectionId: connection?.id ?? null,
        account: connection?.owner ?? null,
        extension: tool.extension,
        name: tool.name,
        description: tool.description,
        effect: tool.effect,
        inputSchema: tool.inputSchema as Record<string, unknown>,
        outputSchema: tool.outputSchema as Record<string, unknown>,
        unavailable: member
          ? !connection
            ? `Connect your ${tool.extension} account first.`
            : connection.live
              ? null
              : `Reconnect your ${tool.extension} account.`
          : jobToolReady(tool)
            ? null
            : tool.status === 'conflict'
              ? 'Two installed extensions have a tool with this name.'
              : `${tool.extension} is not connected in this workspace.`,
      };
    });
  }
}

/** Refuses an input its tool does not take, before anything is reserved. */
export const checkToolInput = (tool: InstalledTool, input: unknown) =>
  validateInput(tool.inputSchema as Parameters<typeof validateInput>[0], input);

export const codeToolOf = ({ name, tool }: ListedTool): AgentCodeTool => ({
  name,
  effect: tool.effect,
  inputSchema: tool.inputSchema as Record<string, unknown>,
  outputSchema: tool.outputSchema,
});
