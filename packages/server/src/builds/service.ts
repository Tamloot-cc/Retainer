import { randomUUID } from 'node:crypto';
import { type Actor, sameActor } from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import {
  checkDashboard,
  createDashboardInTransaction,
  createDashboardSchema,
  readDashboardInTransaction,
  storedDashboardProgram,
  updateDashboardInTransaction,
} from '../dashboards/service.js';
import { translateDashboard } from '../dashboards/translate.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { lockPerson } from '../memory/profiles.js';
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
const draftLink = { revisesDraftId: z.uuid().optional() };

export const prepareBuildSchema = z.discriminatedUnion('feature', [
  z.strictObject({
    feature: z.literal('dashboard'), definition: dashboardDefinition, target: revision.optional(), ...draftLink,
  }),
  z.strictObject({
    feature: z.literal('view'), definition: z.union([createViewBuildSchema, editViewBuildSchema]),
    target: revision.optional(), ...draftLink,
  }),
]);

type Prepare = z.infer<typeof prepareBuildSchema>;
type Target = z.infer<typeof revision>;
type Definition = z.infer<typeof dashboardDefinition> | StoredViewBuild;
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

export type BuildSurface = 'chat' | 'mcp';
type Access = { reviewScope: string; chatId: string | null };

const canWrite = ({ scopes }: Caller) => scopes.includes('write') || scopes.includes('admin');

export function canBuild(caller: Caller, surface: BuildSurface, accounts: boolean) {
  if (caller.run || caller.installation || caller.routine || caller.cli || caller.agent?.task)
    return false;
  return surface === 'chat' || (!caller.agent &&
    (accounts ? !!caller.person && !caller.userId : !!caller.apiKey));
}

async function prepareAccess(tx: Tx, caller: Caller, surface: BuildSurface, accounts: boolean): Promise<Access> {
  if (!canBuild(caller, surface, accounts)) throw forbidden('This connection cannot prepare a build');
  if (surface === 'chat') {
    const binding = caller.agent;
    if (!binding) throw forbidden('Build tools need a web chat turn');
    const [chat] = await tx<{ owner: string; person_id: string | null }[]>`
      select owner, person_id from agent_sessions where id = ${binding.sessionId}
      and kind = 'chat' and client = 'web' and status = 'open' for share`;
    await admitCaller(tx, caller);
    if (!chat) throw forbidden('Build tools need an open web chat');
    if (accounts && (!chat.person_id || chat.person_id !== caller.person?.id))
      throw forbidden('This chat has no personal review destination');
    return { chatId: binding.sessionId, reviewScope: chat.owner };
  }
  if (accounts) {
    const person = await lockPerson(tx, caller);
    return { chatId: null, reviewScope: `user:${person.id}` };
  }
  if (!caller.apiKey) throw forbidden('A workspace API key is required');
  const [key] = await tx<{ workspace_id: string; scopes: string[] }[]>`
    select workspace_id, scopes from retainer_lookup_api_key(${caller.apiKey.hash})`;
  if (key?.workspace_id !== caller.workspaceId || !key.scopes.some((scope) => ['read', 'admin'].includes(scope)))
    throw forbidden('This connection no longer has read access');
  return { chatId: null, reviewScope: 'key-link' };
}

function reviewScope(caller: Caller, accounts: boolean, browser: boolean) {
  if (browser) {
    if (accounts && caller.actor.type === 'user' && caller.userId) return `user:${caller.userId}`;
    if (!accounts && caller.apiKey) return `key:${caller.actor.id}`;
  }
  throw notFound('build draft');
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
  return draft.chat_id === access.chatId && draft.review_scope === access.reviewScope &&
    sameActor(draft.preparing_actor, actor);
}

async function visibleDraft(tx: Tx, id: string, scope: string, caller: Caller) {
  const draft = await load(tx, id);
  if (draft.review_scope !== scope && !(draft.review_scope === 'key-link' && caller.actor.type === 'user' && scope.startsWith('key:'))) throw notFound('build draft');
  return draft;
}

async function lockSeries(tx: Tx, id: string) {
  await tx`select id from feature_build_drafts where id = ${id} for update`;
}

export function buildPreviewLink(workspaceId: string, draftId: string, publicOrigin?: string) {
  const previewPath = `/app/builds/${workspaceId}/${draftId}`;
  return publicOrigin ? { previewPath, previewUrl: new URL(previewPath, publicOrigin).href } : {
    previewPath,
    previewInstructions: 'Open this path at your Retainer address. Operators can set RETAINER_PUBLIC_ORIGIN to return a full link.',
  };
}

function problems(error: AppError) {
  return (error.details?.problems as { message: string }[] | undefined)
    ?? [{ path: error.details?.path ?? 'draft', message: error.message }];
}

async function targetDetails(tx: Tx, caller: Caller, feature: Feature, target: Target, delegated: boolean) {
  if (feature === 'dashboard') return readDashboardInTransaction(tx, caller, target.id, delegated);
  const { row } = await loadView(tx, await getSchema(tx, caller.workspaceId), caller, target.id);
  return { name: row.name, updatedAt: row.updated_at.toISOString(), visibility: row.visibility, createdBy: row.created_by };
}

async function readTarget(tx: Tx, caller: Caller, feature: Feature, target: Target, delegated: boolean) {
  try {
    return await targetDetails(tx, caller, feature, target, delegated);
  } catch (error) {
    if (!(error instanceof AppError) || error.status !== 404) throw error;
    return null;
  }
}

export class FeatureBuilds {
  constructor(private sql: Sql, private accounts: boolean, private publicOrigin?: string) {}

  async prepare(caller: Caller, surface: BuildSurface, input: Prepare) {
    if (!canBuild(caller, surface, this.accounts) || (surface === 'chat' && !caller.agent))
      throw forbidden('This connection cannot prepare a build');
    try {
      // The live checker executes independent guarded reads. The program is checked and
      // translated again under the insertion transaction's schema lock.
      const dashboard = input.feature === 'dashboard' && await checkDashboard(this.sql, caller, input.definition.program);
      const id = randomUUID();
      const result = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
        await lockSchemaShared(tx, caller.workspaceId);
        const access = await prepareAccess(tx, caller, surface, this.accounts);
        let series: string = id;
        if (input.revisesDraftId) {
          const prior = await load(tx, input.revisesDraftId);
          if (!matches(prior, access, caller.actor)) throw notFound('build draft');
          await lockSeries(tx, prior.series_id);
          const draft = await load(tx, prior.id);
          if (draft.receipt)
            throw new AppError(409, 'build_kept', 'Read the kept instance and prepare an edit');
          if (draft.feature !== input.feature || draft.target?.id !== input.target?.id ||
              draft.target?.expectedUpdatedAt !== input.target?.expectedUpdatedAt)
            throw new AppError(409, 'build_revision_mismatch', 'A revision must keep the original feature and target');
          series = draft.series_id;
        }
        if (input.target) {
          const saved = await targetDetails(tx, caller, input.feature, input.target, true);
          if (saved.updatedAt !== input.target.expectedUpdatedAt)
            throw new AppError(409, 'build_target_changed', 'Read the latest target before preparing an edit');
        }
        const schema = await getSchema(tx, caller.workspaceId);
        let definition: Definition;
        let summary: object;
        if (input.feature === 'dashboard') {
          definition = { ...input.definition, program: storedDashboardProgram(tx, input.definition.program, schema) };
          summary = dashboard ? { queries: dashboard.queries, warnings: dashboard.problems } : {};
        } else {
          if (!input.target && !('object' in input.definition))
            throw new AppError(422, 'invalid_view', 'A new draft requires an object, name, and layout');
          const view = await prepareViewBuild(tx, caller, schema, input.definition, input.target);
          definition = view.definition;
          summary = { count: view.count };
        }
        // Recheck the deadline after validation and any wait on the series lock.
        await prepareAccess(tx, caller, surface, this.accounts);
        const [row] = await tx<{ expires_at: Date }[]>`
          insert into feature_build_drafts
            (id, workspace_id, chat_id, series_id, feature, review_scope, preparing_actor, title, definition, target, expires_at)
          values (${id}, ${caller.workspaceId}, ${access.chatId}, ${series}, ${input.feature},
            ${access.reviewScope}, ${tx.json(caller.actor)}, ${definition.name}, ${tx.json(jsonValue(definition))},
            ${input.target ? tx.json(input.target) : null}, clock_timestamp() + interval '7 days')
          returning expires_at`;
        if (!row) throw new Error('Build draft insert returned no row');
        return { title: definition.name, expiresAt: row.expires_at.toISOString(), summary, access };
      });
      return {
        ok: true as const, draftId: id, feature: input.feature, title: result.title,
        expiresAt: result.expiresAt, summary: result.summary,
        ...buildPreviewLink(caller.workspaceId, id, this.publicOrigin),
        ...(result.access.reviewScope === 'key-link'
          ? { reviewAccess: 'Anyone with this link and a user browser key in this workspace can review it.' } : {}),
      };
    } catch (error) {
      if (!(error instanceof AppError) || error.status !== 422) throw error;
      return { ok: false as const, problems: problems(error) };
    }
  }

  private async receipt(tx: Tx, caller: Caller, draft: Draft, delegated: boolean) {
    const receipt = draft.receipt;
    if (!receipt) return null;
    const saved = await readTarget(tx, caller, draft.feature, {
      id: receipt.savedId, expectedUpdatedAt: receipt.revision,
    }, delegated);
    return saved ? receipt : { draftId: receipt.draftId, action: receipt.action, keptAt: receipt.keptAt };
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
      const draft = await visibleDraft(tx, id, scope, caller);
      const base = { draftId: id, title: draft.title, feature: draft.feature, expiresAt: draft.expires_at.toISOString() };
      const receipt = await this.receipt(tx, caller, draft, false);
      if (receipt) return { ...base, status: 'kept' as const, receipt };
      if (!draft.definition || (draft.expired && !draft.chat_id))
        return { ...base, status: 'expired' as const };
      const schema = await getSchema(tx, caller.workspaceId);
      const saved = draft.target && await readTarget(tx, caller, draft.feature, draft.target, false);
      const target = draft.target && { name: saved?.name, visibility: saved?.visibility,
        stale: saved?.updatedAt !== draft.target.expectedUpdatedAt };
      const editable = saved && (saved.visibility === 'workspace' || sameActor(saved.createdBy, caller.actor));
      const actions: Action[] = [];
      if (canWrite(caller) && !draft.expired) {
        if (target) {
          if (!target.stale && editable) actions.push('update');
          actions.push('save_as_new');
        } else actions.push(draft.feature === 'dashboard' ? 'pin' : 'save_view');
      }
      const previewBase = { ...base, status: draft.expired ? 'expired' as const : 'pending' as const, target };
      if ('program' in draft.definition) {
        const resolved = translateDashboard(tx, draft.definition.program, schema, 'read');
        const issues = [...resolved.issues, ...translateDashboard(tx, resolved.program, schema, 'store').issues];
        return { ...previewBase, program: resolved.program, problems: issues, actions: issues.length ? [] : actions };
      }
      try {
        const view = await inspectViewBuild(tx, caller, schema, draft.definition);
        return { ...previewBase, view, problems: view.problems, actions: view.problems.length ? [] : actions };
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

  keep(caller: Caller, id: string, action: Action, browser: boolean) {
    const scope = reviewScope(caller, this.accounts, browser);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      if (!canWrite(caller)) throw forbidden('You need write access to keep a draft');
      if (this.accounts) await lockPerson(tx, caller);
      const before = await visibleDraft(tx, id, scope, caller);
      if (before.chat_id) await tx`select id from agent_sessions where id = ${before.chat_id} for share`;
      await lockSeries(tx, before.series_id);
      const draft = await visibleDraft(tx, id, scope, caller);
      if (draft.receipt) {
        const receipt = await this.receipt(tx, caller, draft, false);
        if (draft.receipt.draftId === id && draft.receipt.action === action) return receipt;
        throw new AppError(409, 'build_kept', 'A version of this draft was already kept', { receipt });
      }
      if (draft.expired || !draft.definition) throw new AppError(410, 'build_expired', 'Ask the agent to prepare the draft again');
      const target = action === 'update' ? draft.target : null;
      if (draft.target
        ? action !== 'save_as_new' && !target
        : action !== (draft.feature === 'dashboard' ? 'pin' : 'save_view'))
        throw new AppError(422, 'invalid_build_action', 'This action is unavailable for the draft');
      const schema = await getSchema(tx, caller.workspaceId);
      let saved: { id: string; updatedAt: string };
      const build = draft.chat_id ? { chatId: draft.chat_id, draftKey: `${id}:0:0` } : undefined;
      if ('program' in draft.definition) {
        const { program, issues } = translateDashboard(tx, draft.definition.program, schema, 'read');
        if (issues.length) throw new AppError(422, 'invalid_dashboard', 'Dashboard program is invalid', { problems: issues });
        const fields = { name: draft.definition.name, program, build };
        saved = target
          ? await updateDashboardInTransaction(tx, caller, target.id, { ...fields, expectedUpdatedAt: target.expectedUpdatedAt })
          : await createDashboardInTransaction(tx, caller, { ...fields, visibility: 'private', chatId: draft.chat_id });
      } else {
        const view = await resolveViewBuild(tx, caller, schema, draft.definition);
        if (view.problems.length)
          throw new AppError(422, 'invalid_view', 'View settings are invalid', { problems: view.problems });
        const input = viewBuildSettings(view.preview);
        saved = target
          ? await updateViewInTransaction(tx, schema, caller, target.id, { ...input, expectedUpdatedAt: target.expectedUpdatedAt })
          : await createViewInTransaction(tx, caller, view.preview.object, { ...input, visibility: 'private' });
      }
      if (!build || draft.feature === 'view' && !target) {
        await tx`insert into feature_activity (workspace_id, feature, event, event_key, chat_id, target_id, actor_id)
          values (${caller.workspaceId}, ${draft.feature}, 'keep', ${id}, ${draft.chat_id}, ${saved.id}, ${scope})
          on conflict do nothing`;
      }
      const receipt: Receipt = { draftId: id, action, savedId: saved.id, revision: saved.updatedAt,
        reviewer: caller.actor, keptAt: new Date().toISOString() };
      await tx`update feature_build_drafts set receipt = ${tx.json(receipt)} where id = ${draft.series_id}`;
      return receipt;
    });
  }
}
