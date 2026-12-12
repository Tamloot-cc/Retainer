import { randomUUID } from 'node:crypto';
import {
  type Actor,
  customerAgentDefinition,
  sameActor,
  WORKSPACE_ROLE_SCOPES,
} from '@retainer/shared';
import { z } from 'zod';
import { agentAccessOf } from '../agent-runtime/access.js';
import { turnCancelled } from '../agent-runtime/turns.js';
import type { Caller } from '../caller.js';
import { requireDefinition } from '../customer-agents/definition.js';
import { type CustomerAgents, requireCustomerWrite } from '../customer-agents/service.js';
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
import { currentCliRole } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { admitStaff, staffOwner, staffReviewScope } from '../db/platform-admin.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { lockPerson, recheckBrowserWrite } from '../memory/profiles.js';
import { proposeInputSchema, type Routines } from '../routines/service.js';
import { getSchema } from '../schema/compiled.js';
import {
  createViewBuildSchema,
  createViewInTransaction,
  editViewBuildSchema,
  inspectViewBuild,
  loadView,
  prepareViewBuild,
  resolveViewBuild,
  type StoredViewBuild,
  updateViewInTransaction,
  viewBuildSettings,
} from '../views/service.js';

const revision = z.strictObject({
  id: z.uuid(),
  expectedUpdatedAt: z.iso.datetime(),
});
const dashboardDefinition = createDashboardSchema.pick({ name: true, program: true });
const routineDefinition = proposeInputSchema
  .omit({ manifest: true, code: true, routineId: true })
  .extend({ sourceId: z.uuid(), previewId: z.uuid().nullable().optional() });
const routineTarget = z.strictObject({ id: z.uuid(), expectedVersionId: z.uuid().nullable() });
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
const routineBuild = z.strictObject({
  feature: z.literal('routine'),
  definition: routineDefinition,
  target: routineTarget.optional(),
  ...draftLink,
});

const customerAgentBuild = z.strictObject({
  feature: z.literal('customer_agent'),
  definition: customerAgentDefinition,
  target: routineTarget.optional(),
  ...draftLink,
});

export const prepareBuildWithoutRoutineSchema = z.discriminatedUnion('feature', [
  dashboardBuild,
  viewBuild,
  customerAgentBuild,
]);
export const prepareBuildSchema = z.discriminatedUnion('feature', [
  dashboardBuild,
  viewBuild,
  routineBuild,
  customerAgentBuild,
]);

type Prepare = z.infer<typeof prepareBuildSchema>;
type Target = z.infer<typeof revision> | z.infer<typeof routineTarget>;
type Definition =
  | z.infer<typeof dashboardDefinition>
  | StoredViewBuild
  | z.infer<typeof routineDefinition>
  | z.infer<typeof customerAgentDefinition>;
type Feature = Prepare['feature'];

export const buildAction = z.enum(['pin', 'save_view', 'update', 'save_as_new', 'propose']);
type Action = z.infer<typeof buildAction>;
type Receipt = {
  draftId: string;
  action: Action;
  savedId: string;
  revision: string;
  reviewer: Actor;
  keptAt: string;
};
const receiptWithoutSavedItem = ({ draftId, action, keptAt }: Receipt) => ({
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
  receipt: Receipt | null;
};

export type BuildSurface = 'chat' | 'mcp' | 'rest';
type Access = { reviewScope: string; chatId: string | null };

const targetRevision = (target: Target) =>
  'expectedVersionId' in target ? target.expectedVersionId : target.expectedUpdatedAt;

const canRead = ({ scopes }: Caller) => scopes.includes('read') || scopes.includes('admin');
const canWrite = ({ scopes }: Caller) => scopes.includes('write') || scopes.includes('admin');

export function canBuild(caller: Caller, surface: BuildSurface, accounts: boolean) {
  if (caller.run || caller.installation || caller.routine || caller.agent?.task) return false;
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
    const [chat] = await tx<{ owner: string; person_id: string | null; access_kind: string }[]>`
      select owner, person_id, access_kind from agent_sessions where id = ${binding.sessionId}
      and kind = 'chat' and (client = 'web' or (${accounts} and client in ('cli', 'whatsapp')))
      and status = 'open' for share`;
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
    private routines?: Routines,
    private customerAgents?: CustomerAgents,
  ) {}

  private customerService() {
    if (!this.customerAgents)
      throw new AppError(503, 'customer_agents_unavailable', 'Customer agents are unavailable');
    return this.customerAgents;
  }

  private routineService() {
    if (!this.routines) throw new AppError(503, 'routines_unavailable', 'Routines are unavailable');
    return this.routines;
  }

  private async targetDetails(
    tx: Tx,
    caller: Caller,
    feature: Feature,
    id: string,
    delegated: boolean,
  ): Promise<TargetDetails> {
    if (feature === 'customer_agent') return this.customerService().target(tx, id);
    if (feature === 'routine') return this.routineService().buildTarget(tx, id);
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
    if (feature === 'routine' && !this.routines) return null;
    try {
      return await this.targetDetails(tx, caller, feature, id, delegated);
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        (error.status !== 404 && error.code !== 'routine_archived')
      )
        throw error;
      return null;
    }
  }

  private routinePreview(
    tx: Tx,
    caller: Caller,
    definition: z.infer<typeof routineDefinition>,
    target: Target | null | undefined,
    scope: string,
    preparingActor: Actor,
  ) {
    return this.routineService().draftInTransaction(
      tx,
      caller,
      definition.sourceId,
      { previewId: definition.previewId ?? undefined, routineId: target?.id },
      { actor: preparingActor, personId: scope.startsWith('user:') ? scope.slice(5) : null },
    );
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
      const result = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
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
          const saved = await this.targetDetails(tx, caller, input.feature, input.target.id, true);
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
        let checkedUntil: string | null = null;
        if (input.feature === 'dashboard') {
          definition = {
            ...input.definition,
            program: storedDashboardProgram(tx, input.definition.program, schema),
          };
          summary = dashboard ? { queries: dashboard.queries, warnings: dashboard.problems } : {};
        } else if (input.feature === 'customer_agent') {
          // A CLI login holds only `read`. Storing a draft changes nothing until a person
          // keeps it, so its person's current role decides and no elevation is needed.
          const role =
            surface === 'rest' && caller.cli
              ? await currentCliRole(tx, caller.workspaceId, caller.cli)
              : undefined;
          requireCustomerWrite(role ? { ...caller, scopes: WORKSPACE_ROLE_SCOPES[role] } : caller);
          definition = input.definition;
          const checked = requireDefinition(
            await this.customerService().checkInTransaction(tx, caller.workspaceId, definition),
          );
          summary = { warnings: checked.warnings, disclosure: checked.disclosure };
        } else if (input.feature === 'routine') {
          definition = input.definition;
          const checked = await this.routinePreview(
            tx,
            caller,
            input.definition,
            input.target,
            access.reviewScope,
            caller.actor,
          );
          if (checked.problems.length)
            throw new AppError(422, 'invalid_routine', 'The routine does not pass its checks', {
              problems: checked.problems,
            });
          if (!checked.checkedUntil)
            throw new AppError(
              422,
              'not_validated',
              'Validate the checked source against current types before preparing',
            );
          if (input.definition.previewId && !checked.preview?.available)
            throw new AppError(
              422,
              'preview_unavailable',
              'The attached dry run could not be verified',
            );
          checkedUntil = checked.checkedUntil;
          const preview = checked.preview;
          summary = {
            count: checked.count,
            dryRun:
              preview === null
                ? 'not_attached'
                : !preview.available
                  ? 'unavailable'
                  : !preview.done
                    ? 'pending'
                    : preview.runs.some((run) => run.status !== 'succeeded')
                      ? 'failed'
                      : 'complete',
          };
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
        const turn = caller.agent;
        const liveTurn = turn
          ? tx`exists (select 1 from agent_turns where id = ${turn.turnId} and deadline > clock_timestamp())`
          : tx`true`;
        const [row] = await tx<{ expires_at: Date }[]>`
          insert into feature_build_drafts
            (id, workspace_id, chat_id, series_id, feature, review_scope, preparing_actor, title, definition, target, expires_at)
          select ${id}::uuid, ${caller.workspaceId}::uuid, ${access.chatId}::uuid, ${series}::uuid, ${input.feature},
            ${access.reviewScope}, ${tx.json(caller.actor)}, ${definition.name}, ${tx.json(jsonValue(definition))},
            ${input.target ? tx.json(input.target) : null}::jsonb,
            least(clock_timestamp() + interval '7 days', ${checkedUntil}::timestamptz)
          where ${liveTurn} returning expires_at`;
        if (!row) throw turnCancelled('The turn’s deadline passed before the draft was stored');
        return { title: definition.name, expiresAt: row.expires_at.toISOString(), summary, access };
      });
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

  private async receipt(tx: Tx, caller: Caller, draft: Draft, delegated: boolean) {
    const receipt = draft.receipt;
    if (!receipt) return null;
    if (!canRead(caller)) return receiptWithoutSavedItem(receipt);
    const exists =
      draft.feature === 'routine' && this.routines
        ? (
            await tx`select 1 from routine_versions where id = ${receipt.revision} and routine_id = ${receipt.savedId}`
          ).length > 0
        : !!(await this.readTarget(tx, caller, draft.feature, receipt.savedId, delegated));
    return exists ? receipt : receiptWithoutSavedItem(receipt);
  }

  status(caller: Caller, surface: BuildSurface, id: string) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const access = await prepareAccess(tx, caller, surface, this.accounts);
      const draft = await load(tx, id);
      if (!matches(draft, access, caller.actor)) throw notFound('build draft');
      const receipt = await this.receipt(tx, caller, draft, true);
      if (receipt) return { status: 'kept', receipt };
      return { status: draft.expired ? 'expired' : 'pending' };
    });
  }

  async review(caller: Caller, id: string, browser: boolean) {
    const scope = reviewScope(caller, this.accounts, browser);
    const result = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller, false);
      const draft = await visibleDraft(tx, id, scope, caller);
      const base = {
        draftId: id,
        title: draft.title,
        feature: draft.feature,
        expiresAt: draft.expires_at.toISOString(),
      };
      const receipt = await this.receipt(tx, caller, draft, false);
      if (receipt) return { ...base, status: 'kept' as const, receipt };
      if (!draft.definition || (draft.expired && !draft.chat_id))
        return { ...base, status: 'expired' as const };
      const schema = await getSchema(tx, caller.workspaceId);
      const saved =
        draft.target && (await this.readTarget(tx, caller, draft.feature, draft.target.id, false));
      const target = draft.target && {
        name: saved?.name,
        visibility: saved?.visibility,
        stale: saved?.revision !== targetRevision(draft.target),
      };
      const editable =
        saved &&
        (saved.visibility === 'workspace' ||
          (saved.createdBy && sameActor(saved.createdBy, caller.actor)));
      const actions: Action[] = [];
      if (canWrite(caller) && !draft.expired) {
        if (draft.feature === 'routine' || draft.feature === 'customer_agent') {
          if (!target?.stale) actions.push('propose');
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
        return {
          ...previewBase,
          customerAgent: draft.definition,
          disclosure: checked.disclosure,
          warnings: checked.warnings,
          problems: checked.problems,
          actions: checked.problems.length ? [] : actions,
        };
      }
      if ('sourceId' in draft.definition) {
        if (!this.routines)
          return {
            ...previewBase,
            problems: [{ message: 'Routines are currently unavailable' }],
            actions: [],
          };
        const { sourceId, name, description, summary, report, flow, previewId } = draft.definition;
        try {
          const checked = await this.routinePreview(
            tx,
            caller,
            draft.definition,
            draft.target,
            draft.review_scope,
            draft.preparing_actor,
          );
          const problems =
            checked.ok || checked.problems.length
              ? checked.problems
              : [
                  {
                    part: 'code',
                    message:
                      'This source needs a fresh type-check against current workspace types.',
                  },
                ];
          return {
            ...previewBase,
            routine: { sourceId, name, description, summary, report, flow, previewId, checked },
            problems,
            actions: checked.ok ? actions : [],
          };
        } catch (error) {
          if (!(error instanceof AppError) || error.status !== 404) throw error;
          return {
            ...previewBase,
            problems: [{ message: 'The checked routine source is no longer available.' }],
            actions: [],
          };
        }
      }
      if ('program' in draft.definition) {
        const resolved = translateDashboard(tx, draft.definition.program, schema, 'read');
        const issues = [
          ...resolved.issues,
          ...translateDashboard(tx, resolved.program, schema, 'store').issues,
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
    });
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
        throw notFound('customer agent draft');
      return draft.definition;
    });
  }

  keep(caller: Caller, id: string, action: Action, browser: boolean) {
    const scope = reviewScope(caller, this.accounts, browser);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      if (!canWrite(caller)) throw forbidden('You need write access to keep a draft');
      if (caller.staff) await admitStaff(tx, caller);
      else if (this.accounts) await lockPerson(tx, caller);
      const before = await visibleDraft(tx, id, scope, caller);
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
        draft.feature === 'routine' || draft.feature === 'customer_agent'
          ? action === 'propose'
          : draft.target
            ? action === 'save_as_new' || !!target
            : action === (draft.feature === 'dashboard' ? 'pin' : 'save_view');
      if (!allowed)
        throw new AppError(422, 'invalid_build_action', 'This action is unavailable for the draft');
      const schema = await getSchema(tx, caller.workspaceId);
      let saved: { id: string; updatedAt: string };
      const build = draft.chat_id ? { chatId: draft.chat_id, draftKey: `${id}:0:0` } : undefined;
      if ('voice' in draft.definition) {
        saved = await this.customerService().propose(
          tx,
          caller,
          draft.definition,
          draft.target && 'expectedVersionId' in draft.target ? draft.target : undefined,
        );
      } else if ('sourceId' in draft.definition) {
        const { previewId: _previewId, ...input } = draft.definition;
        const routineTarget =
          draft.target && 'expectedVersionId' in draft.target ? draft.target : null;
        const proposed = await this.routineService().proposeInTransaction(
          tx,
          caller,
          {
            ...input,
            ...(routineTarget ? { routineId: routineTarget.id } : {}),
          },
          build,
          routineTarget?.expectedVersionId,
          caller.staff ? draft.preparing_actor : undefined,
        );
        saved = { id: proposed.routineId, updatedAt: proposed.versionId };
      } else if ('program' in draft.definition) {
        const { program, issues } = translateDashboard(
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
          : await createViewInTransaction(
              tx,
              caller,
              view.preview.object,
              { ...input, visibility: caller.staff ? 'workspace' : 'private' },
              build,
            );
      }
      if (!build) {
        await tx`insert into feature_activity (workspace_id, feature, event, event_key, chat_id, target_id, actor_id)
          values (${caller.workspaceId}, ${draft.feature}, 'keep', ${id}, ${draft.chat_id}, ${draft.feature === 'routine' ? saved.updatedAt : saved.id}, ${agentAccessOf(caller, { keys: true })?.owner ?? caller.actor.id})
          on conflict do nothing`;
      }
      if (this.accounts) await recheckBrowserWrite(tx, caller);
      const receipt: Receipt = {
        draftId: id,
        action,
        savedId: saved.id,
        revision: saved.updatedAt,
        reviewer: caller.actor,
        keptAt: new Date().toISOString(),
      };
      await tx`update feature_build_drafts set receipt = ${tx.json(receipt)} where id = ${draft.series_id}`;
      return canRead(caller) ? receipt : receiptWithoutSavedItem(receipt);
    });
  }
}
