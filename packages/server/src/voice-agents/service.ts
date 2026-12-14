import { randomBytes } from 'node:crypto';
import type { Actor, CustomerModel, VoiceAgentDefinition } from '@retainer/shared';
import { type Caller, canApproveDestructive } from '../caller.js';
import type { VerifyCustomerChallenge } from '../config.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { admitStaff } from '../db/platform-admin.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { calendarOwnerTool, installedTools, sameContract } from '../extensions/tools.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import {
  blockInboundTrigger,
  type InboundTrigger,
  inboundLineProblem,
} from '../job-runtime/inbound-calls.js';
import { whatsappLines } from '../job-runtime/whatsapp.js';
import { customerActionOutcome } from '../memory/event-links.js';
import { lockPerson, recheckBrowserWrite } from '../memory/profiles.js';
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { requireVoiceImpact, type VoiceEditTarget } from './automation-impact.js';
import { type CalendarOwner, calendarOwnerConnection } from './calendar-owner.js';
import { type CustomerContracts, checkDefinition, requireDefinition } from './definition.js';

/** A provider refusal: `retry` when it was only a rate limit, so the stored reply may be sent again. */
export class CustomerSendRefused extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
    /** The provider's numeric code, when it gave one. */
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Sends one WhatsApp text. Throws CustomerSendRefused when the provider definitely refused it. */
export type CustomerMessageSender = (message: {
  from: string;
  to: string;
  body: string;
}) => Promise<void>;

/** Hands one message or close job to the agent runtime, answered at once. */
export type CustomerLineDriver = {
  deliverCustomer(job: { conversationId: string; admission: string }): Promise<void>;
};

/** The text runtime's model for previews and messages. */
/**
 * Runs one typed preview turn on the agent runtime (voice agents spec §8)
 * and returns its result, or why it could not.
 */
export type CustomerPreviewRunner = (job: {
  conversationId: string;
  admission: string;
  text: string;
}) => Promise<{ ok: true; result: object } | { ok: false; reason: 'unavailable' | 'failed' }>;

export const CUSTOMER_TEXT_MODEL = { provider: 'anthropic', model: 'claude-sonnet-5-5' };

export type AgentRow = {
  id: string;
  name: string;
  active_version_id: string | null;
  pause_reason: string | null;
};
export type CustomerAuthority = {
  tools: CustomerContracts;
  owners: Record<string, CalendarOwner & { installationId: string }>;
};

type CustomerOwner = CustomerAuthority['owners'][string];

/** The pinned calendar account owner's live connection, still the same Google account. */
export function customerOwnerConnection(
  tx: Tx,
  workspace: string,
  owner: CustomerOwner | undefined,
) {
  return owner
    ? calendarOwnerConnection(tx, workspace, owner.installationId, owner.id, owner.sourceAccountId)
    : Promise.resolve(undefined);
}

/** Places and ends calls at the provider. `place` throws CustomerSendRefused on a definite refusal. */
export type CustomerDialer = {
  place(call: {
    from: string;
    to: string;
    /** The voice runtime's stream, with the conversation and its one-use admission. */
    stream: { url: string; id: string; admission: string };
    callbacks: { status: string; detection?: string };
    ringSeconds: number;
    maxSeconds: number;
  }): Promise<{ callSid: string }>;
  end(callSid: string): Promise<void>;
};

export type VersionRow = {
  id: string;
  definition: VoiceAgentDefinition;
  contracts: CustomerAuthority;
  published_by: Actor;
};
type ProposalRow = {
  id: string;
  proposed_by: Actor;
  proposed_by_staff: boolean;
  expected_impact: string | null;
  definition: VoiceAgentDefinition;
  base_version_id: string | null;
  published_version_id: string | null;
};
export type VoiceAgentOptions = {
  catalog: RuntimeCatalog;
  accounts: boolean;
  twilio?: { accountSid: string; authToken: string };
  /** Cloudflare Turnstile for public web links; without it, no web links. */
  turnstile?: { siteKey: string } & (
    | { secret: string; verify?: VerifyCustomerChallenge }
    | { verify: VerifyCustomerChallenge; secret?: never }
  );
  voice?: { secret: string; origin: string; model: CustomerModel; voices?: readonly string[] };
  text?: { secret: string; model: CustomerModel; preview?: CustomerPreviewRunner };
  limits?: {
    callMinutes?: number;
    deploymentCallMinutes?: number;
    deploymentReplies?: number;
    simultaneousCalls?: number;
    replies?: number;
    writes?: number;
    creates?: number;
  };
  speechAvailable?: boolean;
  /** How calls an agent places ring, and whether Twilio listens for mailboxes (outbound spec §9). */
  outbound?: { ringSeconds: number; detection: boolean };
  /** Hands WhatsApp message and close jobs to the agent runtime. */
  lineDriver?: CustomerLineDriver | undefined;
  /** Sends WhatsApp replies; defaults to Twilio with the operator's account. */
  lineSender?: CustomerMessageSender | undefined;
  /** Places calls; defaults to Twilio with the operator's account. */
  dialer?: CustomerDialer | undefined;
};

export function requireCustomerWrite(caller: Caller) {
  if (
    caller.run ||
    caller.installation ||
    caller.agent?.task ||
    !caller.scopes.some((scope) => scope === 'write' || scope === 'admin')
  )
    throw forbidden('Voice agents require workspace write access');
}

function requireAdmin(caller: Caller) {
  if (!canApproveDestructive(caller.actor, caller.scopes) || caller.agent)
    throw forbidden('A workspace admin must publish or pause a voice agent');
}

export async function loadAgent(tx: Tx, id: string, lock = false) {
  const [agent] = await tx<AgentRow[]>`select id,name,active_version_id,pause_reason
    from voice_agents where id = ${id} ${lock ? tx`for no key update` : tx``}`;
  if (!agent) throw notFound('voice agent', { id });
  return agent;
}

export async function loadCustomerVersion(tx: Tx, id: string) {
  const [version] = await tx<VersionRow[]>`select id, definition, contracts, published_by
    from voice_agent_versions where id = ${id}`;
  if (!version) throw notFound('voice agent version', { id });
  return version;
}

async function invalidCustomerVersion(
  tx: Tx,
  workspace: string,
  version: VersionRow,
  catalog: RuntimeCatalog,
) {
  for (const owner of Object.values(version.contracts.owners)) {
    if (!(await customerOwnerConnection(tx, workspace, owner))) return 'account_owner_unavailable';
  }
  const schema = await getSchema(tx, workspace);
  const checked = await checkDefinition(tx, schema, version.definition, catalog);
  if (
    Object.entries(version.contracts.tools).some(
      ([name, pinned]) => !sameContract(pinned, checked.contracts[name]),
    )
  )
    return 'tool_changed';
  return checked.problems.length ? 'schema_changed' : null;
}

/** The WhatsApp lines a job may send from, each with its agent's valid published definition. */
export async function availableWhatsAppLines(
  tx: Tx,
  workspace: string,
  catalog: RuntimeCatalog,
  numberId?: string,
) {
  const lines = await whatsappLines(tx, workspace, numberId);
  const checked = await Promise.all(
    lines.map(async (line) => {
      const version = await loadCustomerVersion(tx, line.version);
      if (!version.contracts?.owners || !version.contracts.tools) return null;
      const invalid = await invalidCustomerVersion(tx, workspace, version, catalog);
      return invalid ? null : { ...line, definition: version.definition };
    }),
  );
  return checked.filter((line) => line !== null);
}

export class VoiceAgents {
  constructor(
    readonly sql: Sql,
    readonly options: VoiceAgentOptions,
  ) {}

  capabilities(caller: Caller) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const [schema, bindings] = await Promise.all([
        getSchema(tx, caller.workspaceId),
        readWorkspaceBindings(tx, caller.workspaceId),
      ]);
      const contact = bindings && schema.objectsById.get(bindings.contact.object);
      const phone = bindings && contact?.fieldsById.get(bindings.contact.phones);
      const event = bindings && schema.objectsById.get(bindings.conversation.object);
      return {
        defaults:
          event && phone
            ? { event: event.state.universalId, phoneMatchField: phone.universalId }
            : null,
        objects: [...schema.objectsByName.values()]
          .filter((object) => object.state.class === 'entity' || object.isEvent)
          .map((object) => ({
            name: object.name,
            id: object.state.universalId,
            class: object.state.class,
            fields: object.activeFields.map((field) => ({
              id: field.universalId,
              name: field.name,
              type: field.type,
            })),
          })),
        tools: await installedTools(tx, this.options.catalog),
        accountOwner: caller.person?.id ?? null,
      };
    });
  }

  check(caller: Caller, definition: VoiceAgentDefinition) {
    return inWorkspace(this.sql, caller.workspaceId, (tx) =>
      this.checkInTransaction(tx, caller.workspaceId, definition),
    );
  }

  async checkInTransaction(tx: Tx, workspaceId: string, definition: VoiceAgentDefinition) {
    return checkDefinition(tx, await getSchema(tx, workspaceId), definition, this.options.catalog);
  }

  async target(tx: Tx, id: string) {
    const agent = await loadAgent(tx, id);
    return { name: agent.name, revision: agent.active_version_id };
  }

  async propose(
    tx: Tx,
    caller: Caller,
    definition: VoiceAgentDefinition,
    target?: VoiceEditTarget,
  ) {
    requireCustomerWrite(caller);
    requireDefinition(await this.checkInTransaction(tx, caller.workspaceId, definition));
    const agent = target ? await loadAgent(tx, target.id, true) : undefined;
    if (agent?.pause_reason === 'archived')
      throw new AppError(409, 'voice_agent_archived', 'This voice agent is archived');
    if (target && agent?.active_version_id !== target.expectedVersionId)
      throw new AppError(409, 'build_target_changed', 'Read the latest version before proposing');
    if (target) await requireVoiceImpact(tx, caller.workspaceId, target.id, target.expectedImpact);
    // The consenting account owner can propose independently of the publishing admin.
    if (definition.actions.some((action) => 'accountOwner' in action && action.accountOwner)) {
      const version = agent?.active_version_id
        ? await loadCustomerVersion(tx, agent.active_version_id)
        : null;
      await this.authority(
        tx,
        caller.workspaceId,
        definition,
        caller.staff ? null : caller.actor,
        version,
      );
    }
    const [created] = agent
      ? [agent]
      : await tx<{ id: string }[]>`
      insert into voice_agents(workspace_id, name) values (${caller.workspaceId}, ${definition.name}) returning id`;
    if (!created) throw new Error('Voice agent insertion returned no id');
    const [proposal] = await tx<{ id: string }[]>`insert into voice_agent_proposals
      (workspace_id,agent_id,base_version_id,definition,proposed_by,proposed_by_staff,expected_impact) values
      (${caller.workspaceId},${created.id},${agent?.active_version_id ?? null},
       ${tx.json(jsonValue(definition))},${tx.json(caller.actor)},${!!caller.staff},${target?.expectedImpact ?? null}) returning id`;
    if (!proposal) throw new Error('Voice agent proposal insertion returned no id');
    return { id: created.id, updatedAt: proposal.id };
  }

  list(caller: Caller) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => ({
      agents: await tx<AgentRow[]>`select id,name,active_version_id,pause_reason
        from voice_agents a where a.active_version_id is not null or a.pause_reason is distinct from 'admin' or exists (
          select 1 from voice_agent_proposals p where p.workspace_id=a.workspace_id and p.agent_id=a.id
            and p.published_version_id is null and p.withdrawn_at is null
        ) order by name, id`,
      availability: { voice: !!this.options.voice, text: !!this.options.text },
    }));
  }

  read(caller: Caller, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const agent = await loadAgent(tx, id);
      const versions = await tx<VersionRow[]>`select id,definition,contracts,published_by,created_at
        from voice_agent_versions where agent_id = ${id} order by created_at desc,id desc`;
      const proposals = await tx<
        ProposalRow[]
      >`select id,definition,proposed_by,base_version_id,published_version_id
        from voice_agent_proposals where agent_id = ${id} and published_version_id is null and withdrawn_at is null
        order by created_at desc,id desc`;
      const numbers = await tx<{ number: string; whatsapp: boolean }[]>`select n.number, n.whatsapp
          from voice_agent_lines l join customer_numbers n
          on n.workspace_id = l.workspace_id and n.id = l.number_id
          where l.agent_id = ${id} and l.detached_at is null and n.unassigned_at is null
          order by n.number`;
      return {
        agent,
        phoneNumbers: numbers.map(({ number }) => number),
        whatsappNumbers: numbers.filter(({ whatsapp }) => whatsapp).map(({ number }) => number),
        webLinks: await tx<{ id: string; slug: string; created_at: Date }[]>`
          select id, slug, created_at from voice_agent_lines
          where agent_id = ${id} and slug is not null and detached_at is null
          order by created_at, id`,
        webLinksAvailable: !!this.options.turnstile && !!this.options.voice,
        versions,
        proposals: await Promise.all(
          proposals.map(async (proposal) => ({
            ...proposal,
            check: await this.checkInTransaction(tx, caller.workspaceId, proposal.definition),
          })),
        ),
      };
    });
  }

  private decision<T>(caller: Caller, run: (tx: Tx) => Promise<T>) {
    requireAdmin(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      if (caller.staff) await admitStaff(tx, caller);
      else if (this.options.accounts) await lockPerson(tx, caller);
      const result = await run(tx);
      if (this.options.accounts) await recheckBrowserWrite(tx, caller);
      const session = caller.person?.check;
      if (session?.kind === 'session') {
        const [member] = await tx<{ role: string | null }[]>`select role from
          retainer_session_access(${session.token}, ${caller.workspaceId})`;
        if (member?.role !== 'admin')
          throw forbidden('A workspace admin must confirm this decision');
      } else if (caller.apiKey) {
        const [key] = await tx<{ workspace_id: string; actor: Actor; scopes: Caller['scopes'] }[]>`
          select workspace_id,actor,scopes from retainer_lookup_api_key(${caller.apiKey.hash})`;
        if (
          key?.workspace_id !== caller.workspaceId ||
          !canApproveDestructive(key.actor, key.scopes)
        )
          throw forbidden('This key no longer has admin access');
      }
      return result;
    });
  }

  publish(caller: Caller, id: string, proposalId: string) {
    return this.decision(caller, async (tx) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const agent = await loadAgent(tx, id, true);
      if (agent.pause_reason === 'archived')
        throw new AppError(409, 'voice_agent_archived', 'This voice agent is archived');
      const [proposal] = await tx<ProposalRow[]>`
        select id, definition, proposed_by, proposed_by_staff, base_version_id, published_version_id, expected_impact
        from voice_agent_proposals where id = ${proposalId} and agent_id = ${id} and withdrawn_at is null`;
      if (!proposal) throw notFound('voice agent proposal');
      if (proposal.published_version_id) return { versionId: proposal.published_version_id };
      await requireVoiceImpact(tx, caller.workspaceId, id, proposal.expected_impact);
      if (!(await readWorkspaceBindings(tx, caller.workspaceId)))
        throw new AppError(
          422,
          'workspace_setup_required',
          'Complete workspace schema setup before publishing a voice agent.',
        );
      if (proposal.base_version_id !== agent.active_version_id)
        throw new AppError(409, 'build_target_changed', 'Propose again against the active version');
      const previous = agent.active_version_id
        ? await loadCustomerVersion(tx, agent.active_version_id)
        : null;
      const contracts = await this.authority(
        tx,
        caller.workspaceId,
        proposal.definition,
        proposal.proposed_by_staff ? null : proposal.proposed_by,
        previous,
      );
      const [version] = await tx<{ id: string }[]>`
        insert into voice_agent_versions(workspace_id,agent_id,definition,contracts,published_by)
        values (${caller.workspaceId},${id},${tx.json(jsonValue(proposal.definition))},
         ${tx.json(jsonValue(contracts))},${tx.json(caller.actor)}) returning id`;
      if (!version) throw new Error('Voice agent version insertion returned no id');
      await tx`update voice_agents set active_version_id = ${version.id},
        name = ${proposal.definition.name}, pause_reason = null, updated_at = now() where id = ${id}`;
      await tx`update voice_agent_proposals set published_version_id = ${version.id} where id = ${proposalId}`;
      const followUps = await tx<InboundTrigger[]>`select id,source_spec from job_triggers
        where workspace_id=${caller.workspaceId} and status='enabled' and source_kind='inbound_call'
          and source_spec->>'agentId'=${id}`;
      for (const trigger of followUps) {
        const reason = await inboundLineProblem(tx, caller.workspaceId, trigger.source_spec);
        if (reason) await blockInboundTrigger(tx, caller.workspaceId, trigger.id, reason);
      }
      return { versionId: version.id };
    });
  }

  /** A public web link for a published agent (spec §9). */
  addWebLink(caller: Caller, id: string) {
    if (!this.options.turnstile || !this.options.voice)
      throw new AppError(
        503,
        'customer_links_unavailable',
        'Web links need a voice runtime and Turnstile keys',
      );
    return this.decision(caller, async (tx) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const agent = await loadAgent(tx, id, true);
      if (!agent.active_version_id)
        throw new AppError(409, 'voice_agent_unpublished', 'Publish the agent first');
      const [line] = await tx<{ id: string; slug: string; created_at: Date }[]>`
        insert into voice_agent_lines (workspace_id, agent_id, slug, created_by)
        values (${caller.workspaceId}, ${id}, ${linkSlug()}, ${tx.json(caller.actor)})
        returning id, slug, created_at`;
      if (!line) throw new Error('Web link insertion returned no row');
      return line;
    });
  }

  /** Detaching ends later starts; a call already started finishes. */
  removeWebLink(caller: Caller, id: string, lineId: string) {
    return this.decision(caller, async (tx) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [line] = await tx<{ id: string }[]>`update voice_agent_lines set detached_at = now(),
          detached_by = ${tx.json(caller.actor)}
        where id = ${lineId} and agent_id = ${id} and slug is not null and detached_at is null
        returning id`;
      if (!line) throw notFound('web link');
      return { removed: true };
    });
  }

  /** Customer conversations, newest first; previews are excluded (spec §11). */
  conversations(
    caller: Caller,
    input: {
      agentId?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const rows = await tx<
        {
          id: string;
          agent_id: string | null;
          agent_name: string | null;
          channel: 'voice' | 'text';
          line: 'number' | 'web' | null;
          caller_number: string | null;
          status: string;
          outcome: string | null;
          created_at: Date;
          started_at: Date | null;
          ended_at: Date | null;
          event_id: string | null;
          stamp: string;
        }[]
      >`select c.created_at::text as stamp, c.id, c.agent_id, a.name as agent_name, c.channel,
          case when l.number_id is not null then 'number' when l.slug is not null then 'web' end as line,
          c.direction, c.caller_number, c.status, c.outcome, c.created_at, c.started_at, c.ended_at, c.event_id
        from customer_conversations c
        left join voice_agents a on a.workspace_id = c.workspace_id and a.id = c.agent_id
        left join voice_agent_lines l on l.workspace_id = c.workspace_id and l.id = c.line_id
        where c.preview_by is null
          ${input.agentId ? tx`and c.agent_id = ${input.agentId}` : tx``}
          and ${after(tx, tx`c.created_at`, tx`c.id`, input.cursor, true)}
        order by c.created_at desc, c.id desc limit ${limit + 1}`;
      const { items, nextCursor } = page(rows, limit);
      const counts = items.length
        ? await tx<{ conversation_id: string; status: string; count: number }[]>`
          select conversation_id, status, count(*)::int as count from customer_messages
          where conversation_id = any(${items.map(({ id }) => id)}::uuid[])
          group by conversation_id, status`
        : [];
      const actions = items.length
        ? await tx<{ conversation_id: string; outcome: string; count: number }[]>`
          select a.conversation_id, coalesce(${customerActionOutcome(tx)}, 'pending') as outcome,
            count(*)::int as count
          from customer_action_calls a
          left join extension_jobs j on j.workspace_id = a.workspace_id and j.id = a.job_id
          where a.workspace_id = ${caller.workspaceId}
            and a.conversation_id = any(${items.map(({ id }) => id)}::uuid[])
          group by 1, 2`
        : [];
      return {
        conversations: items.map(({ stamp: _, ...row }) => {
          const messages = Object.fromEntries(
            counts
              .filter(({ conversation_id }) => conversation_id === row.id)
              .map(({ status, count }) => [status, count]),
          );
          return {
            ...row,
            ...(row.channel === 'text' && { messages }),
            actions: Object.fromEntries(
              actions
                .filter(({ conversation_id }) => conversation_id === row.id)
                .map(({ outcome, count }) => [outcome, count]),
            ),
          };
        }),
        nextCursor,
      };
    });
  }

  pause(caller: Caller, id: string, paused: boolean) {
    return this.decision(caller, async (tx) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      return this.setPause(tx, id, paused);
    });
  }

  async setPause(tx: Tx, id: string, paused: boolean) {
    const agent = await loadAgent(tx, id, true);
    if (!agent.active_version_id || agent.pause_reason === 'archived')
      throw new AppError(409, 'voice_agent_unavailable', 'This voice agent is unavailable');
    if (!paused && agent.pause_reason && agent.pause_reason !== 'admin')
      throw new AppError(409, 'republish_required', 'Publish a new version to resume this agent');
    await tx`update voice_agents set pause_reason = ${paused ? (agent.pause_reason ?? 'admin') : null},
      updated_at = clock_timestamp() where id = ${id}`;
    return { paused };
  }

  private async authority(
    tx: Tx,
    workspaceId: string,
    definition: VoiceAgentDefinition,
    consent: Actor | null,
    previous: VersionRow | null,
  ): Promise<CustomerAuthority> {
    const checked = requireDefinition(await this.checkInTransaction(tx, workspaceId, definition));
    const owners: CustomerAuthority['owners'] = Object.create(null);
    const memberActions = definition.actions.filter(
      (action) => 'accountOwner' in action && action.accountOwner,
    );
    const tools = memberActions.length ? await installedTools(tx, this.options.catalog) : [];
    for (const action of memberActions) {
      if (!('accountOwner' in action) || !action.accountOwner) continue;
      const member = action.accountOwner;
      const tool = tools.find(
        (tool) => calendarOwnerTool(tool) && (action.kind !== 'tool' || tool.name === action.tool),
      );
      if (!tool)
        throw new AppError(
          422,
          'account_owner_unavailable',
          'Connect Google Calendar for this action',
        );
      const prior = previous?.contracts.owners[action.name];
      const priorAction = previous?.definition.actions.find((entry) => entry.name === action.name);
      const existingConsent =
        prior?.id === member &&
        prior.installationId === tool.installationId &&
        priorAction?.kind === action.kind &&
        (action.kind !== 'tool' ||
          (priorAction.kind === 'tool' &&
            priorAction.tool === action.tool &&
            sameContract(previous?.contracts.tools[action.name], checked.contracts[action.name])));
      const renewedConsent = consent?.type === 'user' && consent.id === member;
      if (!existingConsent && !renewedConsent)
        throw forbidden('The calendar account owner must propose using their own calendar');
      const connection = await calendarOwnerConnection(
        tx,
        workspaceId,
        tool.installationId,
        member,
        existingConsent && !renewedConsent ? prior.sourceAccountId : undefined,
      );
      if (!connection)
        throw new AppError(
          422,
          'account_owner_unavailable',
          'The calendar account owner must reconnect',
        );
      owners[action.name] = {
        id: member,
        name: connection.owner.name ?? member,
        sourceAccountId: connection.source_account_id,
        installationId: tool.installationId,
      };
    }
    return { tools: checked.contracts, owners };
  }

  invalidVersion(tx: Tx, workspace: string, version: VersionRow) {
    return invalidCustomerVersion(tx, workspace, version, this.options.catalog);
  }
}

/** 22 base62 characters: about 131 bits, unguessable. */
function linkSlug() {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const bytes = randomBytes(22);
  return Array.from(bytes, (byte) => alphabet[byte % 62]).join('');
}
