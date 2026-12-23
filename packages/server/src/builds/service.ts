import { randomUUID } from 'node:crypto';
import {
  type Actor,
  sameActor,
  type VoiceAgentDefinition,
  voiceAgentDefinition,
  WORKSPACE_ROLE_SCOPES,
} from '@retainer/shared';
import { z } from 'zod';
import { agentAccessOf } from '../agent-runtime/access.js';
import { turnCancelled } from '../agent-runtime/turns.js';
import { type Caller, readPerson } from '../caller.js';
import {
  checkDashboard,
  checkDashboardForBuild,
  createDashboardInTransaction,
  createDashboardSchema,
  readDashboardInTransaction,
  storedDashboardProgram,
  updateDashboardInTransaction,
} from '../dashboards/service.js';
import { translateDashboard } from '../dashboards/translate.js';
import { automationDecisionAudience, recordLiveParts } from '../db/automation-decisions.js';
import { currentCliRole } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { admitStaff, staffOwner, staffReviewScope } from '../db/platform-admin.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { lockPerson, recheckBrowserWrite } from '../memory/profiles.js';
import { getSchema } from '../schema/compiled.js';
import {
  createUndoableView,
  createViewBuildSchema,
  editViewBuildSchema,
  inspectViewBuild,
  loadView,
  prepareViewBuild,
  resolveViewBuild,
  type StoredViewBuild,
  updateViewInTransaction,
  viewBuildSettings,
} from '../views/service.js';
import {
  requireVoiceImpact,
  type VoiceEditTarget,
  voiceAutomationImpact,
} from '../voice-agents/automation-impact.js';
import { requireDefinition } from '../voice-agents/definition.js';
import { requireCustomerWrite, type VoiceAgents } from '../voice-agents/service.js';

const revision = z.strictObject({
  id: z.uuid(),
  expectedUpdatedAt: z.iso.datetime(),
});
const dashboardDefinition = createDashboardSchema.pick({ name: true, program: true });
const voiceAgentTarget = z.strictObject({ id: z.uuid(), expectedVersionId: z.uuid().nullable() });
const draftLink = { revisesDraftId: z.uuid().optional() };

const dashboardBuild = z.strictObject({
  feature: z.literal('dashboard'),
  definition: dashboardDefinition,
  target: revision.optional(),
  ...draftLink,
});
const viewBuild = z.strictObject({
  feature: z.literal('view'),
  definition: z.union([createViewBuildSchema, editViewBuildSchema]),
  target: revision.optional(),
  ...draftLink,
});

const voiceAgentBuild = z.strictObject({
  feature: z.literal('voice_agent'),
  definition: voiceAgentDefinition,
  target: voiceAgentTarget.optional(),
  ...draftLink,
});

export const prepareBuildSchema = z.discriminatedUnion('feature', [
  dashboardBuild,
  viewBuild,
  voiceAgentBuild,
]);

type Prepare = z.infer<typeof prepareBuildSchema>;
type Target = z.infer<typeof revision> | VoiceEditTarget;
type Definition =
  z.infer<typeof dashboardDefinition> | StoredViewBuild | z.infer<typeof voiceAgentDefinition>;
type Feature = Prepare['feature'];

export const buildAction = z.enum([
  'pin',
  'save_view',
  'update',
  'save_as_new',
  'propose',
  'publish',
  'request_access',
]);
type Action = z.infer<typeof buildAction>;
export type BuildReceipt = {
  draftId: string;
  action: Action;
  savedId: string;
  revision: string;
  reviewer: Actor;
  keptAt: string;
  staged?: true;
};
const receiptWithoutSavedItem = ({ draftId, action, keptAt }: BuildReceipt) => ({
  draftId,
  action,
  keptAt,
});

type Draft = {
  id: string;
  chat_id: string | null;
  series_id: string;
  feature: Feature;
  review_scope: string;
  preparing_actor: Actor;
  title: string;
  definition: Definition | null;
  target: Target | null;
  expires_at: Date;
  expired: boolean;
  receipt: BuildReceipt | null;
};

export type BuildSurface = 'chat' | 'mcp' | 'rest';
type Access = { reviewScope: string; chatId: string | null };

const targetRevision = (target: Target) =>
  'expectedVersionId' in target ? target.expectedVersionId : target.expectedUpdatedAt;

const canRead = ({ scopes }: Caller) => scopes.includes('read') || scopes.includes('admin');
const canWrite = ({ scopes }: Caller) => scopes.includes('write') || scopes.includes('admin');

export function canBuild(caller: Caller, surface: BuildSurface, accounts: boolean) {
  if (caller.run || caller.installation || caller.agent?.task) return false;
  if (caller.staff) return accounts && (surface === 'chat' || surface === 'rest');
  if (surface === 'chat') return !caller.cli || (accounts && !!caller.person);
  if (caller.agent || (surface === 'mcp' && caller.cli)) return false;
  return accounts ? !!caller.person && (surface === 'rest' || !caller.userId) : !!caller.apiKey;
}

export async function prepareAccess(
  tx: Tx,
  caller: Caller,
  surface: BuildSurface,
  accounts: boolean,
): Promise<Access> {
  if (!canBuild(caller, surface, accounts))
    throw forbidden('This connection cannot prepare a build');
  if (surface === 'chat') {
    const binding = caller.agent;
    if (!binding) throw forbidden('Build tools need an interactive chat turn');
    const keyActor = accounts ? undefined : (await requireKeyRead(tx, caller)).actor;
    if (caller.staff) await admitStaff(tx, caller);
    else if (accounts) await lockPerson(tx, caller);
    // Claim, cancel and delete lock the session FOR UPDATE. KEY SHARE fences them
    // while permitting parallel tools to update non-key chat associations after
    // taking the configuration lock, without upgrading a shared row lock.
    const [chat] = await tx<{ owner: string; person_id: string | null; access_kind: string }[]>`
      select owner, person_id, access_kind from agent_sessions where id = ${binding.sessionId}
      and kind = 'chat' and (client = 'web' or (${accounts} and client in ('cli', 'whatsapp')))
      and status = 'open' for key share`;
    await admitCaller(tx, caller);
    if (!chat) throw forbidden('Build tools need an open interactive chat');
    if (caller.staff) {
      if (chat.access_kind !== 'staff' || chat.owner !== staffOwner(caller.staff.userId))
        throw notFound('chat');
      return { chatId: binding.sessionId, reviewScope: staffReviewScope(caller.staff) };
    }
    if (accounts && (!chat.person_id || chat.person_id !== caller.person?.id))
      throw forbidden('This chat has no personal review destination');
    return {
      chatId: binding.sessionId,
      reviewScope: keyActor ? `key:${keyActor.type}:${keyActor.id}` : chat.owner,
    };
  }
  if (caller.staff) {
    await admitStaff(tx, caller);
    return { chatId: null, reviewScope: staffReviewScope(caller.staff) };
  }
  if (accounts) {
    const person = await lockPerson(tx, caller);
    if (person.check.kind === 'key') await requireKeyRead(tx, caller);
    if (person.check.kind === 'oauth') {
      const { subject, workspace, client } = person.check;
      const [grant] = await tx<{ scopes: string[] }[]>`
        select scopes from retainer_token_access(${subject}, ${workspace}, ${client})`;
      if (!grant?.scopes.some((scope) => scope === 'read' || scope === 'admin'))
        throw forbidden('This connection no longer has read access');
    }
    return { chatId: null, reviewScope: `user:${person.id}` };
  }
  await requireKeyRead(tx, caller);
  return { chatId: null, reviewScope: 'key-link' };
}

export async function requireKeyRead(tx: Tx, caller: Caller) {
  if (!caller.apiKey) throw forbidden('A workspace API key is required');
  const [key] = await tx<{ workspace_id: string; scopes: string[]; actor: Actor }[]>`
    select workspace_id, scopes, actor from retainer_lookup_api_key(${caller.apiKey.hash})`;
  if (
    key?.workspace_id !== caller.workspaceId ||
    !key.scopes.some((scope) => ['read', 'admin'].includes(scope))
  )
    throw forbidden('This connection no longer has read access');
  return key;
}

export function reviewScope(
  caller: Caller,
  accounts: boolean,
  browser: boolean,
  resource = 'build draft',
) {
  if (browser) {
    if (accounts && caller.staff && caller.actor.type === 'user')
      return staffReviewScope(caller.staff);
    if (accounts && caller.actor.type === 'user' && caller.userId) return `user:${caller.userId}`;
    if (!accounts && caller.apiKey) return `key:${caller.actor.type}:${caller.actor.id}`;
  }
  throw notFound(resource);
}

function matchesReviewScope(stored: string, scope: string, caller: Caller) {
  return (
    stored === scope ||
    (stored === 'key-link' && caller.actor.type === 'user' && scope.startsWith('key:'))
  );
}

async function load(tx: Tx, id: string): Promise<Draft> {
  const [draft] = await tx<Draft[]>`
    select d.id, d.chat_id, d.series_id, d.feature, d.review_scope, d.preparing_actor, d.title,
      d.definition, d.target, d.expires_at, d.expires_at <= clock_timestamp() as expired, s.receipt
    from feature_build_drafts d join feature_build_drafts s on s.id = d.series_id
    left join agent_sessions chat on chat.id = d.chat_id
    where d.id = ${id} and (d.chat_id is null or chat.status = 'open')`;
  if (!draft) throw notFound('build draft');
  return draft;
}

function matches(draft: Draft, access: Access, actor: Actor) {
  return (
    draft.chat_id === access.chatId &&
    draft.review_scope === access.reviewScope &&
    sameActor(draft.preparing_actor, actor)
  );
}

async function visibleDraft(tx: Tx, id: string, scope: string, caller: Caller) {
  const draft = await load(tx, id);
  if (!matchesReviewScope(draft.review_scope, scope, caller)) throw notFound('build draft');
  return draft;
}

async function lockSeries(tx: Tx, id: string) {
  await tx`select id from feature_build_drafts where id = ${id} for update`;
}

export function buildPreviewLink(
  workspaceId: string,
  draftId: string,
  publicOrigin?: string,
  staff = false,
) {
  const previewPath = `/app${staff ? '/staff' : ''}/builds/${workspaceId}/${draftId}`;
  return publicOrigin
    ? { previewPath, previewUrl: new URL(previewPath, publicOrigin).href }
    : {
        previewPath,
        previewInstructions:
          'Open this path at your Retainer address. Operators can set RETAINER_PUBLIC_ORIGIN to return a full link.',
      };
}

function problems(error: AppError) {
  return (
    (error.details?.problems as { message: string }[] | undefined) ?? [
      { path: error.details?.path ?? 'draft', message: error.message },
    ]
  );
}

type TargetDetails = {
  name: string;
  revision: string | null;
  visibility?: 'workspace' | 'private';
  createdBy?: Actor;
};

export class FeatureBuilds {
  constructor(
    private sql: Sql,
    private accounts: boolean,
    private publicOrigin?: string,
    private voiceAgents?: VoiceAgents,
  ) {}

  private customerService() {
    if (!this.voiceAgents)
      throw new AppError(503, 'voice_agents_unavailable', 'Voice agents are unavailable');
    return this.voiceAgents;
  }

  private async targetDetails(
    tx: Tx,
    caller: Caller,
    feature: Feature,
    id: string,
    delegated: boolean,
  ): Promise<TargetDetails> {
    if (feature === 'voice_agent') return this.customerService().target(tx, id);
    if (feature === 'dashboard') {
      const dashboard = await readDashboardInTransaction(tx, caller, id, delegated);
      return { ...dashboard, revision: dashboard.updatedAt };
    }
    const { row } = await loadView(tx, await getSchema(tx, caller.workspaceId), caller, id);
    return {
      name: row.name,
      revision: row.updated_at.toISOString(),
      visibility: row.visibility,
      createdBy: row.created_by,
    };
  }

  private async readTarget(
    tx: Tx,
    caller: Caller,
    feature: Feature,
    id: string,
    delegated: boolean,
  ) {
    try {
      return await this.targetDetails(tx, caller, feature, id, delegated);
    } catch (error) {
      if (!(error instanceof AppError) || error.status !== 404) throw error;
      return null;
    }
  }

  async prepare(caller: Caller, surface: BuildSurface, input: Prepare) {
    if (!canBuild(caller, surface, this.accounts) || (surface === 'chat' && !caller.agent))
      throw forbidden('This connection cannot prepare a build');
    try {
      // The live checker executes independent guarded reads. The program is checked and
      // translated again under the insertion transaction's schema lock.
      const dashboard =
        input.feature === 'dashboard'
          ? await checkDashboardForBuild(this.sql, caller, input.definition.program)
          : undefined;
      if (dashboard?.blocking.length) return { ok: false as const, problems: dashboard.blocking };
      const id = randomUUID();
      const result = await inWorkspace(
        this.sql,
        caller.workspaceId,
        async (tx) => {
          await lockSchemaShared(tx, caller.workspaceId);
          // Resolve the binding before using any existing draft, then recheck it
          // after validation and waits immediately before persisting.
          const access = await prepareAccess(tx, caller, surface, this.accounts);
          let series: string = id;
          if (input.revisesDraftId) {
            const prior = await load(tx, input.revisesDraftId);
            if (!matches(prior, access, caller.actor)) throw notFound('build draft');
            await lockSeries(tx, prior.series_id);
            const draft = await load(tx, prior.id);
            if (draft.receipt)
              throw new AppError(409, 'build_kept', 'Read the kept instance and prepare an edit');
            if (
              draft.feature !== input.feature ||
              draft.target?.id !== input.target?.id ||
              (draft.target &&
                input.target &&
                targetRevision(draft.target) !== targetRevision(input.target))
            )
              throw new AppError(
                409,
                'build_revision_mismatch',
                'A revision must keep the original feature and target',
              );
            series = draft.series_id;
          }
          if (input.target) {
            const saved = await this.targetDetails(
              tx,
              caller,
              input.feature,
              input.target.id,
              true,
            );
            if (saved.revision !== targetRevision(input.target))
              throw new AppError(
                409,
                'build_target_changed',
                'Read the latest target before preparing an edit',
              );
          }
          const schema = await getSchema(tx, caller.workspaceId);
          let definition: Definition;
          let summary: object;
          if (input.feature === 'dashboard') {
            definition = {
              ...input.definition,
              program: await storedDashboardProgram(tx, input.definition.program, schema),
            };
            summary = dashboard ? { queries: dashboard.queries, warnings: dashboard.problems } : {};
          } else if (input.feature === 'voice_agent') {
            // A CLI login holds only `read`. Storing a draft changes nothing until a person
            // keeps it, so its person's current role decides and no elevation is needed.
            const role =
              surface === 'rest' && caller.cli
                ? await currentCliRole(tx, caller.workspaceId, caller.cli)
                : undefined;
            requireCustomerWrite(
              role ? { ...caller, scopes: WORKSPACE_ROLE_SCOPES[role] } : caller,
            );
            definition = input.definition;
            const checked = requireDefinition(
              await this.customerService().checkInTransaction(tx, caller.workspaceId, definition),
            );
            summary = { warnings: checked.warnings, disclosure: checked.disclosure };
          } else {
            if (!input.target && !('object' in input.definition))
              throw new AppError(
                422,
                'invalid_view',
                'A new draft requires an object, name, and layout',
              );
            const view = await prepareViewBuild(tx, caller, schema, input.definition, input.target);
            definition = view.definition;
            summary = { count: view.count };
          }
          // Recheck the deadline after validation and any wait on the series lock.
          await prepareAccess(tx, caller, surface, this.accounts);
          const target =
            input.feature === 'voice_agent' && input.target
              ? {
                  ...input.target,
                  expectedImpact: (
                    await voiceAutomationImpact(tx, caller.workspaceId, input.target.id)
                  ).revision,
                }
              : input.target;
          const row = await this.insertDraft(
            tx,
            caller,
            access,
            id,
            series,
            input.feature,
            definition,
            target,
          );
          return {
            title: definition.name,
            expiresAt: row.expires_at.toISOString(),
            summary,
            access,
          };
        },
        readPerson(caller)?.id,
      );
      return {
        ok: true as const,
        draftId: id,
        feature: input.feature,
        title: result.title,
        expiresAt: result.expiresAt,
        summary: result.summary,
        ...buildPreviewLink(caller.workspaceId, id, this.publicOrigin, !!caller.staff),
        ...(result.access.reviewScope === 'key-link'
          ? {
              reviewAccess:
                'Anyone with this link and a user browser key in this workspace can review it.',
            }
          : {}),
      };
    } catch (error) {
      if (!(error instanceof AppError) || error.status !== 422) throw error;
      return { ok: false as const, problems: problems(error) };
    }
  }

  private async insertDraft(
    tx: Tx,
    caller: Caller,
    access: Access,
    id: string,
    series: string,
    feature: Feature,
    definition: Definition,
    target?: Target,
  ) {
    const turn = caller.agent;
    const liveTurn = turn
      ? tx`exists (select 1 from agent_turns where id = ${turn.turnId} and deadline > clock_timestamp())`
      : tx`true`;
    const [row] = await tx<{ expires_at: Date }[]>`
      insert into feature_build_drafts
        (id, workspace_id, chat_id, series_id, feature, review_scope, preparing_actor, title, definition, target, expires_at)
      select ${id}::uuid, ${caller.workspaceId}::uuid, ${access.chatId}::uuid, ${series}::uuid, ${feature},
        ${access.reviewScope}, ${tx.json(caller.actor)}, ${definition.name}, ${tx.json(jsonValue(definition))},
        ${target ? tx.json(target) : null}::jsonb,
        clock_timestamp() + interval '7 days'
      where ${liveTurn} returning expires_at`;
    if (!row) throw turnCancelled('The turn’s deadline passed before the draft was stored');
    return row;
  }

  /** Durable review belongs to the member and can survive deletion of the Chat. */
  async prepareAutomationVoice(
    tx: Tx,
    caller: Caller,
    ownerId: string,
    definition: VoiceAgentDefinition,
    target?: VoiceEditTarget,
  ) {
    requireDefinition(
      await this.customerService().checkInTransaction(tx, caller.workspaceId, definition),
    );
    const id = randomUUID();
    await this.insertDraft(
      tx,
      caller,
      { chatId: null, reviewScope: `user:${ownerId}` },
      id,
      id,
      'voice_agent',
      definition,
      target,
    );
    return id;
  }

  /** Saves a request's voice draft as a proposal, ready to publish. Nothing goes live here. */
  async stageAutomationVoice(tx: Tx, person: Caller, id: string, userId: string) {
    await lockSeries(tx, id);
    const draft = await visibleDraft(tx, id, `user:${userId}`, person);
    if (draft.receipt) return draft.receipt;
    if (draft.expired || !draft.definition || !('voice' in draft.definition))
      throw new AppError(
        409,
        'automation_step_closed',
        'The voice agent draft expired. Prepare it again.',
      );
    const saved = await this.customerService().propose(
      tx,
      person,
      draft.definition,
      draft.target && 'expectedVersionId' in draft.target ? draft.target : undefined,
    );
    const receipt: BuildReceipt = {
      draftId: id,
      action: 'propose',
      savedId: saved.id,
      revision: saved.updatedAt,
      reviewer: person.actor,
      keptAt: new Date().toISOString(),
      staged: true,
    };
    await tx`update feature_build_drafts set receipt=${tx.json(receipt)} where id=${draft.series_id}`;
    return receipt;
  }

  async retireAutomationVoice(
    tx: Tx,
    workspaceId: string,
    id: string,
    cancel: boolean,
    savedReceipt?: BuildReceipt | null,
  ) {
    await lockSeries(tx, id);
    const [draft] = await tx<{ receipt: BuildReceipt | null }[]>`
      select receipt from feature_build_drafts where workspace_id=${workspaceId} and id=${id}`;
    const receipt = savedReceipt ?? draft?.receipt;
    if (receipt) {
      if (!cancel && !receipt.staged)
        throw new AppError(409, 'build_kept', 'Continue from this proposal or its publication.');
      const [withdrawn] =
        await tx`update voice_agent_proposals set withdrawn_at=coalesce(withdrawn_at,clock_timestamp())
        where workspace_id=${workspaceId} and id=${receipt.revision} and published_version_id is null returning id`;
      if (!cancel && !withdrawn)
        throw new AppError(409, 'build_kept', 'Continue from this proposal or its publication.');
    } else if (draft) {
      await tx`update feature_build_drafts set expires_at=clock_timestamp(),definition=null
        where workspace_id=${workspaceId} and id=${id}`;
    }
  }

  private async receipt(tx: Tx, caller: Caller, draft: Draft, delegated: boolean) {
    const receipt = draft.receipt;
    if (!receipt) return null;
    if (!canRead(caller)) return receiptWithoutSavedItem(receipt);
    const exists = !!(await this.readTarget(tx, caller, draft.feature, receipt.savedId, delegated));
    return exists ? receipt : receiptWithoutSavedItem(receipt);
  }

  private async publication(tx: Tx, draft: Draft, receipt: Partial<BuildReceipt>) {
    if (draft.feature !== 'voice_agent' || !receipt.savedId || !receipt.revision) return {};
    const [proposal] = await tx<
      { published_version_id: string | null; active_version_id: string | null; current: boolean }[]
    >`
      select p.published_version_id,a.active_version_id,p.base_version_id is not distinct from a.active_version_id as current
      from voice_agent_proposals p join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id
      where p.id=${receipt.revision} and a.id=${receipt.savedId} and p.withdrawn_at is null`;
    const voicePublication =
      proposal?.published_version_id && proposal.published_version_id === proposal.active_version_id
        ? { state: 'published' as const, versionId: proposal.published_version_id }
        : {
            state:
              proposal && !proposal.published_version_id && proposal.current
                ? ('awaiting_publication' as const)
                : ('changed' as const),
          };
    return { voicePublication };
  }

  status(caller: Caller, surface: BuildSurface, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const access = await prepareAccess(tx, caller, surface, this.accounts);
      const draft = await load(tx, id);
      if (!matches(draft, access, caller.actor)) throw notFound('build draft');
      const receipt = await this.receipt(tx, caller, draft, true);
      if (receipt)
        return {
          status: 'kept',
          receipt,
          ...(await this.publication(tx, draft, receipt)),
        };
      return { status: draft.expired ? 'expired' : 'pending' };
    });
  }

  async review(caller: Caller, id: string, browser: boolean) {
    const scope = reviewScope(caller, this.accounts, browser);
    // A draft filtered by `me` counts the reviewer's own records.
    const person = readPerson(caller);
    const result = await inWorkspace(
      this.sql,
      caller.workspaceId,
      async (tx) => {
        await lockSchemaShared(tx, caller.workspaceId);
        await admitStaff(tx, caller, false);
        if (person) await lockPerson(tx, caller);
        const draft = await visibleDraft(tx, id, scope, caller);
        const [journey] =
          draft.feature === 'voice_agent'
            ? await tx<
                { id: string }[]
              >`select a.id from automation_requests a where a.workspace_id=${caller.workspaceId}
              and a.voice_draft_id=${id} and a.cancelled_at is null
              and ${automationDecisionAudience(tx, caller.staff || caller.apiKey ? null : (caller.person?.id ?? null), caller.scopes.includes('admin'))}`
            : [];
        const base = {
          ...(journey && { automationRequestId: journey.id }),
          draftId: id,
          title: draft.title,
          feature: draft.feature,
          expiresAt: draft.expires_at.toISOString(),
        };
        const receipt = await this.receipt(tx, caller, draft, false);
        if (receipt) {
          const publicationReview =
            draft.feature === 'voice_agent' &&
            'savedId' in receipt &&
            'revision' in receipt &&
            typeof receipt.savedId === 'string' &&
            typeof receipt.revision === 'string'
              ? await this.customerService().proposalReview(
                  tx,
                  caller,
                  receipt.savedId,
                  receipt.revision,
                )
              : undefined;
          return {
            ...base,
            status: 'kept' as const,
            receipt,
            ...(await this.publication(tx, draft, receipt)),
            ...(publicationReview && { publicationReview }),
          };
        }
        if (!draft.definition || (draft.expired && !draft.chat_id))
          return { ...base, status: 'expired' as const };
        const schema = await getSchema(tx, caller.workspaceId);
        const saved =
          draft.target &&
          (await this.readTarget(tx, caller, draft.feature, draft.target.id, false));
        const target = draft.target && {
          name: saved?.name,
          visibility: saved?.visibility,
          stale:
            saved?.revision !== targetRevision(draft.target) ||
            ('expectedVersionId' in draft.target &&
              !!draft.target.expectedImpact &&
              draft.target.expectedImpact !==
                (await voiceAutomationImpact(tx, caller.workspaceId, draft.target.id)).revision),
        };
        const editable =
          saved &&
          (saved.visibility === 'workspace' ||
            (saved.createdBy && sameActor(saved.createdBy, caller.actor)));
        const actions: Action[] = [];
        if (canWrite(caller) && !draft.expired) {
          if (draft.feature === 'voice_agent') {
            if (!target?.stale) actions.push('publish');
          } else if (target) {
            if (!target.stale && editable) actions.push('update');
            actions.push('save_as_new');
          } else actions.push(draft.feature === 'dashboard' ? 'pin' : 'save_view');
        }
        const previewBase = {
          ...base,
          status: draft.expired ? ('expired' as const) : ('pending' as const),
          target,
        };
        if ('voice' in draft.definition) {
          const checked = await this.customerService().checkInTransaction(
            tx,
            caller.workspaceId,
            draft.definition,
          );
          const publicationReview = await this.customerService().publicationReview(
            tx,
            caller,
            draft.definition,
            draft.target?.id,
            {
              target:
                draft.target && 'expectedVersionId' in draft.target ? draft.target : undefined,
              requestId: journey?.id,
              unavailable: draft.expired
                ? 'build_expired'
                : target?.stale
                  ? 'build_target_changed'
                  : undefined,
            },
          );
          return {
            ...previewBase,
            voiceAgent: draft.definition,
            disclosure: checked.disclosure,
            warnings: checked.warnings,
            publicationReview,
            problems: checked.problems,
            actions: checked.problems.length ? [] : actions,
          };
        }
        if ('program' in draft.definition) {
          const resolved = await translateDashboard(tx, draft.definition.program, schema, 'read');
          const issues = [
            ...resolved.issues,
            ...(await translateDashboard(tx, resolved.program, schema, 'store')).issues,
          ];
          return {
            ...previewBase,
            program: resolved.program,
            problems: issues,
            actions: issues.length ? [] : actions,
          };
        }
        try {
          const view = await inspectViewBuild(tx, caller, schema, draft.definition);
          return {
            ...previewBase,
            view,
            problems: view.problems,
            actions: view.problems.length ? [] : actions,
          };
        } catch (error) {
          if (!(error instanceof AppError) || error.status !== 422) throw error;
          return { ...previewBase, problems: problems(error), actions: [] };
        }
      },
      person?.id,
    );
    if ('program' in result && typeof result.program === 'string' && !result.problems.length) {
      const checked = await checkDashboard(this.sql, caller, result.program);
      return { ...result, warnings: checked.problems };
    }
    return result;
  }

  customerPreview(caller: Caller, id: string, browser: boolean) {
    const scope = reviewScope(caller, this.accounts, browser);
    requireCustomerWrite(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      if (caller.staff) await admitStaff(tx, caller, false);
      else if (this.accounts) await lockPerson(tx, caller);
      const draft = await visibleDraft(tx, id, scope, caller);
      if (draft.expired || draft.receipt || !draft.definition || !('voice' in draft.definition))
        throw notFound('voice agent draft');
      return draft.definition;
    });
  }

  keep(
    caller: Caller,
    id: string,
    action: Action,
    browser: boolean,
    allowAccess?: string,
    reviewImpact?: string,
  ) {
    const scope = reviewScope(caller, this.accounts, browser);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      if (!canWrite(caller)) throw forbidden('You need write access to keep a draft');
      if (caller.staff) await admitStaff(tx, caller);
      else if (this.accounts) await lockPerson(tx, caller);
      const before = await visibleDraft(tx, id, scope, caller);
      if (before.feature === 'voice_agent')
        await lockJobConfiguration(tx, caller.workspaceId, true);
      if (before.chat_id)
        await tx`select id from agent_sessions where id = ${before.chat_id} for share`;
      await lockSeries(tx, before.series_id);
      const draft = await visibleDraft(tx, id, scope, caller);
      if (draft.receipt) {
        const receipt = await this.receipt(tx, caller, draft, false);
        if (draft.receipt.draftId === id && draft.receipt.action === action) return receipt;
        throw new AppError(409, 'build_kept', 'A version of this draft was already kept', {
          receipt,
        });
      }
      if (draft.expired || !draft.definition)
        throw new AppError(410, 'build_expired', 'Ask the agent to prepare the draft again');
      const target =
        action === 'update' && draft.target && 'expectedUpdatedAt' in draft.target
          ? draft.target
          : null;
      const allowed =
        draft.feature === 'voice_agent'
          ? action === 'propose' || action === 'publish' || action === 'request_access'
          : draft.target
            ? action === 'save_as_new' || !!target
            : action === (draft.feature === 'dashboard' ? 'pin' : 'save_view');
      if (!allowed)
        throw new AppError(422, 'invalid_build_action', 'This action is unavailable for the draft');
      const schema = await getSchema(tx, caller.workspaceId);
      let saved: { id: string; updatedAt: string; undo?: { id: string } };
      const build = draft.chat_id ? { chatId: draft.chat_id, draftKey: `${id}:0:0` } : undefined;
      if ('voice' in draft.definition) {
        if (draft.target && 'expectedVersionId' in draft.target && action !== 'propose') {
          if (!draft.target.expectedImpact && !reviewImpact)
            throw new AppError(
              409,
              'voice_uses_changed',
              'Refresh the Voice review before publishing.',
            );
          await requireVoiceImpact(tx, caller.workspaceId, draft.target.id, reviewImpact);
        }
        saved = await this.customerService().propose(
          tx,
          caller,
          draft.definition,
          draft.target && 'expectedVersionId' in draft.target ? draft.target : undefined,
        );
        if (action === 'publish') {
          const [journey] = await tx<
            { note: string | null }[]
          >`select note from automation_requests where workspace_id=${caller.workspaceId} and voice_draft_id=${id} and journey and cancelled_at is null`;
          await this.customerService().publishInTransaction(
            tx,
            caller,
            saved.id,
            saved.updatedAt,
            allowAccess,
            undefined,
            journey?.note,
          );
        } else if (action === 'request_access')
          await this.customerService().requestAccessInTransaction(
            tx,
            caller,
            saved.id,
            saved.updatedAt,
            allowAccess,
          );
      } else if ('program' in draft.definition) {
        const { program, issues } = await translateDashboard(
          tx,
          draft.definition.program,
          schema,
          'read',
        );
        if (issues.length)
          throw new AppError(422, 'invalid_dashboard', 'Dashboard program is invalid', {
            problems: issues,
          });
        const fields = { name: draft.definition.name, program, build };
        saved = target
          ? await updateDashboardInTransaction(tx, caller, target.id, {
              ...fields,
              expectedUpdatedAt: target.expectedUpdatedAt,
            })
          : await createDashboardInTransaction(tx, caller, {
              ...fields,
              visibility: caller.staff ? 'workspace' : 'private',
              chatId: caller.staff ? null : draft.chat_id,
            });
      } else {
        const view = await resolveViewBuild(tx, caller, schema, draft.definition);
        if (view.problems.length)
          throw new AppError(422, 'invalid_view', 'View settings are invalid', {
            problems: view.problems,
          });
        const input = viewBuildSettings(view.preview);
        saved = target
          ? await updateViewInTransaction(
              tx,
              schema,
              caller,
              target.id,
              { ...input, expectedUpdatedAt: target.expectedUpdatedAt },
              build,
            )
          : await createUndoableView(
              tx,
              caller,
              view.preview.object,
              { ...input, visibility: caller.staff ? 'workspace' : 'private' },
              build,
            );
      }
      if (!build) {
        await tx`insert into feature_activity (workspace_id, feature, event, event_key, chat_id, target_id, actor_id)
          values (${caller.workspaceId}, ${draft.feature}, 'keep', ${id}, ${draft.chat_id}, ${saved.id}, ${agentAccessOf(caller, { keys: true })?.owner ?? caller.actor.id})
          on conflict do nothing`;
      }
      if (this.accounts) await recheckBrowserWrite(tx, caller);
      const receipt: BuildReceipt = {
        draftId: id,
        action,
        savedId: saved.id,
        revision: saved.updatedAt,
        ...(saved.undo && { undo: saved.undo }),
        reviewer: caller.actor,
        keptAt: new Date().toISOString(),
      };
      await tx`update feature_build_drafts set receipt = ${tx.json(receipt)} where id = ${draft.series_id}`;
      if (draft.feature === 'voice_agent') {
        await tx`update automation_requests set voice_receipt=${tx.json(receipt)} where workspace_id=${caller.workspaceId} and voice_draft_id=${id} and journey and cancelled_at is null`;
        // Published above, before the request knew this receipt.
        await recordLiveParts(tx, caller.workspaceId, { proposalId: saved.updatedAt });
        await tx`update voice_agents v set chat_id=a.chat_id from automation_requests a where v.workspace_id=${caller.workspaceId} and v.id=${saved.id} and v.chat_id is null and a.workspace_id=v.workspace_id and a.voice_draft_id=${id} and a.journey and a.cancelled_at is null`;
        await tx`update agent_sessions s set automation_voice_ids=array_append(s.automation_voice_ids,${saved.id}::uuid)
          from automation_requests a where s.workspace_id=${caller.workspaceId} and a.workspace_id=s.workspace_id and a.voice_draft_id=${id} and a.journey and a.cancelled_at is null
          and s.id=a.chat_id and not (${saved.id}::uuid=any(s.automation_voice_ids))`;
      }
      return canRead(caller) ? receipt : receiptWithoutSavedItem(receipt);
    });
  }
}
