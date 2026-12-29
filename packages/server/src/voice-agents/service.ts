import { randomBytes, randomUUID } from 'node:crypto';
import {
  type Actor,
  type Allowed,
  type AutomationChannel,
  type CustomerAction,
  type CustomerModel,
  customerAccountIds,
  customerTimeMembers,
  isMemberSet,
  type MemberReferences,
  type VoiceAgentDefinition,
  type VoiceAgentMembers,
  type VoiceLineInput,
  type VoiceLineResult,
  type VoicePublicationReview,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { VerifyCustomerChallenge } from '../config.js';
import { agentPlan, ownerConsents } from '../db/agent-work.js';
import { requestAccessNotice } from '../db/automation-access.js';
import {
  automationDecisionAudience,
  automationProposalOwner,
  combinedAutomationRequest,
  recordLiveParts,
  wakeNumberWaits,
  wakeSetup,
} from '../db/automation-decisions.js';
import { recheckElevation } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { after, page } from '../db/pagination.js';
import { admitStaff } from '../db/platform-admin.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx, unlessRefused } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { calendarOwnerTool, installedTools, sameContract } from '../extensions/tools.js';
import { requestHash, sameValue } from '../idempotency.js';
import { liveJobMember, lockJobMember } from '../job-runtime/authority.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import {
  blockInboundTrigger,
  type InboundTrigger,
  inboundLineProblem,
} from '../job-runtime/inbound-calls.js';
import { holdAgentPlan, setPlanPause } from '../job-runtime/pause.js';
import { plansCallingForOthers, repinJobVoice } from '../job-runtime/voice-pins.js';
import { whatsappLines, workspaceTemplates } from '../job-runtime/whatsapp.js';
import { customerActionOutcome } from '../memory/event-links.js';
import { lockPerson, recheckBrowserWrite } from '../memory/profiles.js';
import { describeMembers, memberReferences } from '../records/members.js';
import { hasBlockingObjects } from '../schema/calendar.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { actForPerson, trustConnection, trustRequired } from '../trust.js';
import { lockPhoneBudget } from '../voice-agent-runtime/phone-lock.js';
import {
  requireVoiceImpact,
  type VoiceEditTarget,
  voiceAutomationImpact,
} from './automation-impact.js';
import { agentCapabilities } from './availability.js';
import { type CalendarOwner, calendarOwnerConnection } from './calendar-owner.js';
import {
  type CustomerContracts,
  checkDefinition,
  definitionMembers,
  memberBindings,
  memberWarnings,
  requireDefinition,
} from './definition.js';
import { attachNumber, detachLine, numberLine, workspaceNumbers } from './numbers.js';
import { addsVoicePower } from './power.js';
import { sameVoiceAccountUse, voiceAccessScope } from './publication-scope.js';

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

/** A temporary address for a file a customer sent, which opens without credentials. */
export type CustomerMediaLink = (media: { message: string; media: string }) => Promise<string>;

/**
 * Shows typing in the chat of a message a customer sent, for up to 25 seconds. Also marks it read.
 * Nothing reaches the provider after `deadlineAt`, so typing never shows up behind the answer.
 */
export type CustomerTypingSender = (message: string, deadlineAt: number) => Promise<void>;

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

export const CUSTOMER_TEXT_MODEL = { provider: 'anthropic', model: 'claude-sonnet-5-6' };

export type AgentRow = {
  id: string;
  name: string;
  active_version_id: string | null;
  pause_reason: string | null;
  channels_off: AutomationChannel[];
};
export type CustomerAuthority = {
  tools: CustomerContracts;
  owners: Record<
    string,
    CalendarOwner & { installationId: string; consentId?: string; inboundLines?: string[] }
  >;
  access?: Record<string, string>;
};

type CustomerOwner = CustomerAuthority['owners'][string];

/** The members whose private accounts a voice agent version uses. */
const voiceOwners = ({ owners }: Pick<CustomerAuthority, 'owners'>) => [
  ...new Set(Object.values(owners).map(({ id }) => id)),
];

/** Keep the original action key for published single-owner versions. */
export const timeOwnerKey = (
  action: Extract<CustomerAction, { kind: 'find_times' }>,
  member: string,
) => (action.members ? `${action.name}:${member}` : action.name);

/** The listed members whose schedule this action may read now, in listed order. */
export async function usableTimeMembers(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  action: Extract<CustomerAction, { kind: 'find_times' }>,
  authority: CustomerAuthority,
  options: {
    preview?: { tester: string | null };
    line?: string | null;
    /** The members' names, when the caller has already read them. */
    names?: MemberReferences;
    /** Stop at the first usable member, for callers that only ask whether there is one. */
    firstOnly?: boolean;
  } = {},
) {
  const { preview, line, firstOnly } = options;
  const candidates = customerTimeMembers(action);
  const names =
    options.names ??
    (await memberReferences(
      tx,
      candidates.map((m) => m.member),
    ));
  const recordsBlock = hasBlockingObjects(schema);
  const usable: typeof candidates = [];
  for (const member of candidates) {
    if (names[member.member]?.status !== 'active') continue;
    if (!member.calendar) {
      if (!recordsBlock) continue;
    } else if (preview) {
      if (preview.tester !== member.member) continue;
    } else {
      const owner = authority.owners[timeOwnerKey(action, member.member)];
      if (line && owner?.inboundLines && !owner.inboundLines.includes(line)) continue;
      if (!(await customerOwnerConnection(tx, workspace, owner))) continue;
    }
    usable.push(member);
    if (firstOnly) break;
  }
  return usable;
}

/** Listed searches may have different hours. The version can answer while any is usable. */
export async function hasUsableListedSchedule(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
  authority: CustomerAuthority,
) {
  let listed = false;
  for (const action of definition.actions) {
    if (action.kind !== 'find_times' || !action.members) continue;
    listed = true;
    const usable = await usableTimeMembers(tx, workspace, schema, action, authority, {
      firstOnly: true,
    });
    if (usable.length) return true;
  }
  return !listed;
}

/** The pinned calendar account owner's live connection, still the same Google account. */
export async function customerOwnerConnection(
  tx: Tx,
  workspace: string,
  owner: CustomerOwner | undefined,
) {
  if (!owner) return undefined;
  if (
    owner.consentId &&
    !(await ownerConsents(tx, workspace, { proposalId: owner.consentId, ownerId: owner.id }))
  )
    return undefined;
  return calendarOwnerConnection(
    tx,
    workspace,
    owner.installationId,
    owner.id,
    owner.sourceAccountId,
  );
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
  automation_owner_id?: string | null;
  proposed_by: Actor;
  proposed_by_staff: boolean;
  expected_impact: string | null;
  definition: VoiceAgentDefinition;
  base_version_id: string | null;
  published_version_id: string | null;
  access_requested_by: Actor | null;
  account_decisions: Record<string, AccountDecision>;
};
type AccountDecision = {
  scope: string;
  use: string;
  maxSeconds: number;
  allowed: boolean;
  at: string;
  actor: Actor;
  revokedAt?: string;
};
export type VoiceAgentOptions = {
  templateSender?: import('./whatsapp-transport.js').WhatsAppProvider;
  catalog: RuntimeCatalog;
  accounts: boolean;
  twilio?: { accountSid: string; authToken: string };
  /** Cloudflare Turnstile for public web links; without it, no web links. */
  turnstile?: { siteKey: string } & (
    | { secret: string; verify?: VerifyCustomerChallenge }
    | { verify: VerifyCustomerChallenge; secret?: never }
  );
  /** RETAINER_PAGES_ORIGIN, for the links an agent makes to pages. */
  pagesOrigin?: string | undefined;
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
  mediaLink?: CustomerMediaLink | undefined;
  /** Shows typing while a WhatsApp reply is written; defaults to Twilio like `lineSender`. */
  lineTyping?: CustomerTypingSender | undefined;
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

function requireDecision(caller: Caller, admin = false) {
  requireCustomerWrite(caller);
  if (
    caller.actor.type !== 'user' ||
    (!caller.trusted && (caller.agent || caller.cli)) ||
    (admin && !caller.scopes.includes('admin'))
  )
    throw forbidden('A workspace member must confirm this decision.');
}

type PublicationAction = keyof VoicePublicationReview['actions'];

/** Every publication action, allowed unless `refusal` gives a code for it. */
function publicationDecisions(
  refusal: (action: PublicationAction) => string | undefined,
): VoicePublicationReview['actions'] {
  const decide = (action: PublicationAction): Allowed => {
    const code = refusal(action);
    return code ? { ok: false, code } : { ok: true };
  };
  return {
    publish: decide('publish'),
    request: decide('request'),
    allow: decide('allow'),
    decline: decide('decline'),
    review: decide('review'),
  };
}

function publisherError(caller: Caller, proposal: ProposalRow, ownerDecision = false) {
  if (
    !ownerDecision &&
    !caller.scopes.includes('admin') &&
    proposal.proposed_by.id !== caller.actor.id &&
    (!caller.userId || proposal.automation_owner_id !== caller.userId)
  )
    return forbidden('The publisher must open the reviewed draft.');
}

function decisionError(caller: Caller) {
  try {
    requireDecision(caller);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return error;
  }
}

export async function loadAgent(tx: Tx, id: string, lock = false) {
  const [agent] = await tx<AgentRow[]>`select id,name,active_version_id,pause_reason,channels_off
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
  const schema = await getSchema(tx, workspace);
  if (
    !(await hasUsableListedSchedule(tx, workspace, schema, version.definition, version.contracts))
  )
    return 'account_owner_unavailable';
  for (const action of version.definition.actions) {
    if (
      (action.kind === 'find_times' &&
        !action.members &&
        !(await usableTimeMembers(tx, workspace, schema, action, version.contracts)).length) ||
      (action.kind === 'tool' &&
        action.accountOwner &&
        !(await customerOwnerConnection(tx, workspace, version.contracts.owners[action.name])))
    )
      return 'account_owner_unavailable';
  }
  const checked = await checkDefinition(tx, workspace, schema, version.definition, catalog, false);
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
  const lines = await whatsappLines(tx, workspace, { ...(numberId && { numberId }) });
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

/** Whom an action can assign, for `capabilities`, when a member field exists. */
async function assignable(tx: Tx, schema: CompiledSchema) {
  const { members, ...rest } = await describeMembers(tx, schema, {
    emails: true,
    person: undefined,
  });
  return members
    ? {
        ...rest,
        members: members
          .filter(({ status }) => status === 'active')
          .map(({ id, name, email }) => ({ id, name, email })),
      }
    : {};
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
              ...(isMemberSet(field) ? { multiple: true as const } : {}),
            })),
          })),
        // Whom a create or update action can assign, when a member field exists.
        ...(await assignable(tx, schema)),
        tools: await installedTools(tx, this.options.catalog),
        whatsappTemplates:
          this.options.templateSender || this.options.twilio
            ? (await workspaceTemplates(tx, caller.workspaceId)).map(({ id, content }) => ({
                id,
                ...content,
              }))
            : [],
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
    return checkDefinition(
      tx,
      workspaceId,
      await getSchema(tx, workspaceId),
      definition,
      this.options.catalog,
    );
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
    const [created] = agent
      ? [agent]
      : await tx<{ id: string }[]>`
      insert into voice_agents(workspace_id, name) values (${caller.workspaceId}, ${definition.name}) returning id`;
    if (!created) throw new Error('Voice agent insertion returned no id');
    const [proposal] = await tx<{ id: string }[]>`insert into voice_agent_proposals
      (workspace_id,agent_id,base_version_id,definition,proposed_by,proposed_by_staff,expected_impact) values
      (${caller.workspaceId},${created.id},${agent?.active_version_id ?? null},
       ${tx.json(jsonValue(definition))},${tx.json(caller.actor)},${!!caller.staff},
       ${target ? (target.expectedImpact ?? (await voiceAutomationImpact(tx, caller.workspaceId, target.id)).revision) : null}) returning id`;
    if (!proposal) throw new Error('Voice agent proposal insertion returned no id');
    return { id: created.id, updatedAt: proposal.id };
  }

  list(caller: Caller) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => ({
      agents: await tx<AgentRow[]>`select id,name,active_version_id,pause_reason,channels_off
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
      const versions = await tx<
        VersionRow[]
      >`select id,definition,contracts,published_by,created_at,note
        from voice_agent_versions where agent_id = ${id} order by created_at desc,id desc`;
      const proposals = await tx<
        ProposalRow[]
      >`select id,definition,proposed_by,base_version_id,published_version_id,
        access_requested_by,account_decisions,expected_impact,proposed_by_staff,
        ${automationProposalOwner(tx)} as automation_owner_id
        from voice_agent_proposals p where agent_id = ${id} and published_version_id is null and withdrawn_at is null
        order by created_at desc,id desc`;
      const numbers = await tx<{ number: string; whatsapp: boolean }[]>`select n.number, n.whatsapp
          from voice_agent_lines l join customer_numbers n
          on n.workspace_id = l.workspace_id and n.id = l.number_id
          where l.agent_id = ${id} and l.detached_at is null and n.unassigned_at is null
          order by n.number`;
      const [calls] = await tx<
        { total: number; last30Days: number }[]
      >`select count(*)::int as total,
          count(*) filter (where created_at>now()-interval '30 days')::int as "last30Days"
        from customer_conversations
        where workspace_id=${caller.workspaceId} and agent_id=${id} and preview_by is null`;
      const schema = await getSchema(tx, caller.workspaceId);
      const active = versions.find((version) => version.id === agent.active_version_id);
      const bound = [...versions, ...proposals].flatMap(({ definition }) =>
        memberBindings(schema, definition),
      );
      const members = await memberReferences(
        tx,
        [...versions, ...proposals].flatMap(({ definition }) =>
          definitionMembers(schema, definition),
        ),
      );
      const listed: VoiceAgentMembers = {
        memberFields: Object.fromEntries(bound.map(({ fieldId, label }) => [fieldId, label])),
        members,
        warnings: active
          ? [
              ...memberWarnings(schema, active.definition, members),
              ...(
                await checkDefinition(
                  tx,
                  caller.workspaceId,
                  schema,
                  active.definition,
                  this.options.catalog,
                  false,
                )
              ).warnings,
            ]
          : [],
      };
      return {
        ...listed,
        agent,
        capabilities: active
          ? await agentCapabilities(
              tx,
              caller.workspaceId,
              schema,
              id,
              active.definition,
              !!this.options.pagesOrigin,
            )
          : [],
        calls: calls ?? { total: 0, last30Days: 0 },
        phoneNumbers: numbers.map(({ number }) => number),
        whatsappNumbers: numbers.filter(({ whatsapp }) => whatsapp).map(({ number }) => number),
        webLinks: await tx<{ id: string; slug: string; created_at: Date }[]>`
          select id, slug, created_at from voice_agent_lines
          where agent_id = ${id} and slug is not null and detached_at is null
          order by created_at, id`,
        webLinksAvailable: !!this.options.turnstile && !!this.options.voice,
        versions,
        proposals: await Promise.all(
          proposals
            .filter((proposal) => this.canReadProposal(caller, proposal))
            .map(async (proposal) => {
              const check = await this.checkInTransaction(
                tx,
                caller.workspaceId,
                proposal.definition,
              );
              const review = await this.publicationReview(tx, caller, proposal.definition, id, {
                proposal,
              });
              return {
                id: proposal.id,
                automationRequestId: review.requestId,
                definition: proposal.definition,
                proposed_by: proposal.proposed_by,
                base_version_id: proposal.base_version_id,
                published_version_id: proposal.published_version_id,
                check,
                review,
              };
            }),
        ),
      };
    });
  }

  private canReadProposal(caller: Caller, proposal: ProposalRow) {
    return (
      caller.scopes.includes('admin') ||
      (caller.actor.type === 'user' &&
        (proposal.proposed_by.id === caller.actor.id ||
          (!!caller.userId && proposal.automation_owner_id === caller.userId))) ||
      (!!proposal.access_requested_by &&
        !!caller.userId &&
        proposal.definition.actions.some((action) =>
          customerAccountIds(action).includes(caller.userId ?? ''),
        ))
    );
  }

  /** A member's decision, or a trusted agent's for its person. `run` gets the one who decides. */
  private decision<T>(caller: Caller, admin: boolean, run: (tx: Tx, person: Caller) => Promise<T>) {
    if (!trustConnection(caller)) requireDecision(caller, admin);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      if (caller.staff) await admitStaff(tx, caller);
      else if (this.options.accounts) await lockPerson(tx, caller);
      if (admin && caller.staff) throw forbidden('A workspace admin must confirm this decision.');
      const required = admin ? 'admin' : 'editor';
      if (caller.cli && caller.actor.type === 'user') {
        // The CLI decides through trust or an open window, which records what unattended work did.
        const result = await run(tx, { ...caller, trusted: true });
        await recheckElevation(tx, caller.cli, required);
        return result;
      }
      if (trustConnection(caller)) {
        const person = await actForPerson(tx, caller, required);
        if (!person) throw trustRequired(required, 'decide this');
        return run(tx, person);
      }
      const result = await run(tx, caller);
      if (this.options.accounts || caller.apiKey) await recheckBrowserWrite(tx, caller, required);
      return result;
    });
  }

  publish(by: Caller, id: string, proposalId: string, allowAccess?: string, reviewImpact?: string) {
    return this.decision(by, false, (tx, caller) =>
      this.publishInTransaction(tx, caller, id, proposalId, allowAccess, reviewImpact),
    );
  }

  private async loadProposal(tx: Tx, id: string, proposalId: string) {
    const [proposal] = await tx<ProposalRow[]>`
        select id, definition, proposed_by, proposed_by_staff, base_version_id, published_version_id,
          expected_impact, access_requested_by, account_decisions,
          ${automationProposalOwner(tx)} as automation_owner_id
        from voice_agent_proposals p where id = ${proposalId} and agent_id = ${id} and withdrawn_at is null`;
    return proposal;
  }

  private async publicationCandidate(
    tx: Tx,
    caller: Caller,
    id: string,
    proposalId: string,
    authoring = false,
  ) {
    await lockJobConfiguration(tx, caller.workspaceId, true);
    const agent = await loadAgent(tx, id, true);
    if (agent.pause_reason === 'archived')
      throw new AppError(409, 'voice_agent_archived', 'This voice agent is archived');
    const proposal = await this.loadProposal(tx, id, proposalId);
    if (!proposal) throw notFound('voice agent proposal');
    if (
      !this.canReadProposal(caller, proposal) &&
      !(authoring && proposal.proposed_by.id === caller.actor.id)
    )
      throw notFound('voice agent proposal');
    return { agent, proposal };
  }

  async publishInTransaction(
    tx: Tx,
    caller: Caller,
    id: string,
    proposalId: string,
    allowAccess?: string,
    reviewImpact?: string,
    note?: string | null,
  ) {
    requireDecision(caller);
    return this.commitPublication(tx, caller, id, proposalId, { allowAccess, reviewImpact, note });
  }

  /**
   * Publishes a request's proposal as its person (agent-trust spec 7). Their
   * own accounts are allowed by this publication; another member's account
   * waits for that member.
   */
  async publishForPerson(
    tx: Tx,
    person: Caller,
    id: string,
    proposalId: string,
    {
      note,
      combinedRequestId,
      reviewed,
    }: {
      note?: string | null | undefined;
      combinedRequestId?: string | undefined;
      /** What a person saw on the decision page; anything else needs a new look. */
      reviewed?: { access: string; impact: string } | undefined;
    },
  ): Promise<'live' | 'waiting'> {
    requireDecision(person);
    if (reviewed) {
      const shown = await this.proposalReview(tx, person, id, proposalId);
      if (shown?.accessDigest !== reviewed.access || shown.impactDigest !== reviewed.impact)
        throw new AppError(409, 'voice_uses_changed', 'Read the current phone agent review.');
    }
    const { proposal } = await this.publicationCandidate(tx, person, id, proposalId);
    const review = await this.accessFor(tx, person.workspaceId, proposal.definition, id, proposal);
    if (!review.declined.length && review.missing.some((owner) => owner.id !== person.userId)) {
      if (!proposal.access_requested_by)
        await this.requestAccessInTransaction(tx, person, id, proposalId, review.scope);
      return 'waiting';
    }
    await this.commitPublication(tx, person, id, proposalId, {
      allowAccess: review.scope,
      ...(review.impact && { reviewImpact: review.impact.revision }),
      ...(note !== undefined && { note }),
      ...(combinedRequestId && { combinedRequestId }),
    });
    return 'live';
  }

  /** The portable authoring service has already admitted the member and locked configuration. */
  async applyAutomationVoice(
    tx: Tx,
    caller: Caller,
    memberId: string,
    definition: VoiceAgentDefinition,
    target: VoiceEditTarget | undefined,
    unattended = false,
    note?: string,
  ) {
    if (!target?.expectedVersionId && !unattended) return;
    const previous = target?.expectedVersionId
      ? await loadCustomerVersion(tx, target.expectedVersionId)
      : undefined;
    const review = await this.accessFor(tx, caller.workspaceId, definition, target?.id);
    if (
      review.declined.length ||
      Object.values(review.contracts.owners).some((owner) => owner.id !== memberId)
    )
      return;
    if (!unattended) {
      if (!previous || !(await this.hasVoiceAccountAccess(tx, caller.workspaceId, previous)))
        return;
      if (
        addsVoicePower(previous.definition, definition) ||
        !sameValue(
          Object.values(previous.contracts.owners).map((owner) => [
            owner.id,
            owner.sourceAccountId,
            owner.installationId,
          ]),
          Object.values(review.contracts.owners).map((owner) => [
            owner.id,
            owner.sourceAccountId,
            owner.installationId,
          ]),
        )
      )
        return;
    }
    const saved = await this.propose(tx, caller, definition, target);
    const exact = await this.accessFor(tx, caller.workspaceId, definition, saved.id);
    const { versionId } = await this.commitPublication(tx, caller, saved.id, saved.updatedAt, {
      allowAccess: exact.scope,
      reviewImpact: target?.expectedImpact,
      authoringMember: memberId,
      note,
    });
    return { ...saved, versionId };
  }

  private async hasVoiceAccountAccess(tx: Tx, workspace: string, version: VersionRow) {
    for (const owner of Object.values(version.contracts.owners)) {
      if (!owner.consentId || !(await customerOwnerConnection(tx, workspace, owner))) return false;
    }
    return true;
  }

  async undoAutomationVoice(
    tx: Tx,
    caller: Caller,
    id: string,
    versionId: string | null,
    status: string,
  ) {
    if (!versionId) throw notFound('published Voice version');
    const agent = await loadAgent(tx, id, true);
    if (agent.active_version_id !== versionId) {
      const version = await loadCustomerVersion(tx, versionId);
      const review = await this.accessFor(tx, caller.workspaceId, version.definition, id);
      const live = agent.active_version_id
        ? await loadCustomerVersion(tx, agent.active_version_id)
        : undefined;
      if (
        !(await this.hasVoiceAccountAccess(tx, caller.workspaceId, version)) ||
        (live && !(await this.hasVoiceAccountAccess(tx, caller.workspaceId, live))) ||
        !sameVoiceAccountUse(version, {
          definition: version.definition,
          contracts: review.contracts,
        })
      )
        throw new AppError(
          409,
          'voice_access_changed',
          'The previous Voice account authorization is no longer available.',
        );
      await tx`update voice_agents set active_version_id=${versionId},name=${version.definition.name} where id=${id}`;
      if (agent.active_version_id)
        await repinJobVoice(tx, caller.workspaceId, {
          agentId: id,
          from: agent.active_version_id,
          to: versionId,
          owners: voiceOwners(version.contracts),
        });
    }
    await tx`update voice_agents set pause_reason=${status === 'active' ? null : status},updated_at=clock_timestamp() where id=${id}`;
    await holdAgentPlan(tx, caller.workspaceId, id, status !== 'active');
    await this.recheckFollowUps(tx, caller.workspaceId, id);
  }

  /** Blocks each call follow-up that no longer fits the version now answering. */
  private async recheckFollowUps(tx: Tx, workspaceId: string, id: string) {
    const followUps = await tx<InboundTrigger[]>`select id,source_spec from job_triggers
        where workspace_id=${workspaceId} and status='enabled' and source_kind='inbound_call'
          and source_spec->>'agentId'=${id}`;
    for (const trigger of followUps) {
      const reason = await inboundLineProblem(tx, workspaceId, trigger.source_spec);
      if (reason) await blockInboundTrigger(tx, workspaceId, trigger.id, reason);
    }
  }

  private async commitPublication(
    tx: Tx,
    caller: Caller,
    id: string,
    proposalId: string,
    {
      allowAccess,
      reviewImpact,
      authoringMember,
      ownerDecision = false,
      note,
      combinedRequestId,
    }: {
      combinedRequestId?: string;
      allowAccess?: string;
      reviewImpact?: string;
      authoringMember?: string;
      ownerDecision?: boolean;
      note?: string | null;
    },
  ) {
    const { agent, proposal } = await this.publicationCandidate(
      tx,
      caller,
      id,
      proposalId,
      !!authoringMember,
    );
    const combined = await combinedAutomationRequest(tx, caller.workspaceId, { voiceId: id });
    if (combined && combined.id !== combinedRequestId)
      throw new AppError(
        409,
        'automation_combined_decision',
        'Review the phone agent and after-call automation together.',
      );
    if (proposal.published_version_id) {
      const refused = publisherError(caller, proposal, ownerDecision);
      if (refused) throw refused;
      return { versionId: proposal.published_version_id };
    }
    if (agent.active_version_id && !proposal.expected_impact && !reviewImpact)
      throw new AppError(
        409,
        'voice_uses_changed',
        'Refresh the current Voice review before publishing.',
      );
    const review = await this.accessFor(tx, caller.workspaceId, proposal.definition, id, proposal);
    const errors = await this.publicationActions(tx, caller, review, agent, proposal, {
      authoringMember,
      ownerDecision,
      reviewImpact,
    });
    if (errors.publish) throw errors.publish;
    const contracts = review.contracts;
    if (review.missing.length) {
      if (allowAccess !== review.scope)
        throw new AppError(
          409,
          'voice_consent_required',
          'Confirm access to the private account before publishing.',
        );
      await this.recordAccess(tx, proposal.id, caller.actor, review, true, authoringMember);
      contracts.access = {
        ...contracts.access,
        [(authoringMember ?? caller.userId) as string]: proposal.id,
      };
    }
    for (const owner of Object.values(contracts.owners)) {
      const consentId = contracts.access[owner.id];
      if (!consentId) throw new Error('Voice account is missing its publication consent');
      owner.consentId = consentId;
      owner.inboundLines = review.impact?.lines.map(({ id }) => id) ?? [];
    }
    const [version] = await tx<{ id: string }[]>`
        insert into voice_agent_versions(id,workspace_id,agent_id,definition,contracts,published_by,note)
        values (${combined ? proposal.id : randomUUID()},${caller.workspaceId},${id},${tx.json(jsonValue(proposal.definition))},
         ${tx.json(jsonValue(contracts))},${tx.json(caller.actor)},${note ?? null}) returning id`;
    if (!version) throw new Error('Voice agent version insertion returned no id');
    await tx`update voice_agents set active_version_id = ${version.id},
        name = ${proposal.definition.name}, pause_reason = case when pause_reason is not null then 'admin' end,
        updated_at = now() where id = ${id}`;
    await tx`update voice_agent_proposals set published_version_id = ${version.id} where id = ${proposalId}`;
    if (agent.active_version_id)
      await repinJobVoice(tx, caller.workspaceId, {
        agentId: id,
        from: agent.active_version_id,
        to: version.id,
        owners: voiceOwners(contracts),
      });
    await this.recheckFollowUps(tx, caller.workspaceId, id);
    await recordLiveParts(tx, caller.workspaceId, { proposalId });
    return { versionId: version.id };
  }

  /** A public web link for a published agent (spec §9). */
  addWebLink(by: Caller, id: string) {
    if (!this.options.turnstile || !this.options.voice)
      throw new AppError(
        503,
        'customer_links_unavailable',
        'Web links need a voice runtime and Turnstile keys',
      );
    return this.decision(by, true, async (tx, caller) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const agent = await loadAgent(tx, id, true);
      if (!agent.active_version_id)
        throw new AppError(409, 'voice_agent_unpublished', 'Publish the agent first');
      const [line] = await tx<{ id: string; slug: string; created_at: Date }[]>`
        insert into voice_agent_lines (workspace_id, agent_id, slug, created_by, account_owners)
        values (${caller.workspaceId}, ${id}, ${linkSlug()}, ${tx.json(caller.actor)},
          ${caller.userId ? [caller.userId] : []}::text[])
        returning id, slug, created_at`;
      if (!line) throw new Error('Web link insertion returned no row');
      return line;
    });
  }

  /** Detaching ends later starts; a call already started finishes. */
  removeWebLink(by: Caller, id: string, lineId: string) {
    return this.decision(by, true, async (tx, caller) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [line] = await tx<{ id: string }[]>`update voice_agent_lines set detached_at = now(),
          detached_by = ${tx.json(caller.actor)}
        where id = ${lineId} and agent_id = ${id} and slug is not null and detached_at is null
        returning id`;
      if (!line) throw notFound('web link');
      return { removed: true };
    });
  }

  /**
   * Which agent answers a phone number, or nobody. A number that answers for
   * another agent moves, and the result says how to put it back.
   */
  setNumber(by: Caller, { numberId, agentId }: { numberId: string; agentId: string | null }) {
    return this.decision(by, true, async (tx, caller) => {
      const { workspaceId, actor } = caller;
      await lockJobConfiguration(tx, workspaceId, true);
      if (agentId) {
        const { number, previous, lineId, changed } = await attachNumber(tx, {
          workspaceId,
          agentId,
          numberId,
          actor,
          ...(caller.userId && { memberId: caller.userId }),
        });
        return {
          number,
          lineId,
          previous,
          undo: changed ? { numberId, agentId: previous?.agentId ?? null } : null,
        };
      }
      await lockPhoneBudget(tx);
      const number = (await workspaceNumbers(tx, workspaceId)).find(({ id }) => id === numberId);
      if (!number) throw notFound('workspace phone number', { numberId });
      const line = await numberLine(tx, workspaceId, numberId);
      if (line) {
        await detachLine(tx, workspaceId, line.id, actor);
        await wakeNumberWaits(tx, workspaceId);
      }
      return {
        number: number.number,
        lineId: null,
        previous: number.answeredBy,
        undo: line ? { numberId, agentId: line.agent_id } : null,
      };
    });
  }

  /** One operation for every line, as agents use it. */
  async setLine(caller: Caller, input: VoiceLineInput): Promise<VoiceLineResult> {
    if (input.kind === 'phone') {
      const { undo, ...line } = await this.setNumber(caller, input);
      return { kind: 'phone', ...line, undo: undo && { kind: 'phone', ...undo } };
    }
    if (input.removeLineId) {
      await this.removeWebLink(caller, input.agentId, input.removeLineId);
      return { kind: 'web_link', lineId: input.removeLineId, removed: true };
    }
    const { id, slug } = await this.addWebLink(caller, input.agentId);
    return { kind: 'web_link', lineId: id, slug };
  }

  /** The workspace's phone numbers, and who answers each. */
  numbers(caller: Caller) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => ({
      numbers: await workspaceNumbers(tx, caller.workspaceId),
    }));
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

  pause(by: Caller, id: string, paused: boolean) {
    return this.decision(by, false, async (tx, caller) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      return this.setPause(tx, caller.workspaceId, id, paused);
    });
  }

  async setPause(tx: Tx, workspaceId: string, id: string, paused: boolean) {
    const agent = await loadAgent(tx, id, true);
    if (!agent.active_version_id || agent.pause_reason === 'archived')
      throw new AppError(409, 'voice_agent_unavailable', 'This voice agent is unavailable');
    if (!paused && agent.pause_reason && agent.pause_reason !== 'admin')
      throw new AppError(409, 'republish_required', 'Publish a new version to resume this agent');
    await tx`update voice_agents set pause_reason = ${paused ? (agent.pause_reason ?? 'admin') : null},
      updated_at = clock_timestamp() where id = ${id}`;
    await holdAgentPlan(tx, workspaceId, id, paused);
    // One automation, one switch: a plan of its own that was paused resumes with it.
    const plan = paused ? undefined : await agentPlan(tx, workspaceId, id);
    if (plan?.status === 'paused') await setPlanPause(tx, workspaceId, plan, 'active');
    return { paused };
  }

  private async accessFor(
    tx: Tx,
    workspace: string,
    definition: VoiceAgentDefinition,
    agentId?: string,
    proposal?: ProposalRow,
  ) {
    const checked = requireDefinition(await this.checkInTransaction(tx, workspace, definition));
    const owners: CustomerAuthority['owners'] = Object.create(null);
    const memberActions = definition.actions.flatMap((action) =>
      customerAccountIds(action).map((id) => ({ action, id })),
    );
    const tools = memberActions.length ? await installedTools(tx, this.options.catalog) : [];
    for (const { action, id } of memberActions) {
      const tool = tools.find(
        (tool) => calendarOwnerTool(tool) && (action.kind !== 'tool' || action.tool === tool.name),
      );
      const connection =
        tool && (await calendarOwnerConnection(tx, workspace, tool.installationId, id));
      if (!tool || !connection)
        throw new AppError(
          422,
          'account_owner_unavailable',
          'The calendar account owner must connect their account.',
        );
      owners[action.kind === 'find_times' ? timeOwnerKey(action, id) : action.name] = {
        id,
        name: connection.owner.name ?? id,
        sourceAccountId: connection.source_account_id,
        installationId: tool.installationId,
      };
    }
    const impact = agentId ? await voiceAutomationImpact(tx, workspace, agentId) : null;
    const accounts = Object.entries(owners).map(([action, { name: _name, ...owner }]) => [
      action,
      owner,
    ]);
    const use = voiceAccessScope(definition, checked.contracts, accounts, {
      lines: impact ? impact.lines : [],
      followUps: impact ? impact.bindings : [],
      outbound: impact ? impact.outbound : '',
    });
    const maxSeconds = definition.voice.maxSeconds;
    const scope = requestHash({ use, maxSeconds });
    const access: Record<string, string> = Object.create(null);
    const missing: { id: string; name: string }[] = [];
    const declined: string[] = [];
    const members = new Map(Object.values(owners).map((owner) => [owner.id, owner.name]));
    for (const [id, name] of members) {
      const current = proposal?.account_decisions?.[id];
      if (current && !current.allowed) {
        declined.push(name);
        continue;
      }
      if (current?.scope === scope && !current.revokedAt && proposal) {
        access[id] = proposal.id;
        continue;
      }
      const [prior] = agentId
        ? await tx<{ id: string; decision: AccountDecision }[]>`
          select p.id,p.account_decisions->${id}::text as decision from voice_agent_proposals p
          where p.workspace_id=${workspace} and p.agent_id=${agentId}
            and p.published_version_id is not null and p.account_decisions->${id}::text->>'allowed'='true'
          order by p.account_decisions->${id}::text->>'at' desc,p.id desc limit 1`
        : [];
      if (
        prior?.decision.use === use &&
        maxSeconds <= prior.decision.maxSeconds &&
        !prior.decision.revokedAt
      )
        access[id] = prior.id;
      else missing.push({ id, name });
    }
    return {
      contracts: { tools: checked.contracts, owners, access },
      disclosure: checked.disclosure,
      scope,
      use,
      maxSeconds,
      missing,
      declined,
      impact,
    };
  }

  /** Compute the decision errors once, for both presentation and mutation. */
  private async publicationActions(
    tx: Tx,
    caller: Caller,
    review: Awaited<ReturnType<VoiceAgents['accessFor']>>,
    agent: AgentRow | undefined,
    proposal: ProposalRow | undefined,
    options: {
      authoringMember?: string;
      ownerDecision?: boolean;
      reviewImpact?: string;
      requestId?: string;
      repeatRequest?: boolean;
    } = {},
  ) {
    const errors: Partial<Record<PublicationAction, AppError>> = {};
    const deny = (action: PublicationAction, error: AppError) => {
      errors[action] ??= error;
    };
    const denyDecisions = (error: AppError) => {
      for (const action of ['publish', 'request', 'allow', 'decline'] as const) deny(action, error);
    };
    if (!options.authoringMember && !options.ownerDecision) {
      const error = decisionError(caller);
      if (error) {
        denyDecisions(error);
        deny('review', error);
      }
    }
    if (
      proposal &&
      !this.canReadProposal(caller, proposal) &&
      !(options.authoringMember && proposal.proposed_by.id === caller.actor.id)
    ) {
      const error = notFound('voice agent proposal');
      denyDecisions(error);
      deny('review', error);
    }
    if (agent?.pause_reason === 'archived')
      denyDecisions(new AppError(409, 'voice_agent_archived', 'This voice agent is archived'));
    if (
      proposal?.published_version_id ||
      (proposal && proposal.base_version_id !== (agent?.active_version_id ?? null))
    )
      denyDecisions(new AppError(409, 'build_target_changed', 'Open the current Voice review.'));
    const expectedImpact = proposal?.expected_impact ?? options.reviewImpact;
    if (expectedImpact && review.impact?.revision !== expectedImpact)
      denyDecisions(
        new AppError(
          409,
          'voice_uses_changed',
          'Read the Voice and its current uses before preparing another review.',
        ),
      );

    const notPublisher = proposal && publisherError(caller, proposal, options.ownerDecision);
    if (notPublisher) {
      deny('publish', notPublisher);
      deny('request', notPublisher);
    }
    const member = options.authoringMember ?? caller.userId;
    if (review.declined.length) {
      const error = new AppError(
        409,
        'voice_access_declined',
        'An account owner declined this use.',
      );
      deny('publish', error);
      deny('request', error);
    }
    const otherOwners = review.missing.some(({ id }) => id !== member);
    if (otherOwners)
      deny(
        'publish',
        new AppError(
          409,
          'voice_consent_required',
          'Confirm access to the private account before publishing.',
        ),
      );
    if (!otherOwners || (proposal?.access_requested_by && !options.repeatRequest))
      deny(
        'request',
        new AppError(
          409,
          'voice_access_not_required',
          'There is no outstanding request for another owner.',
        ),
      );
    if (!(await readWorkspaceBindings(tx, caller.workspaceId)))
      deny(
        'publish',
        new AppError(
          422,
          'workspace_setup_required',
          'Complete workspace schema setup before publishing a voice agent.',
        ),
      );
    if (agent?.active_version_id && review.impact?.outbound) {
      const previous = await loadCustomerVersion(tx, agent.active_version_id);
      const others = sameVoiceAccountUse(previous, {
        definition: proposal?.definition ?? previous.definition,
        contracts: review.contracts,
      })
        ? []
        : await plansCallingForOthers(
            tx,
            caller.workspaceId,
            agent.id,
            voiceOwners(review.contracts),
          );
      if (others.length)
        deny(
          'publish',
          new AppError(
            409,
            'voice_linked_access_changed',
            `These plans call with this voice agent for another member, and would stop calling: ${others.map(({ name }) => name).join(', ')}. Change who they act for first, or use a separate voice agent.`,
            { plans: others },
          ),
        );
    }
    if (
      !proposal?.access_requested_by ||
      !caller.userId ||
      proposal.account_decisions[caller.userId] ||
      !review.missing.some(({ id }) => id === caller.userId)
    ) {
      const error = forbidden(
        'Only the requested account owner can decide on the exact Voice review.',
      );
      deny('allow', error);
      deny('decline', error);
    }
    if (!options.requestId) deny('review', notFound('automation request'));
    return errors;
  }

  async publicationReview(
    tx: Tx,
    caller: Caller,
    definition: VoiceAgentDefinition,
    agentId?: string,
    options: {
      proposal?: ProposalRow;
      target?: VoiceEditTarget;
      requestId?: string;
      /** Why a build can't be decided now; its open request can still be reviewed. */
      unavailable?: string;
    } = {},
  ): Promise<VoicePublicationReview> {
    const { proposal, target, unavailable } = options;
    let { requestId } = options;
    if (proposal && !requestId) {
      const [request] = await tx<{ id: string }[]>`select a.id from automation_requests a
          where a.workspace_id=${caller.workspaceId} and a.voice_receipt->>'revision'=${proposal.id} and a.cancelled_at is null
          and ${automationDecisionAudience(tx, caller.staff || caller.apiKey ? null : (caller.person?.id ?? null), caller.scopes.includes('admin'))} limit 1`;
      requestId = request?.id;
    }
    try {
      const agent = agentId ? await loadAgent(tx, agentId) : undefined;
      // A build is reviewed as a proposal the caller would create, without persisting it.
      const candidate = proposal ?? {
        id: '',
        proposed_by: caller.actor,
        proposed_by_staff: !!caller.staff,
        expected_impact: target?.expectedImpact ?? null,
        definition,
        base_version_id: target ? target.expectedVersionId : (agent?.active_version_id ?? null),
        published_version_id: null,
        access_requested_by: null,
        account_decisions: {},
      };
      const review = await this.accessFor(tx, caller.workspaceId, definition, agentId, proposal);
      const errors = await this.publicationActions(tx, caller, review, agent, candidate, {
        requestId,
      });
      return {
        accessDigest: review.scope,
        missingOwners: review.missing,
        declinedOwners: review.declined,
        requested: !!proposal?.access_requested_by,
        impactDigest: review.impact?.revision ?? null,
        actions: publicationDecisions(
          (action) => (action === 'review' ? undefined : unavailable) ?? errors[action]?.code,
        ),
        ...(requestId ? { requestId } : {}),
        baseVersionId: candidate.base_version_id,
        lines: review.impact
          ? review.impact.lines.map(({ number }) => number).filter((number) => number !== null)
          : [],
        followUps: review.impact?.bindings.length ?? 0,
        outbound: review.impact?.outboundCount ?? 0,
        ...(errors.publish?.status === 422
          ? { blocker: { code: errors.publish.code, text: errors.publish.message } }
          : {}),
      };
    } catch (error) {
      if (!(error instanceof AppError) || error.status !== 422) throw error;
      const canReview =
        requestId &&
        !decisionError(caller) &&
        (!proposal || this.canReadProposal(caller, proposal));
      return {
        accessDigest: null,
        missingOwners: [],
        declinedOwners: [],
        requested: false,
        impactDigest: null,
        actions: publicationDecisions((action) =>
          action === 'review' && canReview ? undefined : error.code,
        ),
        ...(requestId ? { requestId } : {}),
        lines: [],
        followUps: 0,
        outbound: 0,
        blocker: { code: error.code, text: error.message },
      };
    }
  }

  async proposalReview(tx: Tx, caller: Caller, id: string, revision: string) {
    const proposal = await this.loadProposal(tx, id, revision);
    if (!proposal || !this.canReadProposal(caller, proposal)) return undefined;
    return this.publicationReview(tx, caller, proposal.definition, id, { proposal });
  }

  private async recordAccess(
    tx: Tx,
    proposal: string,
    actor: Actor,
    review: Pick<AccountDecision, 'scope' | 'use' | 'maxSeconds'>,
    allowed: boolean,
    memberId = actor.id,
  ) {
    const decision = {
      actor,
      scope: review.scope,
      use: review.use,
      maxSeconds: review.maxSeconds,
      allowed,
      at: new Date().toISOString(),
    };
    await tx`update voice_agent_proposals
      set account_decisions=account_decisions || jsonb_build_object(${memberId}::text,${tx.json(decision)}::jsonb)
      where id=${proposal}`;
    return decision;
  }

  async requestAccessInTransaction(
    tx: Tx,
    caller: Caller,
    id: string,
    proposalId: string,
    digest?: string,
  ) {
    requireDecision(caller);
    const { agent, proposal } = await this.publicationCandidate(tx, caller, id, proposalId);
    const review = await this.accessFor(tx, caller.workspaceId, proposal.definition, id, proposal);
    // The Ask button is hidden once requested, but a retried mutation is still valid.
    const errors = await this.publicationActions(tx, caller, review, agent, proposal, {
      repeatRequest: true,
    });
    if (errors.request) throw errors.request;
    if (review.missing.some((owner) => owner.id === caller.userId)) {
      if (digest !== review.scope)
        throw new AppError(
          409,
          'voice_consent_required',
          'Confirm access to your own account before requesting access from another member.',
        );
      await this.recordAccess(tx, proposal.id, caller.actor, review, true);
    }
    await tx`update voice_agent_proposals set access_requested_by=coalesce(access_requested_by,${tx.json(caller.actor)})
      where id=${proposalId}`;
    await requestAccessNotice(
      tx,
      caller.workspaceId,
      'voice',
      proposalId,
      review.missing.filter(({ id }) => id !== caller.userId).map(({ id }) => id),
    );
    return { status: 'requested' };
  }

  decideAccess(by: Caller, id: string, proposalId: string, scope: string, allow: boolean) {
    return this.decision(by, false, async (tx, caller) => {
      const [request] = await tx<{ owner_id: string }[]>`select owner_id from automation_requests
        where workspace_id=${caller.workspaceId} and voice_receipt->>'revision'=${proposalId} and journey and cancelled_at is null`;
      if (request) await lockJobMember(tx, caller.workspaceId, request.owner_id);
      const { agent, proposal } = await this.publicationCandidate(tx, caller, id, proposalId);
      const review = await this.accessFor(
        tx,
        caller.workspaceId,
        proposal.definition,
        id,
        proposal,
      );
      const member = caller.userId;
      const prior = member && proposal.account_decisions[member];
      const errors = await this.publicationActions(tx, caller, review, agent, proposal);
      if (
        prior &&
        prior.allowed === allow &&
        prior.scope === scope &&
        scope === review.scope &&
        !proposal.published_version_id &&
        proposal.base_version_id === agent.active_version_id &&
        (!proposal.expected_impact || review.impact?.revision === proposal.expected_impact)
      )
        return { allowed: allow };
      const refused = errors[allow ? 'allow' : 'decline'];
      if (refused) throw refused;
      if (!member || review.scope !== scope)
        throw forbidden('Only the requested account owner can decide on the exact Voice review.');
      const decision = await this.recordAccess(tx, proposal.id, caller.actor, review, allow);
      // A setup on its way live finishes by itself after the same checks, or reports the refusal.
      if (await wakeSetup(tx, caller.workspaceId, { proposalId: proposal.id }, true))
        return { allowed: allow };
      if (allow) {
        const [journey] = await tx<
          { owner_id: string; note: string | null }[]
        >`select owner_id,note from automation_requests
          where workspace_id=${caller.workspaceId} and voice_receipt->>'revision'=${proposal.id} and journey and cancelled_at is null`;
        if (journey) {
          const updated = {
            ...proposal,
            account_decisions: { ...proposal.account_decisions, [member]: decision },
          };
          const remaining = await this.accessFor(
            tx,
            caller.workspaceId,
            proposal.definition,
            id,
            updated,
          );
          if (!remaining.missing.length && !remaining.declined.length) {
            // The owner's decision stands even when the draft cannot go live now.
            const publisher = await liveJobMember(tx, caller.workspaceId, journey.owner_id);
            if (publisher && publisher.role !== 'viewer')
              await unlessRefused(tx, (sp) =>
                this.commitPublication(sp, caller, id, proposalId, {
                  ownerDecision: true,
                  note: journey.note,
                }),
              );
          }
        }
      }
      return { allowed: allow };
    });
  }

  requestAccess(by: Caller, id: string, proposalId: string, digest?: string) {
    return this.decision(by, false, (tx, caller) =>
      this.requestAccessInTransaction(tx, caller, id, proposalId, digest),
    );
  }

  revokeAccess(by: Caller, id: string, versionId: string) {
    return this.decision(by, false, async (tx, caller) => {
      const member = caller.userId;
      if (!member) throw forbidden('The account owner must withdraw access.');
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [version] = await tx<Pick<VersionRow, 'contracts'>[]>`
        select contracts from voice_agent_versions
        where workspace_id=${caller.workspaceId} and agent_id=${id} and id=${versionId}`;
      const consentId = version?.contracts.access?.[member];
      if (!consentId) throw notFound('Voice account authorization');
      await tx`update voice_agent_proposals
        set account_decisions=jsonb_set(account_decisions,array[${member},'revokedAt'],to_jsonb(clock_timestamp()))
        where workspace_id=${caller.workspaceId} and id=${consentId}
          and account_decisions->${member}::text->>'revokedAt' is null`;
      return { revoked: true };
    });
  }

  restore(by: Caller, id: string, versionId: string, baseVersionId: string) {
    return this.decision(by, false, async (tx, caller) => {
      await lockJobConfiguration(tx, caller.workspaceId, true);
      const [previous] = await tx<{ definition: VoiceAgentDefinition }[]>`
        select definition from voice_agent_versions
        where workspace_id=${caller.workspaceId} and agent_id=${id} and id=${versionId}
          and id<>${baseVersionId}`;
      if (!previous) throw notFound('previous published version');
      const saved = await this.propose(tx, caller, previous.definition, {
        id,
        expectedVersionId: baseVersionId,
      });
      return { proposalId: saved.updatedAt };
    });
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
