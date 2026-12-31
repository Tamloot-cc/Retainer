import { parseArgs } from 'node:util';
import { createApiKey, listApiKeys, parseActor, parseScopes, revokeApiKey } from '../auth/keys.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { listOrganizations } from '../db/organizations.js';
import { getWorkspace, listWorkspaces } from '../db/workspaces.js';
import { AppError } from '../errors.js';
import { connectionMeasures } from '../extensions/measures.js';
import { describeContents, purgeJobPlan } from '../jobs/purge.js';
import { dailyUsage } from '../model/usage.js';
import { TEMPLATE_NAMES } from '../templates/index.js';
import type { WhatsAppProvider } from '../voice-agent-runtime/whatsapp-provider.js';
import { purgeAfter, purgeDeletedWorkspaces, restoreWorkspace } from '../workspaces/deletion.js';
import {
  createOrganization,
  moveWorkspace,
  setOrganizationLimits,
  setOrganizationMember,
  setWorkspaceMember,
} from '../workspaces/organizations.js';
import { createWorkspace } from '../workspaces/workspaces.js';
import {
  assignCustomerNumber,
  listCustomerNumbers,
  setCustomerNumberWhatsApp,
  unassignCustomerNumber,
} from './customer-numbers.js';
import { pauseForIncident } from './job-plan.js';
import { releaseDeletedRecord } from './records.js';
import { changeWhatsAppTemplate, listWhatsAppTemplates } from './whatsapp-templates.js';

export const USAGE = `Usage: retainer-ops <command>

Workspaces
  retainer-ops workspace create --name <name> [--slug <slug>] [--template <template>] [--org <id|name>]
  retainer-ops workspace list
  retainer-ops workspace move <slug|id> --org <id|name>
  retainer-ops workspace restore <slug|id>     Undo a deletion within its 7 days
  retainer-ops workspace purge                 Remove workspaces deleted over 7 days ago now

Organizations and people (accounts mode)
  retainer-ops org create --name <name>
  retainer-ops org list
  retainer-ops org limit --org <id|name> [--workspaces <n|none>] [--members <n|none>]
  retainer-ops member add --org <id|name> --email <email> --role <owner|admin|member>
  retainer-ops member add --workspace <slug|id> --email <email> --role <viewer|editor|admin>

  retainer-ops user passkeys clear <email>  Clear passkeys when the person has lost access
  retainer-ops platform-admin grant --user-id <id>
  retainer-ops platform-admin revoke --user-id <id>

API keys
  retainer-ops key create --workspace <slug|id> --name <name> --actor <type:id> --scopes <list>
  retainer-ops key list --workspace <slug|id>
  retainer-ops key revoke <key-id>

Records
  retainer-ops record release <record-id> --workspace <slug|id>
                                           Free a deleted record's unique values, such as its email

Jobs
  retainer-ops job-plan pause <plan-id> --workspace <slug|id> --confirm-workspace <id> --reason <text>
  retainer-ops job-plan purge <plan-id> --workspace <slug|id> --confirm-workspace <id>
                                           Remove an archived or never-approved plan for good,
                                           with its versions, drafts, triggers and jobs


Customer phone numbers (set up the number and webhook in Twilio first)
  retainer-ops number assign <+E.164> --provider-id <PN…> --workspace <slug|id> [--agent <id>] --confirm-workspace <id>
  retainer-ops number list
  retainer-ops number unassign <+E.164>
  retainer-ops number whatsapp <+E.164> --on|--off   After Twilio and Meta approve the number as a WhatsApp sender

WhatsApp templates
  retainer-ops whatsapp template add <HX…> --workspace <slug|id>
  retainer-ops whatsapp template remove <HX…> --workspace <slug|id>
  retainer-ops whatsapp template list [--workspace <slug|id>]

Model calls
  retainer-ops model usage [--days <n>]        Tokens per day across workspaces (default 30 days)

Extensions
  retainer-ops extension connections [--days <n>]
                                           New member connections by method, time to connect,
                                           reconnects and access left behind (30 days, at most)

Options
  --json    Print machine-readable JSON
  --help    Show this help

Templates: ${TEMPLATE_NAMES.join(', ')}
Actor types: user, integration, agent, system   Scopes: read, write, schema:write, admin
The CLI connects to DATABASE_URL directly; there is no admin HTTP API.`;

export type CliIo = {
  /** A connection as the migration role (operator operations). */
  sql: Sql;
  out: (line: string) => void;
  err: (line: string) => void;
  hosted?: boolean;
  whatsappTemplates?: Pick<WhatsAppProvider, 'lookup'>;
  accountsMode?: boolean;
  mailOrigin?: string;
};

async function changePlatformGrant(sql: Sql, userId: string, grant: boolean) {
  return sql.begin(async (tx) => {
    // Serialize operator changes, including the first grant when no grant row exists.
    const [user] = await tx`select id from users where id = ${userId} for update`;
    if (!user) throw new AppError(404, 'not_found', 'user not found');
    const [period] = grant
      ? await tx<{ id: string }[]>`insert into platform_admin_grants (user_id) values (${userId})
          on conflict (user_id) where revoked_at is null do nothing returning id`
      : await tx<{ id: string }[]>`update platform_admin_grants set revoked_at = clock_timestamp()
          where user_id = ${userId} and revoked_at is null returning id`;
    if (!period) return null;
    await tx`insert into platform_admin_audit (action, user_id, grant_id, operator)
      values (${grant ? 'grant' : 'revoke'}, ${userId}, ${period.id}, session_user)`;
    return period.id;
  });
}

function required(value: string | undefined, flag: string): string {
  if (!value) throw new AppError(400, 'invalid_request', `missing --${flag}`);
  return value;
}

/**
 * Runs an operator command (ARCHITECTURE.md 7.1). Returns the exit code;
 * never calls process.exit, so tests can drive it in-process.
 */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    io.err((error as Error).message);
    io.err(USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  const [group, command, ...rest] = positionals;
  const print = (human: string, data: unknown) =>
    io.out(values.json ? JSON.stringify(data, null, 2) : human);

  if (values.help || !group) {
    io.out(USAGE);
    return values.help ? 0 : 2;
  }

  try {
    switch (`${group} ${command ?? ''}`) {
      case 'platform-admin grant':
      case 'platform-admin revoke': {
        const userId = required(values['user-id'], 'user-id');
        if (!isUuid(userId) || rest.length)
          throw new AppError(400, 'invalid_request', 'send one account ID with --user-id');
        const grantId = await changePlatformGrant(io.sql, userId, command === 'grant');
        print(
          grantId ? `${command} recorded for ${userId}.` : 'Access was already in that state.',
          {
            userId,
            grantId,
            changed: grantId !== null,
          },
        );
        return 0;
      }
      case 'user passkeys': {
        if (rest[0] !== 'clear' || rest.length !== 2)
          throw new AppError(
            400,
            'invalid_request',
            'use retainer-ops user passkeys clear <email>',
          );
        const email = (rest[1] ?? '').trim().toLowerCase();
        const cleared = await io.sql.begin(async (tx) => {
          const [user] = await tx<
            { id: string }[]
          >`select id from users where email = ${email} for update`;
          if (!user) throw new AppError(404, 'not_found', 'user not found');
          await tx`select set_config('app.operator_clear_passkeys', 'true', true)`;
          await tx`delete from passkey_change_authorizations where user_id = ${user.id}`;
          const keys = await tx`delete from passkeys where user_id = ${user.id} returning id`;
          return keys.length;
        });
        print(`Cleared ${cleared} passkey(s) for ${email}.`, { email, cleared });
        return 0;
      }
      case 'workspace create': {
        const workspace = await createWorkspace(io.sql, {
          name: required(values.name, 'name'),
          ...(values.slug ? { slug: values.slug } : {}),
          ...(values.template ? { template: values.template } : {}),
          ...(values.org ? { organization: values.org } : {}),
        });
        const template =
          workspace.templates.map((t) => t.name).join(', ') || 'none (the first agent picks one)';
        print(
          `Created workspace "${workspace.name}"\n  slug: ${workspace.slug}\n  id: ${workspace.id}\n  template: ${template}`,
          workspace,
        );
        return 0;
      }
      case 'workspace list': {
        const workspaces = await listWorkspaces(io.sql);
        print(
          workspaces.length === 0
            ? 'No workspaces.'
            : workspaces
                .map(
                  (w) =>
                    `${w.slug}\t${w.id}\t${w.name}\t${w.templates.map((t) => t.name).join(',') || '-'}` +
                    (w.deletionScheduledAt
                      ? `\tdeleted, removed for good after ${purgeAfter(new Date(w.deletionScheduledAt)).toISOString()}`
                      : ''),
                )
                .join('\n'),
          workspaces,
        );
        return 0;
      }
      case 'workspace move': {
        const moved = await moveWorkspace(io.sql, {
          workspace: required(rest[0] ?? values.workspace, 'workspace'),
          organization: required(values.org, 'org'),
        });
        print(
          `Moved to "${moved.organization.name}" (${moved.organization.id}).` +
            (moved.removedMembers > 0
              ? ` Removed ${moved.removedMembers} member role(s) from the old organization.`
              : ''),
          moved,
        );
        return 0;
      }
      case 'workspace restore': {
        const workspace = await restoreWorkspace(
          io.sql,
          required(rest[0] ?? values.workspace, 'workspace'),
        );
        print(`Restored workspace "${workspace.name}" (${workspace.slug}).`, workspace);
        return 0;
      }
      case 'workspace purge': {
        const report = await purgeDeletedWorkspaces(io.sql);
        print(
          `Removed ${report.purged} deleted workspace(s) for good.` +
            (report.failed > 0 ? ` ${report.failed} could not be removed; see the log.` : ''),
          report,
        );
        return report.failed > 0 ? 1 : 0;
      }
      case 'org create': {
        const organization = await createOrganization(io.sql, {
          name: required(values.name, 'name'),
        });
        print(
          `Created organization "${organization.name}"\n  id: ${organization.id}\n` +
            'Add its first owner with: retainer-ops member add --org <id> --email <email> --role owner',
          organization,
        );
        return 0;
      }
      case 'org list': {
        const organizations = await listOrganizations(io.sql);
        print(
          organizations
            .map(
              (o) =>
                `${o.id}\t${o.name}\t${o.workspaces} workspace(s)\t${o.members} member(s)` +
                (o.owners === 0 ? '\tno owner' : ''),
            )
            .join('\n') || 'No organizations.',
          organizations,
        );
        return 0;
      }
      case 'org limit': {
        const limits: {
          workspaces?: number | null;
          members?: number | null;
          transcriptionHoursPerMonth?: number | null;
        } = {};
        for (const kind of ['workspaces', 'members'] as const) {
          const value = values[kind];
          if (value !== undefined) limits[kind] = parseLimit(value, kind);
        }
        const hours = values['transcription-hours'];
        if (hours !== undefined)
          limits.transcriptionHoursPerMonth = parseLimit(hours, 'transcription hours');
        if (Object.keys(limits).length === 0) {
          throw new AppError(
            400,
            'invalid_request',
            'give --workspaces, --members, --transcription-hours or several',
          );
        }
        const set = await setOrganizationLimits(io.sql, {
          organization: required(values.org, 'org'),
          limits,
        });
        const limitLine = (kind: 'workspaces' | 'members') =>
          `${kind}: ${set.limits[kind] ?? 'no limit'}`;
        print(
          `Limits of "${set.organization.name}"\n  ${limitLine('workspaces')}\n  ${limitLine('members')}\n  transcription hours a month: ${set.limits.transcriptionHoursPerMonth ?? 'no limit'}`,
          set,
        );
        return 0;
      }
      case 'member add': {
        const email = required(values.email, 'email');
        const role = required(values.role, 'role');
        if (values.workspace) {
          const member = await setWorkspaceMember(io.sql, {
            workspace: values.workspace,
            email,
            role,
          });
          print(`${email} is now ${member.role} in the workspace.`, member);
        } else {
          const member = await setOrganizationMember(io.sql, {
            organization: required(values.org, 'org'),
            email,
            role,
          });
          print(`${email} is now ${member.role} of "${member.organization.name}".`, member);
        }
        return 0;
      }
      case 'key create': {
        const actor = parseActor(required(values.actor, 'actor'));
        if ((io.hosted || io.accountsMode) && actor.type === 'user')
          throw new AppError(400, 'invalid_actor', 'Accounts-mode keys cannot act as a person.');
        const key = await createApiKey(io.sql, {
          workspace: required(values.workspace, 'workspace'),
          name: required(values.name, 'name'),
          actor,
          scopes: parseScopes(required(values.scopes, 'scopes')),
        });
        print(
          [
            `Created key "${key.name}" (${key.id})`,
            `  actor: ${key.actor.type}:${key.actor.id}`,
            `  scopes: ${key.scopes.join(', ')}`,
            '',
            `  ${key.key}`,
            '',
            'Store it now: it is shown once and only its hash is kept.',
          ].join('\n'),
          key,
        );
        return 0;
      }
      case 'key list': {
        const keys = await listApiKeys(io.sql, required(values.workspace, 'workspace'));
        print(
          keys
            .map(
              (k) =>
                `${k.id}\t${k.prefix}…\t${k.name}\t${k.actor.type}:${k.actor.id}\t${k.scopes.join(',')}\t${k.revokedAt ? 'revoked' : 'active'}`,
            )
            .join('\n') || 'No keys.',
          keys,
        );
        return 0;
      }
      case 'key revoke': {
        const id = required(rest[0] ?? values.id, 'id');
        const revoked = await revokeApiKey(io.sql, id);
        print(`Revoked key ${revoked.id}`, revoked);
        return 0;
      }
      case 'record release': {
        if (rest.length > 1)
          throw new AppError(400, 'invalid_request', 'release one record at a time');
        const result = await releaseDeletedRecord(io.sql, {
          workspace: required(values.workspace, 'workspace'),
          record: required(rest[0] ?? values.id, 'id'),
        });
        print(
          result.released.length === 0
            ? 'The record holds no unique values.'
            : `Released ${result.released.map((r) => r.value).join(', ')}.`,
          result,
        );
        return 0;
      }
      case 'job-plan pause': {
        if (rest.length !== 1 || !isUuid(rest[0] ?? ''))
          throw new AppError(400, 'invalid_request', 'Give one plan ID.');
        const workspace = await getWorkspace(io.sql, required(values.workspace, 'workspace'));
        if (workspace.id !== required(values['confirm-workspace'], 'confirm-workspace'))
          throw new AppError(400, 'wrong_workspace', 'Confirm the workspace ID.');
        const reason = required(values.reason?.trim(), 'reason');
        const planId = rest[0] as string;
        const result = await pauseForIncident(io.sql, workspace, planId, reason, io.mailOrigin);
        print(`Plan ${planId} is paused in ${workspace.slug}.`, result);
        return 0;
      }
      case 'job-plan purge': {
        if (rest.length > 1) throw new AppError(400, 'invalid_request', 'purge one plan at a time');
        const result = await purgeJobPlan(io.sql, {
          workspace: required(values.workspace, 'workspace'),
          plan: required(rest[0] ?? values.id, 'id'),
          confirmWorkspace: values['confirm-workspace'],
        });
        const removed = describeContents(result.removed);
        print(
          `Removed job plan ${result.plan.id} from ${result.workspace.slug} for good` +
            (removed ? `, with ${removed}.` : '.'),
          result,
        );
        return 0;
      }
      case 'whatsapp template': {
        const [verb, sid, ...extra] = rest;
        if (verb === 'list' && !sid) {
          const rows = await listWhatsAppTemplates(io.sql, values.workspace);
          print(
            rows
              .map(
                (row) =>
                  `${row.workspace}\t${row.sid}\t${row.id}\t${row.content.name} (${row.content.language}, Utility)`,
              )
              .join('\n') || 'No registered WhatsApp templates.',
            rows,
          );
          return 0;
        }
        if (!sid || extra.length || (verb !== 'add' && verb !== 'remove'))
          throw new AppError(400, 'invalid_request', 'Use whatsapp template add, remove or list.');
        const workspace = required(values.workspace, 'workspace');
        if (verb === 'add' && !io.whatsappTemplates)
          throw new AppError(409, 'whatsapp_unavailable', 'Twilio template lookup is unavailable.');
        const result = await changeWhatsAppTemplate(
          io.sql,
          workspace,
          verb === 'add' && io.whatsappTemplates
            ? { add: sid, provider: io.whatsappTemplates }
            : { remove: sid },
        );
        print(
          result.changed
            ? `${verb === 'add' ? 'Registered' : 'Removed'} ${sid} (${result.template}).`
            : 'Registration was already in that state.',
          result,
        );
        return 0;
      }
      case 'number assign': {
        const assigned = await assignCustomerNumber(io.sql, {
          number: required(rest[0], 'number'),
          workspace: required(values.workspace, 'workspace'),
          ...(values.agent && { agent: values.agent }),
          providerId: required(values['provider-id'], 'provider-id'),
          confirmWorkspace: values['confirm-workspace'],
          hosted: io.hosted,
        });
        print(
          assigned.agent
            ? `Assigned ${assigned.number} to "${assigned.agent.name}" in "${assigned.workspace.name}".`
            : `Assigned ${assigned.number} to "${assigned.workspace.name}". No voice agent answers it yet.`,
          assigned,
        );
        return 0;
      }
      case 'number list': {
        const numbers = await listCustomerNumbers(io.sql);
        print(
          numbers
            .map(
              (row) =>
                `${row.number}\t${row.workspace}\t${row.workspace_id}\t${row.agent_id ?? 'no agent'}${row.whatsapp ? '\twhatsapp' : ''}`,
            )
            .join('\n') || 'No assigned phone numbers.',
          numbers,
        );
        return 0;
      }
      case 'number whatsapp': {
        if (!!values.on === !!values.off) throw new Error('Pass exactly one of --on or --off');
        const result = await setCustomerNumberWhatsApp(
          io.sql,
          required(rest[0], 'number'),
          !!values.on,
        );
        print(
          `${result.number} ${result.whatsapp ? 'takes' : 'no longer takes'} WhatsApp messages and calls.`,
          result,
        );
        return 0;
      }
      case 'number unassign': {
        const result = await unassignCustomerNumber(io.sql, required(rest[0], 'number'));
        print(
          result.unassigned
            ? `Unassigned ${result.number}.`
            : `${result.number} has no assignment.`,
          result,
        );
        return 0;
      }
      case 'model usage': {
        const days = parseDays(values.days);
        const rows = await dailyUsage(io.sql, days);
        print(
          rows.length === 0
            ? 'No model calls in this period.'
            : [
                'day\tkind\trequests\tinput\toutput\tcache read\tcache write',
                ...rows.map(
                  (r) =>
                    `${r.day}\t${r.kind}\t${r.requests}\t${r.inputTokens}\t${r.outputTokens}\t${r.cacheReadTokens}\t${r.cacheWriteTokens}`,
                ),
              ].join('\n'),
          rows,
        );
        return 0;
      }
      case 'extension connections': {
        // Finished jobs are kept 30 days (worker/changes.ts), and reconnects and
        // connect failures are counted from them.
        const days = parseDays(values.days, 30);
        const rows = await connectionMeasures(io.sql, days);
        print(
          rows.length === 0
            ? 'No member connections in this period.'
            : [
                'registration\toauth\tkey\tmedian connect s\tneeds reconnect\taccess may remain\trelease backlog\tlost backlog\texchange interrupted',
                ...rows.map(
                  (r) =>
                    `${r.registrationId}\t${r.newConnections.oauth}\t${r.newConnections.key}\t${r.connectSeconds.median ?? '-'}\t${r.oauthNeedsReconnect}\t${r.releaseIncomplete}\t${r.connectFailures.release_backlog}\t${r.connectFailures.lost_backlog}\t${r.connectFailures.exchange_interrupted}`,
                ),
              ].join('\n'),
          rows,
        );
        return 0;
      }
      default:
        io.err(`Unknown command: retainer ${positionals.join(' ')}`);
        io.err(USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof AppError) {
      io.err(`Error: ${error.message}`);
      if (error.details?.templates)
        io.err(`Templates: ${(error.details.templates as string[]).join(', ')}`);
      return 1;
    }
    if (error instanceof Error && error.name === 'SchemaValidationError') {
      io.err(`Error: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** A quota from the command line: a whole number, or `none` for no limit. */
/** `--days`: 30 by default, a whole number from 1 to `max`. */
function parseDays(value: string | undefined, max = 366): number {
  const days = value === undefined ? 30 : Number(value);
  if (!Number.isInteger(days) || days < 1 || days > max)
    throw new AppError(400, 'invalid_request', `--days must be a whole number from 1 to ${max}`);
  return days;
}
function parseLimit(value: string, kind: string): number | null {
  if (value === 'none') return null;
  if (!/^\d+$/.test(value)) {
    throw new AppError(400, 'invalid_request', `--${kind} must be a whole number or none`);
  }
  return Number(value);
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      slug: { type: 'string' },
      template: { type: 'string' },
      workspace: { type: 'string' },
      agent: { type: 'string' },
      'provider-id': { type: 'string' },
      'confirm-workspace': { type: 'string' },
      org: { type: 'string' },
      email: { type: 'string' },
      role: { type: 'string' },
      actor: { type: 'string' },
      reason: { type: 'string' },
      scopes: { type: 'string' },
      id: { type: 'string' },
      'user-id': { type: 'string' },
      workspaces: { type: 'string' },
      members: { type: 'string' },
      'transcription-hours': { type: 'string' },
      days: { type: 'string' },
      json: { type: 'boolean' },
      on: { type: 'boolean' },
      off: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}
