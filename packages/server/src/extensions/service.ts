import {
  agentUseNotice,
  bindingChoicesSchema,
  compareVersions,
  disconnectHook,
  type ExtensionAppLink,
  type ExtensionBindingChoices,
  type ExtensionInstallation,
  type ExtensionInstallInput,
  type ExtensionManifest,
  type ExtensionPreview,
  type ExtensionRecordButtonRun,
  functionSecrets,
  hasOptionalSetupModel,
  MODEL_USE_NOTICE,
  mergeBindingChoices,
  newestReleases,
  releaseUses,
  runsHostedCode,
  SIDEBAR_INSTALLATION_PARAM,
} from '@retainer/extension';
import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import { WHATSAPP } from '@retainer/extension/whatsapp-provider';
import type { Actor, ExtensionRunFieldStatus, ExtensionRunInspection } from '@retainer/shared';
import { z } from 'zod';
import { disconnectConnection, disconnectResourceCalendars } from '../calendars/lifecycle.js';
import { type Caller, canApproveDestructive } from '../caller.js';
import { recheckElevation, redeemCliAction } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { admitStaff } from '../db/platform-admin.js';
import {
  inWorkspace,
  jsonValue,
  lockExtension as lockInstallation,
  lockMemberShared,
  lockSchemaExclusive,
  lockSchemaShared,
  lockWhatsAppAuthorization,
  type Tx,
} from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import {
  type RuntimeCatalog,
  releaseAvailability,
  resolveRelease,
  sidebarSignIn,
} from '../extension-runtime/availability.js';
import {
  presentBindingPlan,
  recordButtonsFor,
  type StoredBindingPlan,
} from '../extension-runtime/bindings.js';
import { hashInstallationKey, mintInstallationKey } from '../extension-runtime/credentials.js';
import { sweepPartialReleases } from '../extension-runtime/lifecycle.js';
import { cancelRuns, failDisconnectCleanup, lockQueue } from '../extension-runtime/locks.js';
import { ExtensionQueue } from '../extension-runtime/queue.js';
import { clearInstallationReview, retireInstallation } from '../extension-runtime/retire.js';
import { pendingSecrets, type SecretBroker } from '../extension-runtime/secrets.js';
import { log } from '../log.js';
import { references } from '../records/references.js';
import { withRead } from '../records/service.js';
import { lockRecordsForUpdate } from '../records/write.js';
import { getSchema, objectNamed } from '../schema/compiled.js';
import { loadSchemaState } from '../schema/load.js';
import { SchemaValidationError } from '../schema/types.js';
import { deriveUuid } from '../schema-engine/apply.js';
import { planSchemaChange, runSchemaChange, SYSTEM_ACTOR } from '../schema-engine/engine.js';
import { checkExistingRecords, SchemaCheckError } from '../schema-engine/persist.js';
import { planWorkspaceBindings } from '../schema-engine/workspace-bindings.js';
import { detachEditedTasks } from '../sources/task-detach.js';
import { disconnectWhatsApp, lockWhatsApp, whatsappBindings } from '../sources/whatsapp.js';
import {
  createViewInTransaction,
  type ManagedView,
  managedViewEdited,
  replaceManagedView,
} from '../views/service.js';
import {
  autoUpgradeDue,
  availableUpgrade,
  contractHash,
  holdReason,
  pendingTarget,
  releaseContract,
  type UpgradeTarget,
  upgradeTargets,
} from './auto-upgrade.js';
import { bindingChoicesFromPlan, resolveBindingPlan } from './bindings.js';
import { ExtensionCatalog, hash } from './catalog.js';
import { MemberConnections, ownerId } from './connections.js';
import { creationPolicy } from './creation-policy.js';
import { connectionMethods, type ExtensionOAuthClients } from './oauth-clients.js';
import { getSuggestions } from './suggestions.js';
import { installationMonthUsage } from './usage.js';

export const installInputSchema = z.strictObject({
  manualSetup: z.boolean().optional(),
  accessOnly: z.boolean().optional(),
  turnOn: z.boolean().optional(),
  installationId: z.uuid().optional(),
  retainBindings: z.boolean().optional(),
  reconnect: z.boolean().optional(),
  replaceSourceAccount: z.boolean().optional(),
  grantChange: z.boolean().optional(),
  secretRefs: z.record(z.string(), z.uuid()).optional(),
  registrationId: z.uuid(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  settings: z.record(z.string(), z.union([z.string(), z.boolean(), z.number().finite()])),
  bindings: bindingChoicesSchema.optional(),
});
export const commitInputSchema = installInputSchema.extend({
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

function human(caller: Caller) {
  if (!canApproveDestructive(caller.actor, caller.scopes))
    throw forbidden('only a human admin can approve extension installations');
}
function scope(caller: Caller, required: 'read' | 'schema:write') {
  if (!caller.scopes.includes('admin') && !caller.scopes.includes(required))
    throw forbidden(`extension operation requires ${required}`);
}
function requireRecordButtonWriter(caller: Caller) {
  if (
    caller.actor.type !== 'user' ||
    caller.run ||
    caller.installation ||
    caller.routine ||
    caller.agent ||
    (!caller.scopes.includes('admin') && !caller.scopes.includes('write'))
  )
    throw forbidden('record buttons require a person with workspace write access');
}
const conflict = (code: string, message: string) => new AppError(409, code, message);
/** Configure runs only for an installation being set up or turned on. */
const configurable = (state: string) => state === 'configuring' || state === 'active';
const sameScopes = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((scope) => b.includes(scope));

type Row = {
  suggestions_status?: ExtensionInstallation['suggestionsStatus'];
  id: string;
  registration_id: string;
  version: string;
  release_digest: string;
  state: ExtensionInstallation['state'];
  state_changed_by?: ExtensionInstallation['stateChangedBy'] | null;
  generation: number;
  grant_generation: number;
  settings_revision: number;
  settings: ExtensionInstallation['settings'];
  granted_actor: ExtensionInstallation['grantedActor'];
  granted_scopes: ExtensionInstallation['grantedScopes'];
  granted_uses: ExtensionInstallation['grantedUses'];
  secret_names?: string[];
  connection_health: 'ok' | 'needs_reconnect' | 'degraded';
  last_error: string | null;
  created_by: ExtensionInstallation['createdBy'];
  bindings: StoredBindingPlan | null;
  bindings_revision: number;
  upgrade_held_digest: string | null;
  upgrade_held_reason: string | null;
};

type Plan = Awaited<ReturnType<Extensions['plan']>>;

/**
 * Whether cleanup blocks a release change: disconnect cleanup still open, or a
 * partial release job under `retainer_partial_release_blocking` (Tamloot connect
 * spec 4.7). `retainer_extension_upgrades_due` applies the same rule.
 */
async function cleanupPending(tx: Tx, installationId: string) {
  const [pending] =
    await tx`select 1 from extension_jobs j where j.installation_id=${installationId}
    and ((j.trigger_kind='disconnect' and not retainer_partial_release_job(j.trigger_kind,j.input) and j.status in ('queued','running'))
      or retainer_partial_release_blocking(j)) limit 1`;
  return !!pending;
}

/**
 * Holds an installation's upgrade to `digest` for an admin, and why, or
 * clears the hold (null). The digest and its reason are always written together.
 */
async function setHold(tx: Tx, row: Row, digest: string | null, reason: string | null) {
  await tx`update extension_installations set upgrade_held_digest = ${digest},
    upgrade_held_reason = ${reason} where id = ${row.id}`;
  row.upgrade_held_digest = digest;
  row.upgrade_held_reason = reason;
}

/** `activation` is undefined when this process does not know the deployed executables. */
function present(
  r: Row,
  runtime?: RuntimeCatalog,
  activation?: ReadonlySet<string>,
  upgrade?: ExtensionInstallation['availableUpgrade'],
): ExtensionInstallation {
  const resolution = runtime ? releaseAvailability(runtime, r, activation) : undefined;
  return {
    ...(upgrade ? { availableUpgrade: upgrade } : {}),
    ...(resolution
      ? {
          runtimeAvailability: resolution.available
            ? { state: 'available' as const }
            : { state: 'unavailable' as const, code: resolution.code },
        }
      : {}),
    ...(r.suggestions_status ? { suggestionsStatus: r.suggestions_status } : {}),
    id: r.id,
    registrationId: r.registration_id,
    version: r.version,
    releaseDigest: r.release_digest,
    state: r.state,
    ...(r.state_changed_by ? { stateChangedBy: r.state_changed_by } : {}),
    connectionHealth: r.connection_health,
    lastError: r.last_error,
    generation: r.generation,
    grantGeneration: r.grant_generation,
    settingsRevision: r.settings_revision,
    secrets: Object.fromEntries((r.secret_names ?? []).map((name) => [name, true])),
    settings: r.settings,
    grantedActor: r.granted_actor,
    grantedScopes: r.granted_scopes,
    grantedUses: r.granted_uses,
    createdBy: r.created_by,
  };
}

export const runStatusFilterSchema = z.enum(['active', 'succeeded', 'failed', 'cancelled']);

async function runConnectionScope(tx: Tx, caller: Caller, installationId: string) {
  // A postgres query fragment is thenable. Wrap it so returning from this async helper
  // does not execute the fragment independently.
  if (caller.staff) return { predicate: tx`and connection_id is null` };
  if (caller.run)
    return {
      predicate: tx`and connection_id is not distinct from ${caller.run.connectionId ?? null}::uuid`,
    };
  if (canApproveDestructive(caller.actor, caller.scopes)) return { predicate: tx`` };
  const [member] =
    await tx`select 1 from extension_connections where installation_id=${installationId} limit 1`;
  return {
    predicate: member
      ? tx`and connection_id in(select id from extension_connections where installation_id=${installationId} and owner_id=${ownerId(caller)})`
      : tx``,
  };
}

const dispositionPriority = { cleared: 0, populated: 0, pending_review: 1, applied: 2 } as const;

export class Extensions {
  constructor(
    private readonly sql: Sql,
    readonly catalog = new ExtensionCatalog(),
    readonly secrets?: SecretBroker,
    /** Release digests with a deployed executable; undefined when this process does not know. */
    private readonly deployed?: ReadonlySet<string>,
    /** Operator OAuth clients for member connections (Tamloot connect spec 4.1). */
    readonly oauthClients: ExtensionOAuthClients = new Map(),
  ) {
    this.activation = deployed ?? new Set();
    this.connections = new MemberConnections(sql, catalog, secrets, oauthClients);
  }
  /** Connection methods and the caller's release notice, for a person's read (spec 4.8). */
  private async memberView(tx: Tx, caller: Caller, row: Row) {
    const manifest = this.catalog.find(row.registration_id, row.version)?.manifest;
    const methods = manifest
      ? connectionMethods(manifest, this.oauthClients, !!this.secrets)
      : undefined;
    if (!methods) return {};
    const owner = ownerId(caller);
    const [notice] =
      owner && !caller.run && !caller.installation
        ? await tx<{ id: string; at: string }[]>`select id,release_incomplete_at::text as at
          from extension_connections where installation_id=${row.id} and owner_id=${owner}
          and release_incomplete_at is not null
          and (release_notice_dismissed_at is null or release_incomplete_at>release_notice_dismissed_at)
          order by created_at desc,id desc limit 1`
        : [];
    return {
      connectionMethods: methods,
      releaseNotice: notice ? { connectionId: notice.id, at: notice.at } : null,
    };
  }
  private readonly activation: ReadonlySet<string>;
  /** Whether a release can run here: it runs no hosted code, or its executable is deployed. */
  private ready(manifest: ExtensionManifest, digest: string) {
    return !runsHostedCode(manifest) || this.activation.has(digest);
  }
  readonly connections: MemberConnections;

  canActivate(registrationId: string) {
    return this.catalog
      .list()
      .some(
        (release) =>
          release.manifest.universalId === registrationId &&
          release.runtimeEnabled &&
          this.ready(release.manifest, release.digest),
      );
  }

  private queue() {
    return new ExtensionQueue(this.sql, this.catalog.runtime);
  }

  async stageSecret(
    caller: Caller,
    input: {
      registrationId: string;
      version: string;
      installationId?: string;
      name: string;
      value: string;
    },
  ) {
    human(caller);
    const release = this.catalog.get(input.registrationId, input.version);
    if (
      !release.manifest.settings[input.name]?.secret ||
      release.manifest.settings[input.name]?.generated ||
      release.manifest.settings[input.name]?.level === 'connection'
    )
      throw new AppError(422, 'invalid_secret', 'setting is not a declared human-provided secret');
    if (!this.secrets)
      throw new AppError(503, 'connection_required', 'secret broker is not configured');
    return this.secrets.stage(caller, input);
  }

  async offered(caller: Caller) {
    const releases = this.catalog.list();
    if (!canApproveDestructive(caller.actor, caller.scopes)) return { releases };
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const proposals = await tx<
        { release_digest: string; choices: ExtensionBindingChoices; proposed_by: Actor }[]
      >`select release_digest, choices, proposed_by from extension_binding_proposals`;
      const byRelease = new Map(proposals.map((proposal) => [proposal.release_digest, proposal]));
      return {
        releases: releases.map((release) => {
          const proposal = byRelease.get(release.digest);
          return proposal
            ? {
                ...release,
                bindingProposal: { choices: proposal.choices, proposedBy: proposal.proposed_by },
              }
            : release;
        }),
      };
    });
  }

  async list(caller: Caller) {
    scope(caller, 'read');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      if (caller.run || caller.installation) {
        await lockSchemaShared(tx, caller.workspaceId);
        await admitCaller(tx, caller, false, 'runtime');
      }
      const rows = await tx<
        Row[]
      >`select i.*,(select case j.status when 'succeeded' then 'ready' when 'queued' then 'queued' when 'running' then 'running' else 'failed' end from extension_suggestions s join extension_jobs j on j.id=s.job_id where s.installation_id=i.id and s.release_digest=i.release_digest and j.generation=i.generation) as suggestions_status,retainer_extension_secret_names(i.id) as secret_names
            from extension_installations i ${caller.run || caller.installation ? tx`where i.id = ${caller.run?.installationId ?? caller.installation?.installationId ?? null}` : tx``} order by i.created_at, i.id`;
      const installations = [];
      for (const row of rows)
        installations.push({
          ...present(row, this.catalog.runtime, this.deployed, this.availableUpgrade(row)),
          ...(await this.memberView(tx, caller, row)),
        });
      return { installations };
    });
  }
  async get(caller: Caller, id: string) {
    if (
      (caller.run || caller.installation) &&
      (caller.run?.installationId ?? caller.installation?.installationId) !== id
    )
      throw notFound('extension installation');
    scope(caller, 'read');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      if (caller.run || caller.installation) {
        await lockSchemaShared(tx, caller.workspaceId);
        await admitCaller(tx, caller, false, 'runtime');
      }
      const [row] = await tx<
        Row[]
      >`select i.*,(select case j.status when 'succeeded' then 'ready' when 'queued' then 'queued' when 'running' then 'running' else 'failed' end from extension_suggestions s join extension_jobs j on j.id=s.job_id where s.installation_id=i.id and s.release_digest=i.release_digest and j.generation=i.generation) as suggestions_status from extension_installations i where i.id = ${id}`;
      if (!row) throw notFound('extension installation');
      if (caller.run && caller.run.releaseDigest !== row.release_digest) {
        const [approval] = await tx<
          { settings: Row['settings'] }[]
        >`select settings from extension_access_approvals
          where installation_id=${id} and release_digest=${caller.run.releaseDigest}
          and generation=${row.generation} and settings_revision=${row.settings_revision}`;
        if (approval) row.settings = approval.settings;
      }
      if (caller.run?.connectionId) {
        const [connection] =
          await tx`select settings from extension_connections where id=${caller.run.connectionId} and installation_id=${id}`;
        if (!connection) throw notFound('member connection');
        row.settings = { ...row.settings, ...connection.settings };
        if (row.registration_id === gmailRegistrationId) {
          delete row.settings.gmailComposioUserId;
        }
      }
      const contributions = await tx<{ kind: string; universalId: string; elementId: string }[]>`
        select kind, universal_id as "universalId", element_id as "elementId"
        from extension_contributions where installation_id = ${id} order by kind, universal_id`;
      const [presence] = await tx<
        { names: string[] }[]
      >`select ${caller.run?.connectionId ? tx`retainer_connection_secret_names(${id}::uuid,${caller.run.connectionId}::uuid)` : tx`retainer_extension_secret_names(${id}::uuid)`} as names`;
      return {
        ...present(row, this.catalog.runtime, this.deployed, this.availableUpgrade(row)),
        ...(await this.memberView(tx, caller, row)),
        secrets: Object.fromEntries((presence?.names ?? []).map((name) => [name, true])),
        contributions,
        ...(row.bindings
          ? {
              bindingChoices: bindingChoicesFromPlan(
                await loadSchemaState(tx, caller.workspaceId),
                row.bindings,
              ),
            }
          : {}),
      };
    });
  }

  async bindings(caller: Caller, id: string) {
    if ((caller.run?.installationId ?? caller.installation?.installationId) !== id)
      throw notFound('extension installation');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitCaller(tx, caller, false, 'runtime');
      const [row] = await tx<Pick<Row, 'bindings' | 'bindings_revision'>[]>`
        select bindings, bindings_revision from extension_installations where id = ${id}`;
      if (!row?.bindings) throw notFound('installation bindings');
      const state = await loadSchemaState(tx, caller.workspaceId);
      return presentBindingPlan(state, row.bindings, row.bindings_revision);
    });
  }

  async recordButtons(caller: Caller, object: string) {
    requireRecordButtonWriter(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const target = objectNamed(await getSchema(tx, caller.workspaceId), object);
      if (!target) throw notFound('object');
      const installations = await tx<
        (Pick<Row, 'id' | 'registration_id' | 'version' | 'release_digest'> & {
          bindings: StoredBindingPlan;
        })[]
      >`select id,registration_id,version,release_digest,bindings from extension_installations
        where state='active' and connection_health<>'needs_reconnect' and bindings is not null order by id`;
      return {
        buttons: installations.flatMap((installation) => {
          const release = releaseAvailability(this.catalog.runtime, installation, this.deployed);
          if (!release.available) return [];
          return recordButtonsFor(
            release.manifest,
            installation.bindings,
            target.state.universalId,
          ).map((fn) => ({
            installationId: installation.id,
            functionId: fn.universalId,
            label: fn.trigger.label,
          }));
        }),
      };
    });
  }

  async runRecordButton(
    caller: Caller,
    installationId: string,
    functionId: string,
    recordId: string,
  ) {
    requireRecordButtonWriter(caller);
    return new ExtensionQueue(
      this.sql,
      this.catalog.runtime,
      undefined,
      this.deployed,
    ).enqueueRecordButton(caller.workspaceId, installationId, functionId, recordId, caller.staff);
  }

  async recordButtonRun(caller: Caller, installationId: string, id: string) {
    requireRecordButtonWriter(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const [run] = await tx<ExtensionRecordButtonRun[]>`
        select id,status,code from extension_jobs where id=${id} and installation_id=${installationId}
          and trigger_kind='recordButton'`;
      if (!run) throw notFound('record button run');
      return run;
    });
  }

  /** The installation's model use this month, for its Overview tab (model calls spec 3.4). */
  async usage(caller: Caller, id: string) {
    scope(caller, 'read');
    if (caller.run || caller.installation) throw notFound('extension installation');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const [row] = await tx`select 1 from extension_installations where id=${id}`;
      if (!row) throw notFound('extension installation');
      return { model: await installationMonthUsage(tx, id) };
    });
  }

  async runs(
    caller: Caller,
    id: string,
    limit = 50,
    cursor?: string,
    connectionId?: string,
    status?: z.infer<typeof runStatusFilterSchema>,
  ) {
    scope(caller, 'read');
    if (
      (caller.run || caller.installation) &&
      (caller.run?.installationId ?? caller.installation?.installationId) !== id
    )
      throw notFound('extension installation');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new AppError(400, 'invalid_request', 'limit must be between 1 and 100');
    let after: string | undefined;
    if (cursor) {
      const parsed = z.uuid().safeParse(Buffer.from(cursor, 'base64url').toString());
      if (!parsed.success) throw new AppError(400, 'invalid_request', 'invalid run cursor');
      after = parsed.data;
    }
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitCaller(tx, caller, false, 'runtime');
      const [installation] =
        await tx`select registration_id from extension_installations where id=${id}`;
      if (!installation) throw notFound('extension installation');
      const { predicate: visibleConnections } = await runConnectionScope(tx, caller, id);
      const rows = await tx<
        {
          id: string;
          functionId: string;
          triggerKind: string;
          connectionId: string | null;
          status: string;
          attempt: number;
          generation: number;
          releaseDigest: string;
          code: string | null;
          createdAt: Date;
          updatedAt: Date;
        }[]
      >`
        select id,function_id as "functionId",trigger_kind as "triggerKind",connection_id as "connectionId",status,attempt,generation,release_digest as "releaseDigest",code,
          created_at as "createdAt",updated_at as "updatedAt" from extension_jobs where installation_id=${id}
          ${connectionId ? tx`and connection_id=${connectionId}` : tx``}
          ${visibleConnections}
          ${status === 'active' ? tx`and status in ('queued','running','waiting')` : status ? tx`and status=${status}` : tx``}
          ${after ? tx`and id<${after}::uuid` : tx``} order by id desc limit ${limit + 1}`;
      const page = rows.slice(0, limit),
        last = page.at(-1);
      const functionsByRelease = new Map<string, Map<string, string>>();
      for (const { releaseDigest } of page) {
        if (functionsByRelease.has(releaseDigest)) continue;
        const release = this.catalog.byDigest(installation.registration_id, releaseDigest);
        functionsByRelease.set(
          releaseDigest,
          new Map(release?.manifest.functions.map((fn) => [fn.universalId, fn.name])),
        );
      }
      return {
        runs: page.map((r) => ({
          ...r,
          functionName: functionsByRelease.get(r.releaseDigest)?.get(r.functionId) ?? null,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
        nextCursor: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null,
      };
    });
  }

  async inspectRun(
    caller: Caller,
    installationId: string,
    runId: string,
  ): Promise<ExtensionRunInspection> {
    scope(caller, 'read');
    if (caller.run || caller.installation) throw notFound('extension run');
    return withRead(
      this.sql,
      caller,
      async (tx, schema) => {
        if (caller.agent) await admitCaller(tx, caller);
        const { predicate: visibleConnections } = await runConnectionScope(
          tx,
          caller,
          installationId,
        );
        const [job] = await tx<
          {
            trigger: string;
            recordId: string | null;
            operation: string | null;
            fieldKeys: string[] | null;
            createdAt: Date;
          }[]
        >`
        select trigger_kind as trigger, created_at as "createdAt",
          case trigger_kind when 'recordButton' then input->>'recordId'
            when 'change' then change_snapshot->>'record_id' end as "recordId",
          change_snapshot->>'operation' as operation,
          change_snapshot->'field_keys' as "fieldKeys"
        from extension_jobs where id=${runId} and installation_id=${installationId}
          ${visibleConnections}`;
        if (!job) throw notFound('extension run');
        const target = z.uuid().safeParse(job.recordId);
        const record = target.success
          ? ((await references(tx, schema, [target.data]))[target.data] ?? null)
          : null;
        const object = record ? schema.objectsByName.get(record.object) : undefined;
        const changed = new Set(job.fieldKeys ?? []);
        const attempts = await tx<
          {
            startedAt: Date;
            finishedAt: Date | null;
            fields: Record<string, ExtensionRunFieldStatus> | null;
          }[]
        >`select started_at as "startedAt", finished_at as "finishedAt", mapped_fields as fields
          from extension_attempts where workspace_id=${caller.workspaceId} and job_id=${runId}
          order by attempt`;
        const fields = new Map<string, ExtensionRunFieldStatus>();
        for (const attempt of attempts) {
          for (const [fieldId, status] of Object.entries(attempt.fields ?? {})) {
            const prior = fields.get(fieldId);
            if (!prior || dispositionPriority[status] >= dispositionPriority[prior])
              fields.set(fieldId, status);
          }
        }
        const [first] = attempts;
        const latest = attempts.at(-1);
        return {
          input: {
            trigger: job.trigger,
            record,
            operation: record ? job.operation : null,
            changedFields:
              object?.activeFields
                .filter((field) => changed.has(field.key))
                .map((field) => field.label) ?? [],
          },
          output: {
            fields: (object?.activeFields ?? []).flatMap((field) => {
              const status = field.id ? fields.get(field.id) : undefined;
              return status ? [{ label: field.label, status }] : [];
            }),
          },
          timing: {
            queueMs: first
              ? Math.max(0, first.startedAt.getTime() - job.createdAt.getTime())
              : null,
            latestAttemptMs: latest?.finishedAt
              ? Math.max(0, latest.finishedAt.getTime() - latest.startedAt.getTime())
              : null,
          },
        };
      },
      { schema: true },
    );
  }

  private async plan(tx: Tx, caller: Caller, input: ExtensionInstallInput) {
    const release = this.catalog.get(input.registrationId, input.version);
    const manifest = release.manifest;
    const optionalModel = hasOptionalSetupModel(manifest);
    if (Buffer.byteLength(JSON.stringify(input.settings)) > 65536)
      throw new AppError(413, 'quota_exceeded', 'settings exceed 64 KiB');
    for (const [key, value] of Object.entries(input.settings)) {
      const definition = manifest.settings[key];
      if (
        !definition ||
        definition.level === 'connection' ||
        definition.secret ||
        typeof value !== definition.type ||
        (definition.options && !definition.options.includes(String(value))) ||
        (definition.consent && value !== true)
      )
        throw new AppError(
          422,
          'invalid_settings',
          'unknown, secret or incorrectly typed setting',
          { key },
        );
    }
    for (const [key, definition] of Object.entries(manifest.settings)) {
      if (definition.secret || definition.level === 'connection') continue;
      if (definition.required && !Object.hasOwn(input.settings, key))
        throw new AppError(422, 'invalid_settings', 'required setting missing', { key });
    }
    const [workspace] = await tx<
      { schema_version: number }[]
    >`select schema_version from workspaces where id = ${caller.workspaceId}`;
    if (!workspace) throw notFound('workspace');
    const [existing] = await tx<
      Row[]
    >`select * from extension_installations where registration_id = ${input.registrationId}`;
    const whatsappSignup =
      input.registrationId === WHATSAPP.registration &&
      (!existing || ['uninstalled', 'configuring'].includes(existing.state))
        ? (
            await tx<{ id: string }[]>`select id from whatsapp_connections where state='verified'
          and created_by->>'id'=${caller.actor.id} and expires_at>clock_timestamp()`
          )[0]?.id
        : undefined;
    if (input.registrationId === WHATSAPP.registration) {
      if ((!existing || ['uninstalled', 'configuring'].includes(existing.state)) && !whatsappSignup)
        throw conflict(
          'connection_required',
          'Verify your WhatsApp signup before reviewing the installation.',
        );
      if (input.replaceSourceAccount)
        throw conflict(
          'connection_required',
          'Disconnect WhatsApp before connecting another number.',
        );
    }
    if (input.installationId && (!existing || existing.id !== input.installationId))
      throw notFound('extension installation');
    if (
      this.catalog.isRetainedOnly(release.digest) &&
      (existing?.release_digest !== release.digest || existing.state === 'uninstalled')
    )
      throw conflict(
        'release_retired',
        'this release is supported only for existing installations',
      );
    // A release from before binding descriptions were required keeps running
    // where it is installed, but nothing new is planned from it.
    const retired = () =>
      conflict(
        'release_retired',
        'this release predates required binding descriptions; install the newest release',
      );
    const undescribed = this.catalog.isUndescribed(release.digest);
    if (
      undescribed &&
      (existing?.release_digest !== release.digest ||
        ['configuring', 'uninstalled'].includes(existing.state))
    )
      throw retired();
    if (
      existing?.state === 'configuring' &&
      (!input.turnOn ||
        existing.version !== input.version ||
        existing.release_digest !== release.digest)
    )
      throw conflict(
        'installation_disabled',
        'review turn-on for the approved release, or cancel and start again',
      );
    if (
      input.turnOn &&
      (existing?.state !== 'configuring' ||
        !input.installationId ||
        input.accessOnly ||
        input.reconnect)
    )
      throw conflict('installation_disabled', 'turn-on requires a configuring installation');
    if (input.reconnect && (!input.installationId || existing?.version !== input.version))
      throw conflict(
        'connection_required',
        'reconnect the current installed release; upgrade separately',
      );
    if (input.replaceSourceAccount && (!input.reconnect || !manifest.source))
      throw conflict(
        'connection_required',
        'source account replacement requires an explicit reconnect',
      );
    if (input.installationId && ['uninstalled', 'uninstalling'].includes(existing?.state ?? ''))
      throw conflict('upgrade_conflict', 'reinstall before upgrading');
    if (!input.installationId && existing && existing.state !== 'uninstalled')
      throw conflict('upgrade_conflict', 'installation exists; use a validated upgrade');
    if (input.manualSetup && (!optionalModel || input.accessOnly || input.installationId))
      throw new AppError(
        400,
        'invalid_request',
        'manual setup is available on a fresh Tamloot install',
      );
    // Reinstall may target any compatible catalog release: the additive plan below
    // reuses the retained schema bindings, so an installed release that is gone
    // never strands it.

    // Changing an account setting needs a reconnect, unless the installed
    // release never declared it: a setting an upgrade adds is set and reviewed
    // in the upgrade. An installed release the catalog no longer holds counts
    // as declaring every setting.
    const installedSettings = existing
      ? this.catalog.find(existing.registration_id, existing.version)?.manifest.settings
      : undefined;
    if (
      existing &&
      existing.state !== 'configuring' &&
      !input.reconnect &&
      Object.entries(manifest.settings).some(
        ([key, def]) =>
          def.reconnect &&
          (!installedSettings || Object.hasOwn(installedSettings, key)) &&
          hash(existing.settings[key]) !== hash(input.settings[key]),
      )
    )
      throw conflict('connection_required', 'account settings require explicit reconnect');
    const [approval] = existing
      ? await tx<
          { secret_refs: Record<string, string> }[]
        >`select secret_refs from extension_access_approvals
      where installation_id=${existing.id} and release_digest=${release.digest} and generation=${existing.generation}
      and settings_revision=${existing.settings_revision}`
      : [];
    const configure = manifest.functions.find((fn) => fn.trigger.kind === 'configure');
    const accessOnly =
      input.accessOnly === true || (!input.installationId && !input.manualSetup && !!configure);
    if (
      input.retainBindings &&
      (!input.installationId || input.turnOn || accessOnly || input.reconnect || input.bindings)
    )
      throw new AppError(400, 'invalid_request', 'retaining destinations requires an upgrade');
    if (input.retainBindings && existing) {
      if (approval)
        throw conflict('setup_review_required', 'continue the upgrade review already in progress');
      const retainedSettings = Object.fromEntries(
        Object.entries(existing.settings).filter(([key]) => Object.hasOwn(manifest.settings, key)),
      );
      if (hash(input.settings) !== hash(retainedSettings))
        throw conflict('setup_review_required', 'review the changed extension settings');
    }
    // A regular upgrade or settings edit carries the admin's model choice forward.
    const withholdModel =
      optionalModel &&
      (input.manualSetup ||
        (input.installationId &&
          !accessOnly &&
          !approval &&
          !existing?.granted_uses.includes('model')));
    const uses = releaseUses(manifest).filter((use) => use !== 'model' || !withholdModel);
    // The agent's grant in plain words, with the model notice (agent spec §9.4).
    const agentNotice = uses.includes('agent')
      ? agentUseNotice([...new Set(manifest.functions.flatMap((fn) => fn.agent?.tools ?? []))])
      : undefined;
    const modelNotice = agentNotice
      ? agentNotice
      : uses.includes('model')
        ? optionalModel
          ? 'To suggest where your meetings, tasks, and contacts should go, Tamloot sends Anthropic your workspace structure, any existing mappings, and the names or titles of up to three recently updated records per possible destination. Tamloot uses Anthropic only for these suggestions.'
          : MODEL_USE_NOTICE
        : undefined;
    const refs = { ...(input.accessOnly ? {} : approval?.secret_refs), ...input.secretRefs };
    const pending = await pendingSecrets(tx, Object.values(refs));
    if (pending.length !== Object.keys(refs).length)
      throw conflict(
        'connection_required',
        'a pending secret reference expired or was already used',
      );
    const draftId = existing?.id ?? pending[0]?.draft_installation_id;
    const [stored] = existing
      ? await tx<
          { names: string[] }[]
        >`select retainer_extension_secret_names(${existing.id}::uuid) as names`
      : [];
    // An upgrade may supply a secret the installation does not store: no
    // credential is being replaced, so it needs no reconnect. A stored one,
    // even if an intermediate release dropped its declaration, still does.
    const newSecrets = new Set<string>();
    if (existing && input.installationId && existing.version !== input.version)
      for (const [name, definition] of Object.entries(manifest.settings))
        if (
          definition.secret &&
          definition.level !== 'connection' &&
          !definition.generated &&
          !stored?.names.includes(name)
        )
          newSecrets.add(name);
    for (const [name, id] of Object.entries(refs)) {
      const definition = manifest.settings[name],
        staged = pending.find((p) => p.id === id);
      if (
        !definition?.secret ||
        definition.level === 'connection' ||
        definition.generated ||
        !staged ||
        staged.name !== name ||
        staged.registration_id !== input.registrationId ||
        staged.draft_installation_id !== draftId
      )
        throw conflict(
          'connection_required',
          'pending secret is not bound to this installation and setting',
        );
      if (
        existing &&
        !['configuring', 'uninstalled'].includes(existing.state) &&
        !input.reconnect &&
        !(input.installationId && newSecrets.has(name))
      )
        throw conflict('connection_required', 'credential changes require reconnect');
    }
    for (const [name, definition] of Object.entries(manifest.settings))
      if (
        definition.secret &&
        definition.level !== 'connection' &&
        definition.required &&
        !Object.hasOwn(refs, name) &&
        !stored?.names.includes(name)
      )
        throw conflict('connection_required', `required secret ${name} is missing`);
    const current = await loadSchemaState(tx, caller.workspaceId);
    if (
      existing &&
      !input.manualSetup &&
      ((manifest.requestedActor === 'integration' && existing.granted_actor === 'agent') ||
        manifest.scopes.some((scope) => !existing.granted_scopes.includes(scope)) ||
        uses.some((use) => !existing.granted_uses.includes(use))) &&
      !input.grantChange &&
      !input.turnOn &&
      !input.accessOnly &&
      !approval
    )
      throw conflict(
        'grant_required',
        'this release requires a separately approved grant increase',
      );
    if (accessOnly) {
      if (!configure || input.reconnect)
        throw new AppError(
          400,
          'invalid_request',
          'review access separately from schema and credential changes',
        );
      // Configure runs only for an active installation. A disabled one (turned
      // off, or after a failed upgrade) upgrades through the full review.
      if (existing && existing.state !== 'uninstalled' && !configurable(existing.state))
        throw conflict(
          'installation_disabled',
          'suggestions need an active installation; review the upgrade without them',
        );
      const preview: ExtensionPreview = {
        planDigest: hash({
          operation: 'access',
          workspace: caller.workspaceId,
          release: release.digest,
          schema: workspace.schema_version,
          generation: existing?.generation ?? 0,
          settingsRevision: existing?.settings_revision ?? 0,
          settings: input.settings,
          refs,
          draftId,
          uses,
        }),
        schemaVersion: workspace.schema_version,
        generation: existing?.generation ?? 0,
        releaseDigest: release.digest,
        operations: [],
        views: [],
        grants: { actor: manifest.requestedActor, scopes: ['read'], uses },
        // Shown before configure runs, so model use is known before any call.
        notices: [
          ...(optionalModel
            ? []
            : [
                functionSecrets(manifest, configure).length
                  ? 'Approving lets this extension read workspace records and use its declared secrets to prepare setup suggestions.'
                  : 'Approving lets this extension read workspace records to prepare setup suggestions.',
              ]),
          ...(modelNotice ? [modelNotice] : []),
          'You’ll review the suggestions before applying any changes to your workspace.',
        ],
        warnings: [],
      };
      return {
        preview,
        release,
        operations: [],
        existing,
        draftId,
        bound: undefined,
        replan: false,
        views: [],
        accessOnly,
        refs,
      };
    }
    const owned = existing
      ? await tx<
          {
            kind: string;
            universal_id: string;
            element_id: string;
            definition: Record<string, unknown>;
          }[]
        >`select kind, universal_id, element_id, definition from extension_contributions where installation_id = ${existing.id}`
      : [];
    const fresh = !existing || ['configuring', 'uninstalled'].includes(existing.state);
    const hasBindings = !!manifest.bindings?.length;
    if (input.bindings && !hasBindings)
      throw new AppError(422, 'bindings_invalid', 'This release has no bindings to review.');
    const people = creationPolicy(manifest, input.settings.createPeople);
    const installedRelease = existing
      ? this.catalog.find(existing.registration_id, existing.version)?.manifest
      : undefined;
    const replan = hasBindings
      ? !existing?.bindings ||
        fresh ||
        !!input.bindings ||
        existing.bindings.createPeople !== people ||
        hash(existing.bindings.declarations) !== hash(manifest.bindings) ||
        (caller.actor.type !== 'system' &&
          !!installedRelease &&
          hash(releaseContract(installedRelease)) !== hash(releaseContract(manifest)))
      : !!existing?.bindings?.declarations.length;
    const [proposal] =
      hasBindings && replan && !input.retainBindings
        ? await tx<{ choices: ExtensionBindingChoices }[]>`
      select choices from extension_binding_proposals where release_digest = ${release.digest}`
        : [];
    const [configured] =
      existing && hasBindings && replan && !input.manualSetup && !input.retainBindings
        ? await tx<{ bindings: ExtensionBindingChoices | null }[]>`
      select s.bindings from extension_suggestions s join extension_jobs j on j.id = s.job_id
      where s.installation_id = ${existing.id} and s.release_digest = ${release.digest}
        and j.generation = ${existing.generation} and j.status = 'succeeded'`
        : [];
    const choices = mergeBindingChoices(proposal?.choices, configured?.bindings, input.bindings);
    const bound = hasBindings
      ? resolveBindingPlan(current, manifest, choices, existing?.bindings, people)
      : undefined;
    const operations = bound?.operations ?? [];
    if (
      input.retainBindings &&
      (operations.length > 0 ||
        hash(existing?.bindings?.declarations ?? []) !== hash(manifest.bindings ?? []) ||
        hash(existing?.bindings?.destinations ?? {}) !== hash(bound?.plan.destinations ?? {}) ||
        (!!existing?.bindings && existing.bindings.createPeople !== people))
    )
      throw conflict('setup_review_required', 'review the changes to the approved destinations');
    if (
      undescribed &&
      operations.some((op) => op.op === 'create_object' || op.op === 'create_field')
    )
      throw retired();
    const bindingNotices = bound?.notices ?? [];
    const planned = planSchemaChange(current, operations, 'workspace');
    const installationOwned = bound?.plan.declarations.flatMap((binding) =>
      binding.fields.flatMap((field) =>
        field.installationOwned
          ? (bound.plan.destinations[binding.key]?.fields[field.key]?.id ?? [])
          : [],
      ),
    );
    try {
      await planWorkspaceBindings(
        tx,
        caller.workspaceId,
        planned.desired,
        undefined,
        installationOwned,
      );
    } catch (error) {
      if (
        error instanceof SchemaValidationError &&
        error.issues.some((issue) => issue.requirement === 'required')
      )
        throw new AppError(
          422,
          'workspace_setup_required',
          'Complete workspace schema setup before installing an extension that adds business schema.',
          { issues: error.issues },
        );
      throw error;
    }
    if (bound && operations.length) {
      try {
        await checkExistingRecords(tx, caller.workspaceId, current, planned.desired, planned.ops);
      } catch (error) {
        if (!(error instanceof SchemaCheckError)) throw error;
        const records = await tx<{ id: string; label: string | null }[]>`
          select id, label from records where workspace_id = ${caller.workspaceId}
            and id = any(${error.recordIds}::uuid[]) order by label, id`;
        const labels = records.map((record) => record.label || record.id).join(', ');
        throw new AppError(422, 'bindings_invalid', `${error.message}. Records: ${labels}.`, {
          recordIds: error.recordIds,
          issues: error.issues,
        });
      }
    }
    const views = manifest.views.flatMap((view) => {
      const destination = bound?.plan.destinations[view.binding];
      const objectId = destination?.objects[0];
      if (!objectId) return [];
      return [
        {
          universalId: deriveUuid(`${view.universalId}:${objectId}`),
          objectId,
          name: view.name,
          kind: view.kind,
          fieldIds: view.fields.flatMap((key) => destination.fields[key]?.id ?? []),
        },
      ];
    });
    const viewActions = new Map<string, ExtensionPreview['views'][number]['action']>();
    const viewNotices: string[] = [];
    for (const view of views) {
      const [manager] = await tx<
        { installation_id: string }[]
      >`select installation_id from extension_contributions
        where kind = 'view' and universal_id = ${view.universalId}`;
      if (manager && manager.installation_id !== existing?.id)
        throw conflict(
          'schema_binding_conflict',
          `view ${view.universalId} belongs to another installation`,
        );
      const retained = owned.find((c) => c.kind === 'view' && c.universal_id === view.universalId);
      if (retained) {
        // A view the workspace deleted stays deleted. Its contribution row (and
        // old base) is kept so the identity stays managed and is not recreated;
        // no base is stored for a view that no longer exists.
        const [present] = await tx`select 1 from views where id = ${retained.element_id}`;
        if (!present) {
          viewActions.set(view.universalId, 'deleted_workspace');
          viewNotices.push(`View ${view.name} was deleted in this workspace; it is not recreated.`);
          continue;
        }
        // The stored definition is the publisher base this view was last applied from.
        if (hash(retained.definition) === hash(view)) {
          viewActions.set(view.universalId, 'retain');
          continue;
        }
        if (retained.definition.objectId !== view.objectId)
          throw conflict(
            'upgrade_conflict',
            `view ${view.universalId} moved to another object; use a new view identity`,
          );
        if (
          await managedViewEdited(
            tx,
            caller.workspaceId,
            retained.element_id,
            retained.definition as ManagedView,
          )
        ) {
          viewActions.set(view.universalId, 'keep_workspace');
          viewNotices.push(
            `View ${view.name} keeps the version edited in this workspace; this release's changes to it are not applied.`,
          );
          continue;
        }
        viewActions.set(view.universalId, 'update');
      } else viewActions.set(view.universalId, 'create');
      const object = planned.desired.objects.find(
        (o) => o.universalId === view.objectId && o.status === 'active',
      );
      if (
        !object ||
        view.fieldIds.some(
          (id) => !object.fields.some((f) => f.universalId === id && f.status === 'active'),
        )
      )
        throw conflict(
          'schema_binding_conflict',
          `view ${view.universalId} has unresolved schema identities`,
        );
    }
    // A change trigger needs its object. A watched field this workspace
    // doesn't have, or deleted, is skipped when changes are dispatched.
    const generation = existing?.generation ?? 0;
    const preview: ExtensionPreview = {
      planDigest: hash({
        workspace: caller.workspaceId,
        schema: workspace.schema_version,
        generation,
        release: release.digest,
        settings: input.settings,
        settingsRevision: existing?.settings_revision ?? 0,
        secretRefs: refs,
        draftId,
        ...(whatsappSignup ? { whatsappSignup } : {}),
        operation: input.turnOn ? 'turn-on' : input.installationId ? 'upgrade' : 'install',
        // The resolved targets by universal ID, so a rename or retype after
        // preview changes the digest.
        bindings: bound?.plan,
        runtimeReady: this.ready(manifest, release.digest),
        reconnect: input.reconnect === true,
        ...(input.retainBindings ? { retainBindings: true } : {}),
        replaceSourceAccount: input.replaceSourceAccount === true,
        grantChange: input.grantChange === true,
        // Whether a contributed view was edited decides how it is applied.
        views: [...viewActions],
        currentGrants: existing
          ? {
              actor: existing.granted_actor,
              scopes: existing.granted_scopes,
              uses: existing.granted_uses,
            }
          : null,
        uses,
      }),
      schemaVersion: workspace.schema_version,
      generation,
      releaseDigest: release.digest,
      operations: planned.ops,
      views: views.map((view) => ({
        universalId: view.universalId,
        name: view.name,
        action: viewActions.get(view.universalId) ?? 'retain',
      })),
      grants: {
        actor: manifest.requestedActor,
        scopes: manifest.scopes,
        uses,
      },
      // A configuring installation's access approval granted only read for
      // suggestions; turning it on is the first full grant, not a change.
      ...(existing && input.grantChange && existing.state !== 'configuring'
        ? {
            previousGrants: {
              actor: existing.granted_actor,
              scopes: existing.granted_scopes,
              uses: existing.granted_uses,
            },
          }
        : {}),
      ...(bound ? { bindings: bound.review } : {}),
      notices: [
        // Shown where model use is newly granted, before any call: a
        // release without configure grants it here, in its single approval.
        // An access approval for this release (configure) already said it.
        ...(modelNotice &&
        !approval &&
        (!existing || existing.state === 'uninstalled' || !existing.granted_uses.includes('model'))
          ? [modelNotice]
          : []),
        ...(manifest.calendar
          ? [
              manifest.calendar.qualify === 'guests'
                ? 'Teammates can see the title, time, guests, location, meeting link and description of meetings with guests, including personal meetings. Private events and calendars used only to block booking share busy time only.'
                : 'Writes meetings and busy times to the workspace calendar.',
            ]
          : []),
        // Approving the installation covers sign-in for the workspace's members.
        ...(manifest.sidebarLink
          ? ['Members can open this app signed in with their Retainer account.']
          : []),
      ],
      warnings: [
        ...bindingNotices,
        ...viewNotices,
        ...(replan && existing?.bindings && !input.retainBindings
          ? [
              'Imported history stays in its original objects.',
              ...(typeof manifest.source?.tasks === 'string' &&
              hash(existing.bindings.destinations[manifest.source.tasks] ?? null) !==
                hash(bound?.plan.destinations[manifest.source.tasks] ?? null)
                ? [
                    'Previously synced tasks will keep their current values and stop receiving source updates.',
                  ]
                : []),
            ]
          : []),
        ...(input.reconnect
          ? [
              input.replaceSourceAccount
                ? 'Reconnect stops current runs and retires the previous source account binding and callback addresses. Previously imported evidence stays in this workspace.'
                : 'Reconnect stops current runs and verifies the new credentials against the retained source account. A different account requires explicit account replacement.',
            ]
          : []),
        ...(this.ready(manifest, release.digest)
          ? []
          : [
              'Runtime activation is unavailable. This installation remains disabled and cannot ingest data.',
            ]),
      ],
    };
    return {
      preview,
      release,
      operations,
      existing,
      draftId,
      bound,
      replan,
      views,
      accessOnly,
      refs,
    };
  }

  async preview(caller: Caller, input: ExtensionInstallInput, propose = false) {
    scope(caller, 'schema:write');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      await lockInstallation(tx, caller.workspaceId, input.registrationId);
      const plan = await this.plan(tx, caller, input);
      if (propose && caller.actor.type === 'agent' && input.bindings) {
        const current = await loadSchemaState(tx, caller.workspaceId);
        const people = creationPolicy(plan.release.manifest, input.settings.createPeople);
        const review =
          plan.bound ??
          resolveBindingPlan(
            current,
            plan.release.manifest,
            input.bindings,
            plan.existing?.bindings,
            people,
          );
        await tx`insert into extension_binding_proposals(workspace_id,release_digest,choices,proposed_by)
          values(${caller.workspaceId},${plan.release.digest},${tx.json(jsonValue(input.bindings))},${tx.json(caller.actor)})
          on conflict(workspace_id,release_digest) do update
          set choices=excluded.choices,proposed_by=excluded.proposed_by,created_at=now()`;
        return { ...plan.preview, bindings: review.review, proposedBy: caller.actor };
      }
      return plan.preview;
    });
  }

  async install(
    caller: Caller,
    input: ExtensionInstallInput & { planDigest: string },
    key: string,
  ) {
    human(caller);
    scope(caller, 'schema:write');
    if (!key || key.length > 200)
      throw new AppError(
        400,
        'invalid_request',
        'Idempotency-Key of at most 200 characters required',
      );
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaExclusive(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      if (input.registrationId === WHATSAPP.registration) {
        if (!caller.userId) throw forbidden('Sign in as a workspace admin to install WhatsApp.');
        await lockWhatsAppAuthorization(tx, caller.workspaceId, caller.userId);
        if (!caller.staff) {
          const session = caller.person?.check;
          if (session?.kind !== 'session')
            throw forbidden('Sign in as a workspace admin to install WhatsApp.');
          await lockMemberShared(tx, caller.workspaceId, caller.userId);
          const [access] = await tx<
            { role: string }[]
          >`select role from retainer_session_access(${session.token},${caller.workspaceId})`;
          if (access?.role !== 'admin')
            throw forbidden('Only workspace admins can install WhatsApp.');
        }
      }
      await lockInstallation(tx, caller.workspaceId, input.registrationId);
      const requestHash = hash({ input, actor: caller.actor });
      const [receipt] = await tx<
        {
          request_hash: string;
          generation: number;
          response: ExtensionInstallation;
          current_generation: number;
        }[]
      >`
        select r.*, i.generation as current_generation from extension_receipts r
        join extension_installations i on i.id = r.installation_id and i.workspace_id = r.workspace_id
        where r.key = ${key}`;
      if (receipt) {
        if (receipt.request_hash !== requestHash)
          throw conflict('idempotency_conflict', 'idempotency key was used for another request');
        if (receipt.generation !== receipt.current_generation)
          throw conflict('stale_plan', 'installation generation changed since this request');
        return receipt.response;
      }
      const plan = await this.plan(tx, caller, input).catch((error: unknown) => {
        if (!(error instanceof AppError) || error.code !== 'bindings_invalid') throw error;
        throw new AppError(409, 'stale_plan', error.message, error.details);
      });
      if (plan.preview.planDigest !== input.planDigest)
        throw conflict('stale_plan', 'schema, settings or installation changed; preview again');
      return this.commitPlan(tx, caller, input, plan, key, requestHash);
    });
  }

  /**
   * Commits a validated plan: applies its schema, adopts the release and
   * queues setup. A reviewed install or upgrade and an automatic upgrade
   * (auto-upgrade.ts) both end here, under the same locks.
   */
  private async commitPlan(
    tx: Tx,
    caller: Caller,
    input: ExtensionInstallInput,
    plan: Plan,
    key: string,
    requestHash: string,
  ) {
    if (plan.accessOnly) return this.commitAccess(tx, caller, input, plan, key, requestHash);
    if (input.reconnect && plan.operations.length)
      throw conflict(
        'schema_binding_conflict',
        'repair schema bindings through a validated upgrade before reconnecting',
      );
    if (plan.existing) {
      if (await cleanupPending(tx, plan.existing.id))
        throw new AppError(
          409,
          'cleanup_pending',
          'wait for disconnect cleanup before changing the release',
          {
            retryAfterSeconds: 15,
          },
        );
    }
    if (plan.replan && plan.existing?.bindings) {
      const old = plan.existing.bindings;
      const adopted = plan.bound?.plan;
      const next = plan.release.manifest;
      const previous = this.catalog.find(
        plan.existing.registration_id,
        plan.existing.version,
      )?.manifest;
      const taskKey =
        typeof next.source?.tasks === 'string'
          ? next.source.tasks
          : typeof previous?.source?.tasks === 'string'
            ? previous.source.tasks
            : undefined;
      const context = {
        workspaceId: caller.workspaceId,
        actor: { type: plan.existing.granted_actor, id: plan.existing.id, name: old.extension },
        schema: await getSchema(tx, caller.workspaceId),
        confidenceThreshold: 0.5,
      };
      if (
        taskKey &&
        hash(old.destinations[taskKey] ?? null) !== hash(adopted?.destinations[taskKey] ?? null)
      ) {
        const tasks = await tx<{ record_id: string }[]>`
          select record_id from source_tasks where installation_id = ${plan.existing.id} and state = 'synced'`;
        const locked = await lockRecordsForUpdate(
          tx,
          caller.workspaceId,
          tasks.map((task) => task.record_id),
        );
        await detachEditedTasks(tx, context, locked, undefined, plan.existing.id);
      }
      for (const declaration of old.declarations) {
        const destination = old.destinations[declaration.key];
        const replacement = adopted?.destinations[declaration.key];
        if (!destination) continue;
        const released =
          declaration.owned && destination.objects.some((id) => !replacement?.objects.includes(id))
            ? [...destination.objects]
            : [];
        for (const field of declaration.fields) {
          const id = destination.fields[field.key]?.id;
          if (
            !id ||
            !(declaration.owned || field.owned) ||
            replacement?.fields[field.key]?.id === id
          )
            continue;
          released.push(id);
        }
        if (released.length)
          await tx`delete from extension_contributions where installation_id = ${plan.existing.id}
            and kind in ('object', 'field') and universal_id = any(${released}::uuid[])`;
      }
      const retainedViews = new Set(plan.views.map((view) => view.universalId));
      const releasedViews = (previous?.views ?? []).flatMap((view) => {
        const id = old.destinations[view.binding]?.objects[0];
        if (!id) return [];
        const universalId = deriveUuid(`${view.universalId}:${id}`);
        return retainedViews.has(universalId) ? [] : [universalId];
      });
      if (!adopted)
        await tx`delete from extension_contributions where installation_id = ${plan.existing.id}`;
      else if (releasedViews.length)
        await tx`delete from extension_contributions where installation_id = ${plan.existing.id}
          and kind = 'view' and universal_id = any(${releasedViews}::uuid[])`;
    }
    const result = await runSchemaChange(tx, {
      workspaceId: caller.workspaceId,
      actor: caller.actor,
      scopes: caller.scopes,
      operations: plan.operations,
      owner: 'workspace',
      reason: `Install extension ${plan.release.manifest.name}`,
      replacingBindingPlan: plan.replan ? plan.existing?.id : undefined,
    });
    if (result.status !== 'applied' && result.status !== 'unchanged')
      throw new AppError(
        409,
        'schema_binding_conflict',
        result.change?.error ?? 'The extension schema could not be applied.',
        result.recordIds ? { recordIds: result.recordIds } : undefined,
      );
    const preservedJobs = [];
    const starts: Record<string, string> = {};
    let dispatchAfter: string | undefined;
    if (plan.bound) {
      const old = plan.existing?.bindings;
      const installed =
        plan.existing &&
        this.catalog.find(plan.existing.registration_id, plan.existing.version)?.manifest;
      const [counter] = await tx<{ position: string }[]>`
        select position::text from change_counters where workspace_id = ${caller.workspaceId}`;
      const boundary = counter?.position ?? '0';
      const [dispatch] = plan.existing
        ? await tx<{ position: string; trigger_starts: Record<string, string> }[]>`
        select position::text, trigger_starts from change_dispatch where installation_id = ${plan.existing.id}`
        : [];
      const fingerprint = (
        trigger: ExtensionManifest['functions'][number]['trigger'],
        bindings: StoredBindingPlan | null | undefined,
      ) => {
        if (trigger.kind !== 'change') return null;
        const selected = bindings?.destinations[trigger.binding];
        return hash({
          trigger,
          objects: selected?.objects,
          fields: trigger.fields?.map((key) => selected?.fields[key]?.id),
        });
      };
      const unchanged = [];
      for (const fn of plan.release.manifest.functions) {
        if (fn.trigger.kind !== 'change') continue;
        const prior = installed?.functions.find((entry) => entry.universalId === fn.universalId);
        const keep = !!(
          old &&
          dispatch &&
          prior &&
          fingerprint(prior.trigger, old) === fingerprint(fn.trigger, plan.bound.plan)
        );
        if (keep) unchanged.push(fn.universalId);
        starts[fn.universalId] = keep
          ? (dispatch?.trigger_starts[fn.universalId] ?? '0')
          : boundary;
      }
      if (unchanged.length && plan.existing) {
        preservedJobs.push(
          ...(await tx<{ id: string; status: string }[]>`
          select id, status from extension_jobs where installation_id = ${plan.existing.id}
            and generation = ${plan.existing.generation} and trigger_kind = 'change'
            and status in ('queued', 'running') and function_id = any(${unchanged}::uuid[])`),
        );
      }
      if (Object.keys(starts).length)
        dispatchAfter = unchanged.length ? (dispatch?.position ?? boundary) : boundary;
    }
    if (plan.existing) {
      // A partial job past its deadline is failed with its incident, never just cancelled.
      await lockQueue(tx, caller.workspaceId, plan.existing.id);
      await sweepPartialReleases(tx, plan.existing.id);
      await cancelRuns(tx, plan.existing.id);
      if (input.reconnect || input.replaceSourceAccount)
        await tx`delete from source_sync_state where installation_id=${plan.existing.id}`;
    }
    const manifest = plan.release.manifest;
    const standalone = manifest.execution === 'standalone';
    // A standalone app with functions follows the hosted readiness rule: it
    // stays disabled where its functions cannot run (spec 8).
    const ready = this.ready(manifest, plan.release.digest);
    const setupKind =
      input.installationId && !input.reconnect && !input.turnOn ? 'upgrade' : 'install';
    const state = !ready
      ? 'disabled'
      : standalone
        ? 'active'
        : setupKind === 'upgrade'
          ? 'upgrading'
          : 'installing';
    // Standalone credentials survive a release change unless what they were
    // granted changes: the actor, the scopes, the execution model, the pinned
    // OAuth client (a release may drop it; the catalog only forbids switching)
    // or the account. The installed release is pinned, so this is the only
    // path by which its client can change.
    const previous = plan.existing
      ? resolveRelease(this.catalog.runtime, plan.existing)
      : undefined;
    const regrant =
      !!plan.existing &&
      (input.reconnect === true ||
        input.replaceSourceAccount === true ||
        plan.existing.granted_actor !== manifest.requestedActor ||
        !sameScopes(plan.existing.granted_scopes, manifest.scopes) ||
        !previous?.available ||
        previous.manifest.execution !== manifest.execution ||
        previous.manifest.oauthClientId !== manifest.oauthClientId ||
        // Landing disabled ends the app's credentials, as a disable does.
        (standalone && !ready));
    const [row] = await tx<Row[]>`insert into extension_installations
      (id,workspace_id, registration_id, version, release_digest, granted_actor, granted_scopes, granted_uses, settings, created_by, state, setup_kind, bindings, bindings_revision)
      values (${plan.draftId ?? tx`uuidv7()`},${caller.workspaceId}, ${manifest.universalId}, ${manifest.version}, ${plan.release.digest},
        ${manifest.requestedActor}, ${tx.json(manifest.scopes)}, ${tx.json(plan.preview.grants.uses)}, ${tx.json(input.settings)}, ${tx.json(caller.actor)}, ${state}, ${setupKind},
        ${plan.bound ? tx.json(jsonValue(plan.bound.plan)) : null}, 1)
      on conflict (workspace_id, registration_id) do update set state = excluded.state,setup_kind=excluded.setup_kind,
        last_error=null,connection_health='needs_reconnect',activated_at=null,cleanup_deadline=null,
        version = excluded.version, release_digest = excluded.release_digest,granted_scopes=excluded.granted_scopes,granted_uses=excluded.granted_uses,granted_actor=excluded.granted_actor,
        generation = extension_installations.generation + 1, settings = excluded.settings,
        grant_generation = extension_installations.grant_generation + ${regrant ? 1 : 0},
        settings_revision = extension_installations.settings_revision + 1,
        bindings = excluded.bindings,
        bindings_revision = greatest(1, extension_installations.bindings_revision + ${plan.replan ? 1 : 0}),
        updated_at = now()
      returning *`;
    if (!row) throw new Error('installation insert returned no row');
    if (manifest.universalId === WHATSAPP.registration) {
      if (!ready) throw conflict('connection_required', 'The WhatsApp runtime is unavailable.');
      const schema = await getSchema(tx, caller.workspaceId);
      whatsappBindings(schema, plan.bound?.plan ?? null);
      await lockWhatsApp(tx, caller.workspaceId);
      if (!plan.existing || ['uninstalled', 'configuring'].includes(plan.existing.state)) {
        const [claimed] = await tx<{ id: string; business: string }[]>`update whatsapp_connections
          set installation_id=${row.id},state='binding',extension_generation=${row.generation}
          where state='verified' and expires_at>clock_timestamp() and created_by->>'id'=${caller.actor.id}
          returning id,business`;
        if (!claimed) throw conflict('connection_required', 'Verify a current WhatsApp signup.');
        const [claim] =
          await tx`insert into whatsapp_number_claims(number_hash, workspace_id, connection_id)
          values(${hash(claimed.business)},${caller.workspaceId},${claimed.id}) on conflict do nothing returning 1`;
        if (!claim) throw conflict('whatsapp_ineligible', 'This business number is unavailable.');
      }
    }
    if (dispatchAfter !== undefined) {
      await tx`insert into change_dispatch(workspace_id,installation_id,generation,position,trigger_starts)
        values(${caller.workspaceId},${row.id},${row.generation},${dispatchAfter}::bigint,${tx.json(starts)})
        on conflict(workspace_id,installation_id) do update set generation=excluded.generation,
          position=excluded.position,trigger_starts=excluded.trigger_starts`;
      for (const job of preservedJobs)
        await tx`update extension_jobs set generation=${row.generation}, release_digest=${plan.release.digest},
          status='queued',code=null,lease_owner=null,lease_until=null,run_until=null,fence=fence+1,
          available_at=case when ${job.status}='running' then now() else available_at end,
          expires_at=greatest(expires_at,clock_timestamp()+interval '24 hours'),updated_at=now()
          where id=${job.id}`;
    }
    if (manifest.connection === 'member') {
      // Membership removal can run before setup finishes. Cache the hook
      // with the release adoption, under the same installation lock.
      const { functionId: disconnect, secrets } = disconnectHook(manifest);
      await tx`update extension_connections set disconnect_function_id=${disconnect},disconnect_secrets=${secrets}::text[]
        where installation_id=${row.id} and state<>'disconnected'`;
    }
    if (input.replaceSourceAccount) {
      await tx`delete from source_bindings where installation_id=${row.id}`;
      await tx`update webhook_bindings set state='retired',updated_at=clock_timestamp() where installation_id=${row.id} and state<>'retired'`;
    } else {
      // A route this release no longer declares can never be bound or
      // delivered again: retire it, or it holds its account hint forever.
      const routes = (manifest.webhooks ?? []).map((hook) => hook.route);
      await tx`update webhook_bindings set state='retired',updated_at=clock_timestamp()
        where installation_id=${row.id} and state<>'retired' and route<>all(${routes}::text[])`;
    }
    for (const [name, reference] of Object.entries(plan.refs)) {
      const [adopted] = await tx<
        { ok: boolean }[]
      >`select retainer_adopt_extension_secret(${reference}::uuid,${row.id}::uuid,${manifest.universalId}::uuid,${name}) as ok`;
      if (!adopted?.ok)
        throw conflict(
          'connection_required',
          'pending secret expired before installation completed',
        );
    }
    const schema = await loadSchemaState(tx, caller.workspaceId);
    const save = (kind: string, universalId: string, elementId: string, definition: unknown) =>
      saveContribution(tx, caller.workspaceId, row.id, kind, universalId, elementId, definition);
    for (const contribution of plan.bound?.contributions ?? []) {
      const element =
        contribution.kind === 'object'
          ? schema.objects.find((object) => object.universalId === contribution.id)
          : schema.objects
              .flatMap((object) => object.fields)
              .find((field) => field.universalId === contribution.id);
      if (!element?.id)
        throw conflict('binding_unavailable', 'A new binding destination is missing.');
      await save(contribution.kind, contribution.id, element.id, contribution.definition);
    }
    for (const view of plan.views) {
      const action = plan.preview.views.find((v) => v.universalId === view.universalId)?.action;
      if (!action) continue;
      const [retained] = await tx<
        { element_id: string; definition: ManagedView }[]
      >`select element_id, definition from extension_contributions where kind = 'view' and universal_id = ${view.universalId}`;
      if (retained && !plan.existing)
        throw conflict('schema_binding_conflict', 'view identity already managed');
      if (retained) {
        if (action === 'retain' || action === 'deleted_workspace') continue;
        if (
          action === 'update' &&
          !(await replaceManagedView(tx, caller, retained.element_id, retained.definition, view))
        )
          throw conflict('stale_plan', 'a contributed view changed; preview again');
        // Kept or replaced, the publisher base moves to this release.
        await save('view', view.universalId, retained.element_id, view);
        continue;
      }
      const object = schema.objects.find((o) => o.universalId === view.objectId);
      if (!object) throw conflict('schema_binding_conflict', 'view object missing');
      const created = await createViewInTransaction(tx, caller, object.nameSingular, {
        name: view.name,
        kind: 'table',
        visibility: 'workspace',
        columns: {
          order: view.fieldIds.map(
            (id) => object.fields.find((f) => f.universalId === id)?.name ?? '',
          ),
        },
      });
      await save('view', view.universalId, created.id, view);
    }
    // A person moving an installation back to an older release has chosen it:
    // the newest release is held, so an automatic upgrade does not undo that.
    // Any other change of release by a person clears an earlier hold.
    const previousRelease =
      plan.existing && plan.existing.state !== 'uninstalled' ? plan.existing.version : undefined;
    if (
      caller.actor.type !== 'system' &&
      previousRelease !== undefined &&
      previousRelease !== manifest.version
    ) {
      const newest = newestReleases(this.catalog.list()).get(manifest.universalId);
      const held =
        compareVersions(manifest.version, previousRelease) < 0 && newest ? newest.digest : null;
      await setHold(tx, row, held, held ? 'downgraded' : null);
    }
    const [presence] = await tx<
      { names: string[] }[]
    >`select retainer_extension_secret_names(${row.id}::uuid) as names`;
    row.secret_names = presence?.names ?? [];
    if (standalone && ready) {
      await tx`update extension_installations set connection_health='ok',activated_at=clock_timestamp() where id=${row.id}`;
      row.connection_health = 'ok';
    }
    // Setup learns which release it replaces; a first install or a reinstall after
    // uninstall starts fresh (null).
    const previousVersion =
      plan.existing && !['configuring', 'uninstalled'].includes(plan.existing.state)
        ? plan.existing.version
        : null;
    if (ready && !standalone)
      await this.queue().enqueueLifecycle(
        tx,
        caller.workspaceId,
        row.id,
        'install',
        previousVersion,
      );
    await tx`delete from extension_binding_proposals where release_digest = ${plan.release.digest}`;
    await tx`delete from extension_suggestions where installation_id=${row.id}`;
    await tx`delete from extension_access_approvals where installation_id=${row.id}`;
    const response = present(row);
    await tx`insert into extension_receipts (workspace_id, key, request_hash, installation_id, generation, response)
      values (${caller.workspaceId}, ${key}, ${requestHash}, ${row.id}, ${row.generation}, ${tx.json(jsonValue(response))})`;
    return response;
  }

  /** The release each registration upgrades to on its own, when this process can run it. */
  upgradeTargets(): UpgradeTarget[] {
    // The catalog and the deployed releases are fixed for this process.
    this.targets ??= upgradeTargets(this.catalog.list(), (release) =>
      this.ready(release.manifest, release.digest),
    );
    return this.targets;
  }
  private targets: UpgradeTarget[] | undefined;

  /**
   * What a read reports about an installation's upgrade (auto-upgrade.ts),
   * from the same targets and rules as the automatic pass, without a plan.
   */
  private availableUpgrade(row: Row) {
    return availableUpgrade({
      row,
      targets: this.upgradeTargets(),
      previousContract: () =>
        this.contract(row.release_digest, () => {
          const installed = resolveRelease(this.catalog.runtime, row);
          return installed.available ? installed.manifest : undefined;
        }),
      nextContract: (target) => {
        // Targets come from this catalog, so their release is always there.
        const contract = this.contract(
          target.digest,
          () => this.catalog.get(target.registrationId, target.version).manifest,
        );
        if (contract === undefined) throw new Error(`upgrade target ${target.digest} is missing`);
        return contract;
      },
    });
  }
  /**
   * A release's `contractHash` by digest, or undefined when this process cannot
   * resolve it. The catalog is fixed for the process, so each digest is
   * resolved and hashed once.
   */
  private contract(digest: string, manifest: () => ExtensionManifest | undefined) {
    if (!this.contracts.has(digest)) {
      const resolved = manifest();
      this.contracts.set(digest, resolved && contractHash(resolved));
    }
    return this.contracts.get(digest);
  }
  private readonly contracts = new Map<string, string | undefined>();

  /**
   * One automatic-upgrade pass (auto-upgrade.ts): every active installation
   * behind its target either upgrades as the system actor or is held for an
   * admin. Discovery runs as the executor; each upgrade runs in its workspace.
   */
  async upgradeDue(discoverySql: Sql, limit = 50) {
    const targets = this.upgradeTargets();
    const result = { upgraded: 0, held: 0, failed: 0 };
    if (!targets.length) return result;
    const due = await discoverySql<{ workspace_id: string; installation_id: string }[]>`
      select * from retainer_extension_upgrades_due(${limit},
        ${targets.map((t) => t.registrationId)}::uuid[], ${targets.map((t) => t.digest)}::text[])`;
    // Discovery takes the oldest rows first. A row that made no progress (it
    // failed, or a re-check under the lock skipped it) moves behind the rest,
    // so such rows never starve the others.
    const rotate = (item: (typeof due)[number]) =>
      inWorkspace(this.sql, item.workspace_id, async (tx) => {
        await tx`update extension_installations set updated_at = now() where id = ${item.installation_id}`;
      }).catch(() => {});
    for (const item of due) {
      // One installation's failure never stops the pass or the executor.
      try {
        const outcome = await this.autoUpgrade(item.workspace_id, item.installation_id, targets);
        if (outcome === 'upgraded') result.upgraded++;
        else if (outcome === 'held') result.held++;
        else await rotate(item);
      } catch (error) {
        result.failed++;
        const code = error instanceof AppError ? error.code : 'internal';
        log.error(
          `Automatic upgrade of extension installation ${item.installation_id} in workspace ${item.workspace_id} failed (${code}).`,
        );
        await rotate(item);
      }
    }
    return result;
  }

  /** Upgrades one installation to its target, holds it for an admin, or skips it. */
  async autoUpgrade(
    workspaceId: string,
    installationId: string,
    targets: readonly UpgradeTarget[] = this.upgradeTargets(),
  ): Promise<'upgraded' | 'held' | 'skipped'> {
    const caller: Caller = {
      workspaceId,
      actor: SYSTEM_ACTOR,
      scopes: ['read', 'write', 'schema:write', 'admin'],
    };
    type Candidate = Pick<
      Row,
      'id' | 'registration_id' | 'version' | 'state' | 'release_digest' | 'upgrade_held_digest'
    >;
    // Whether there is anything to do, checked again under the locks. The
    // same rules decide what a read reports (availableUpgrade).
    const due = async (tx: Tx, row: Candidate | undefined) => {
      const target = row && pendingTarget(row, targets);
      if (!row || !target || !autoUpgradeDue(row, target) || (await cleanupPending(tx, row.id)))
        return undefined;
      return target;
    };
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      // Before the exclusive schema lock, which blocks the workspace's writes.
      const [candidate] = await tx<Candidate[]>`select id, registration_id, version,
        state, release_digest, upgrade_held_digest from extension_installations where id = ${installationId}`;
      if (!candidate || !(await due(tx, candidate))) return 'skipped';
      await lockSchemaExclusive(tx, workspaceId);
      await lockInstallation(tx, workspaceId, candidate.registration_id);
      // Re-read under the lock: an admin may have upgraded, disabled or held it.
      const [current] = await tx<
        Row[]
      >`select * from extension_installations where id = ${installationId}`;
      const target = await due(tx, current);
      if (!current || !target) return 'skipped';
      const name = this.catalog.get(target.registrationId, target.version).manifest.name;
      const hold = async (reason: string) => {
        await setHold(tx, current, target.digest, reason);
        log.info(
          `Extension ${name} ${current.version} -> ${target.version} in workspace ${workspaceId}: held for an admin (${reason}).`,
        );
        return 'held' as const;
      };
      const input: ExtensionInstallInput = {
        registrationId: target.registrationId,
        version: target.version,
        installationId: current.id,
        settings: current.settings,
      };
      let plan: Plan;
      try {
        plan = await this.plan(tx, caller, input);
      } catch (error) {
        // A plan an admin could not approve unchanged either (more access, a
        // missing secret, a binding conflict) is held with its code.
        if (error instanceof AppError) return hold(error.code);
        throw error;
      }
      const previous = resolveRelease(this.catalog.runtime, current);
      const reason = holdReason({
        previous: previous?.available ? previous.manifest : undefined,
        next: plan.release.manifest,
        schemaOperations: plan.operations.length,
        viewActions: plan.preview.views.map((view) => view.action),
        storedPlan: current.bindings,
        plannedPlan: plan.bound?.plan,
      });
      if (reason) return hold(reason);
      // Unique per generation: an installation moved back by a person and
      // forward again later gets a new receipt.
      const key = `auto-upgrade:${current.id}:${current.generation}:${target.digest}`;
      await this.commitPlan(tx, caller, input, plan, key, hash({ input, actor: caller.actor }));
      log.info(
        `Extension ${name} upgraded from ${current.version} to ${target.version} in workspace ${workspaceId}.`,
      );
      return 'upgraded';
    });
  }

  private async commitAccess(
    tx: Tx,
    caller: Caller,
    input: ExtensionInstallInput,
    plan: Plan,
    key: string,
    requestHash: string,
  ) {
    const manifest = plan.release.manifest;
    let row = plan.existing;
    if (row?.state === 'active') {
      await this.clearConfigure(tx, row.id, plan.release.digest);
      await tx`insert into extension_access_approvals(workspace_id,installation_id,release_digest,generation,settings_revision,scopes,uses,actor,secret_refs,settings,approved_by)
        values(${caller.workspaceId},${row.id},${plan.release.digest},${row.generation},${row.settings_revision},${tx.json(manifest.scopes)},
          ${tx.json(plan.preview.grants.uses)},${manifest.requestedActor},${tx.json(plan.refs)},${tx.json(input.settings)},${tx.json(caller.actor)})
        on conflict(workspace_id,installation_id,release_digest) do update set generation=excluded.generation,
          settings_revision=excluded.settings_revision,scopes=excluded.scopes,uses=excluded.uses,actor=excluded.actor,secret_refs=excluded.secret_refs,
          settings=excluded.settings,approved_by=excluded.approved_by,approved_at=now()`;
      if (
        row.release_digest === plan.release.digest &&
        hasOptionalSetupModel(manifest) &&
        !row.granted_uses.includes('model')
      ) {
        const [approved] = await tx<Row[]>`update extension_installations
          set granted_uses=${tx.json(plan.preview.grants.uses)},updated_at=now()
          where id=${row.id} returning *`;
        if (!approved) throw notFound('extension installation');
        row = approved;
      }
    } else {
      if (row) await cancelRuns(tx, row.id);
      const [created] = await tx<
        Row[]
      >`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,granted_actor,granted_scopes,granted_uses,settings,created_by,state,bindings_revision)
        values(${plan.draftId ?? tx`uuidv7()`},${caller.workspaceId},${manifest.universalId},${manifest.version},${plan.release.digest},
          ${manifest.requestedActor},${tx.json(['read'])},${tx.json(plan.preview.grants.uses)},${tx.json(input.settings)},${tx.json(caller.actor)},'configuring',1)
        on conflict(workspace_id,registration_id) do update set version=excluded.version,release_digest=excluded.release_digest,
          granted_actor=excluded.granted_actor,granted_scopes=excluded.granted_scopes,granted_uses=excluded.granted_uses,settings=excluded.settings,state='configuring',
          created_by=excluded.created_by,generation=extension_installations.generation+1,settings_revision=extension_installations.settings_revision+1,
          bindings_revision=greatest(1,extension_installations.bindings_revision),
          last_error=null,activated_at=null,cleanup_deadline=null,created_at=now(),updated_at=now() returning *`;
      if (!created) throw new Error('installation insert returned no row');
      row = created;
      for (const [name, reference] of Object.entries(plan.refs)) {
        const [adopted] =
          await tx`select retainer_adopt_extension_secret(${reference}::uuid,${row.id}::uuid,${manifest.universalId}::uuid,${name}) as ok`;
        if (!adopted?.ok) throw conflict('connection_required', 'pending secret expired');
      }
    }
    await this.configureInTransaction(tx, caller, row, plan.release.manifest.version);
    const response = present(row);
    await tx`insert into extension_receipts(workspace_id,key,request_hash,installation_id,generation,response)
      values(${caller.workspaceId},${key},${requestHash},${row.id},${row.generation},${tx.json(jsonValue(response))})`;
    return response;
  }

  private async configureInTransaction(tx: Tx, caller: Caller, row: Row, version: string) {
    const target = this.catalog.get(row.registration_id, version);
    if (!configurable(row.state))
      throw conflict('installation_disabled', 'configure requires active or configuring');
    if (row.state === 'configuring' && target.digest !== row.release_digest)
      throw conflict('grant_required', 'cancel and approve access to the new release first');
    if (target.digest === row.release_digest) {
      if (hasOptionalSetupModel(target.manifest) && !row.granted_uses.includes('model'))
        throw conflict('grant_required', 'approve AI suggestions before requesting them');
    } else {
      const [approval] =
        await tx`select 1 from extension_access_approvals where installation_id=${row.id}
        and release_digest=${target.digest} and generation=${row.generation} and settings_revision=${row.settings_revision}`;
      if (!approval) {
        const previous = this.catalog.get(row.registration_id, row.version).manifest;
        const increased =
          target.manifest.requestedActor !== row.granted_actor ||
          target.manifest.scopes.some((s) => !row.granted_scopes.includes(s)) ||
          releaseUses(target.manifest).some((use) => !row.granted_uses.includes(use)) ||
          target.manifest.functions
            .filter((f) => f.trigger.kind === 'configure')
            .some((f) =>
              functionSecrets(target.manifest, f).some((s) => !previous.settings[s]?.secret),
            );
        if (increased)
          throw conflict('grant_required', 'approve target release access before configure');
        await tx`insert into extension_access_approvals(workspace_id,installation_id,release_digest,generation,settings_revision,scopes,uses,actor,settings,approved_by)
          values(${caller.workspaceId},${row.id},${target.digest},${row.generation},${row.settings_revision},${tx.json(target.manifest.scopes)},
            ${tx.json(releaseUses(target.manifest))},${target.manifest.requestedActor},${tx.json(row.settings)},${tx.json(caller.actor)})
          on conflict do nothing`;
      }
    }
    return this.queue().enqueueConfigure(tx, caller.workspaceId, row.id, target.digest, {
      reason:
        row.state === 'configuring'
          ? 'install'
          : target.digest !== row.release_digest
            ? 'upgrade'
            : 'requested',
      previousVersion: target.digest !== row.release_digest ? row.version : null,
      newOutputs:
        target.manifest.bindings?.flatMap((binding) =>
          binding.fields
            .filter((field) => !row.bindings?.destinations[binding.key]?.fields[field.key])
            .map((field) => field.key),
        ) ?? [],
    });
  }

  suggestions(caller: Caller, id: string, version?: string) {
    scope(caller, 'read');
    return getSuggestions(this.sql, this.catalog, caller, id, version);
  }

  private async clearConfigure(tx: Tx, id: string, digest: string) {
    await tx`update extension_attempts set status='cancelled',code='configure_cancelled',finished_at=now()
      where finished_at is null and job_id in(select id from extension_jobs where installation_id=${id} and release_digest=${digest} and trigger_kind='configure')`;
    await tx`update extension_jobs set status='cancelled',code='configure_cancelled',lease_owner=null,lease_until=null,run_until=null,fence=fence+1
      where installation_id=${id} and release_digest=${digest} and trigger_kind='configure' and status in ('queued','running')`;
    await tx`delete from extension_suggestions where installation_id=${id} and release_digest=${digest}`;
    await tx`delete from extension_access_approvals where installation_id=${id} and release_digest=${digest}`;
  }

  async cancelConfigure(caller: Caller, id: string, version?: string) {
    human(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      const [candidate] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!candidate) throw notFound('extension installation');
      await lockInstallation(tx, caller.workspaceId, candidate.registration_id);
      const release = this.catalog.get(candidate.registration_id, version ?? candidate.version);
      await this.clearConfigure(tx, id, release.digest);
      return { cancelled: true };
    });
  }

  async configure(caller: Caller, id: string, version?: string) {
    human(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      const [candidate] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!candidate) throw notFound('extension installation');
      await lockInstallation(tx, caller.workspaceId, candidate.registration_id);
      const [row] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!row) throw notFound('extension installation');
      return this.configureInTransaction(tx, caller, row, version ?? row.version);
    });
  }

  async issueKey(
    caller: Caller,
    id: string,
    input: { expectedGeneration: number; scopes: ('read' | 'write')[] },
  ) {
    human(caller);
    if (caller.staff) throw notFound('installation credentials');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const [candidate] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!candidate) throw notFound('extension installation');
      await lockInstallation(tx, caller.workspaceId, candidate.registration_id);
      const [current] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!current) throw notFound('extension installation');
      if (current.state !== 'active' || current.generation !== input.expectedGeneration)
        throw conflict('stale_plan', 'installation changed before issuing its credential');
      if (
        this.catalog.get(current.registration_id, current.version).manifest.execution !==
        'standalone'
      )
        throw new AppError(
          403,
          'forbidden',
          'only a standalone installation may receive an installation key',
        );
      if (
        !input.scopes.length ||
        new Set(input.scopes).size !== input.scopes.length ||
        input.scopes.some((scope) => !current.granted_scopes.includes(scope))
      )
        throw new AppError(
          422,
          'invalid_scopes',
          'credential scopes exceed the approved installation',
        );
      const [count] = await tx<
        { count: number }[]
      >`select count(*)::int as count from extension_credentials where installation_id=${id} and kind='key' and generation=${current.grant_generation} and revoked_at is null`;
      if ((count?.count ?? 0) >= 20)
        throw new AppError(
          429,
          'quota_exceeded',
          'revoke an unused installation key before issuing another',
        );
      const key = mintInstallationKey();
      const [credential] =
        await tx`insert into extension_credentials(workspace_id,installation_id,generation,kind,key_hash,prefix,scopes,created_by)
        values(${caller.workspaceId},${id},${current.grant_generation},'key',${hashInstallationKey(key)},${key.slice(0, 12)},${tx.json(input.scopes)},${tx.json(caller.actor)}) returning id,prefix,created_at`;
      if (!credential) throw new Error('installation credential insert returned no row');
      return {
        id: credential.id,
        key,
        prefix: credential.prefix,
        scopes: input.scopes,
        generation: current.grant_generation,
        createdAt: credential.created_at.toISOString(),
      };
    });
  }
  /**
   * The sidebar links of the workspace's active standalone apps (spec 8):
   * the path on the origin of the app's pinned OAuth client, naming the
   * installation so sign-in needs no workspace picker. An app whose client
   * has no single registered origin shows no link.
   */
  async appLinks(caller: Caller): Promise<{ links: ExtensionAppLink[] }> {
    if (caller.run || caller.installation)
      throw forbidden('runtime credentials cannot list sidebar app links');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const rows = await tx<Row[]>`select * from extension_installations
        where state='active' order by created_at,id`;
      const apps = rows.flatMap((row) => {
        const resolution = resolveRelease(this.catalog.runtime, row);
        const signIn = resolution.available ? sidebarSignIn(resolution.manifest) : null;
        return signIn && resolution.available
          ? [{ row, name: resolution.manifest.name, ...signIn }]
          : [];
      });
      if (!apps.length) return { links: [] };
      const origins = new Map(
        (
          await tx<{ client: string; origin: string | null }[]>`
            select c as client, retainer_extension_oauth_client_origin(c) as origin
            from unnest(${apps.map((app) => app.clientId)}::text[]) as c`
        ).map(({ client, origin }) => [client, origin]),
      );
      const links: ExtensionAppLink[] = [];
      for (const { row, name, link, clientId } of apps) {
        const origin = origins.get(clientId);
        if (!origin) continue;
        const url = new URL(link.path, origin);
        url.searchParams.set(SIDEBAR_INSTALLATION_PARAM, row.id);
        links.push({
          installationId: row.id,
          name,
          label: link.label,
          icon: link.icon,
          url: url.href,
        });
      }
      return { links };
    });
  }
  async credentials(caller: Caller, id: string) {
    human(caller);
    if (caller.staff) throw notFound('installation credentials');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const [installation] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!installation) throw notFound('extension installation');
      const rows =
        await tx`select id,kind,prefix,client_id,generation,scopes,created_at,revoked_at,pending from extension_credentials where installation_id=${id} order by created_at,id`;
      return {
        credentials: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          prefix: r.prefix,
          clientId: r.client_id,
          generation: r.generation,
          scopes: r.scopes,
          createdAt: r.created_at.toISOString(),
          revokedAt: r.revoked_at?.toISOString() ?? null,
          active:
            !r.revoked_at &&
            !r.pending &&
            r.generation === installation.grant_generation &&
            installation.state === 'active',
        })),
      };
    });
  }
  async revokeCredential(caller: Caller, id: string, credentialId: string) {
    human(caller);
    if (caller.staff) throw notFound('installation credentials');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const [installation] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!installation) throw notFound('extension installation');
      await lockInstallation(tx, caller.workspaceId, installation.registration_id);
      const [row] =
        await tx`update extension_credentials set revoked_at=coalesce(revoked_at,clock_timestamp()) where id=${credentialId} and installation_id=${id} returning id`;
      if (!row) throw notFound('installation credential');
      await tx`delete from oauth_grant_references where credential_id=${credentialId} and kind='installation'`;
      return { revoked: true };
    });
  }

  async updateSettings(
    caller: Caller,
    id: string,
    input: { expectedRevision: number; settings: ExtensionInstallInput['settings'] },
  ) {
    human(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      const [candidate] = await tx<Row[]>`select * from extension_installations where id = ${id}`;
      if (!candidate) throw notFound('extension installation');
      await lockInstallation(tx, caller.workspaceId, candidate.registration_id);
      const [current] = await tx<Row[]>`select * from extension_installations where id = ${id}`;
      if (!current) throw notFound('extension installation');
      // Uninstalling has already retired secrets and webhooks; a settings change
      // must not cancel its cleanup or turn it back into a disabled installation.
      if (current.state === 'configuring')
        throw conflict('installation_disabled', 'finish setup before changing settings');
      if (current.state === 'uninstalling')
        throw conflict('installation_disabled', 'uninstall is in progress; reinstall afterward');
      if (current.state === 'uninstalled')
        throw conflict('installation_disabled', 'reinstall before changing settings');
      if (current.settings_revision !== input.expectedRevision)
        throw conflict('stale_plan', 'settings revision changed');
      const release = this.catalog.get(current.registration_id, current.version);
      if (hash(input.settings) === hash(current.settings)) return present(current);
      if (
        current.bindings &&
        creationPolicy(release.manifest, input.settings.createPeople) !==
          current.bindings.createPeople
      )
        throw conflict(
          'binding_plan_required',
          'Review a new binding plan to change who can be created.',
        );
      // Account/credential changes need a reconnect flow; never treat them as ordinary settings.
      for (const [key, definition] of Object.entries(release.manifest.settings)) {
        if (
          (definition.secret && Object.hasOwn(input.settings, key)) ||
          (definition.reconnect && hash(current.settings[key]) !== hash(input.settings[key]))
        )
          throw conflict(
            'connection_required',
            'use reconnect to change provider credentials or account settings',
          );
        if (
          definition.level !== 'connection' &&
          !definition.secret &&
          definition.required &&
          !Object.hasOwn(input.settings, key)
        )
          throw new AppError(422, 'invalid_settings', 'required setting missing', { key });
      }
      if (Buffer.byteLength(JSON.stringify(input.settings)) > 65536)
        throw new AppError(413, 'quota_exceeded', 'settings exceed 64 KiB');
      for (const [key, value] of Object.entries(input.settings)) {
        const definition = release.manifest.settings[key];
        if (
          !definition ||
          definition.level === 'connection' ||
          typeof value !== definition.type ||
          definition.secret ||
          (definition.options && !definition.options.includes(String(value))) ||
          (definition.consent && value !== true)
        )
          throw new AppError(
            422,
            'invalid_settings',
            'unknown, secret or incorrectly typed setting',
            { key },
          );
      }
      // Ordinary settings update in place: runs started under the old values are
      // fenced (new generation), but the installation stays enabled and its
      // standalone credentials keep their grant.
      await cancelRuns(tx, id, current.generation + 1);
      // The scan cursor and any open enumeration were computed under the old
      // settings (a backfill window, a filter). Resuming from them could skip
      // items the new settings bring into scope, so the next scan starts over.
      await tx`delete from source_sync_state where installation_id=${id}`;
      const standalone = release.manifest.execution === 'standalone';
      // Hosted setup binds the source account and webhooks to a generation, so a
      // running installation re-runs setup at the new one, exactly like an upgrade.
      const running = !standalone && ['active', 'installing', 'upgrading'].includes(current.state);
      const ready = running && this.activation.has(current.release_digest);
      const state: Row['state'] = !running
        ? current.state
        : !ready
          ? 'disabled'
          : current.state === 'installing'
            ? 'installing'
            : 'upgrading';
      const [updated] = await tx<
        Row[]
      >`update extension_installations set settings = ${tx.json(input.settings)},
        settings_revision = settings_revision + 1, generation = generation + 1, state = ${state},
        setup_kind = case when ${state} = 'upgrading' then 'upgrade' else setup_kind end,
        last_error = case when ${running} then null else last_error end,
        connection_health = case when ${running} then 'needs_reconnect' else connection_health end,
        activated_at = case when ${running} then null else activated_at end,
        grant_generation = grant_generation + case when ${state} = 'disabled' and state <> 'disabled' then 1 else 0 end,
        updated_at = now()
        where id = ${id} returning *`;
      if (!updated) throw notFound('extension installation');
      if (ready)
        await this.queue().enqueueLifecycle(tx, caller.workspaceId, id, 'install', current.version);
      return present(updated);
    });
  }

  async enable(caller: Caller, id: string) {
    human(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      const [candidate] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!candidate) throw notFound('extension installation');
      await lockInstallation(tx, caller.workspaceId, candidate.registration_id);
      const [current] = await tx<Row[]>`select * from extension_installations where id=${id}`;
      if (!current) throw notFound('extension installation');
      const enabled = ['active', 'installing', 'upgrading'].includes(current.state);
      await redeemCliAction(
        tx,
        caller.cli,
        'enable extension',
        id,
        'admin',
        !enabled && {
          kind: 'Enabled extension',
          detail: `enable extension: ${id}`,
          urgent: true,
          undo: `retainer extension disable ${id}`,
          workspacePath: `extensions/${id}`,
        },
      );
      if (enabled) return present(current);
      if (['configuring', 'uninstalled', 'uninstalling'].includes(current.state))
        throw conflict('installation_disabled', 'finish setup or reinstall before enabling');
      const manifest = this.catalog.get(current.registration_id, current.version).manifest;
      const standalone = manifest.execution === 'standalone';
      if (!this.ready(manifest, current.release_digest))
        throw conflict(
          'incompatible_runtime',
          'no reviewed executable is deployed for this release',
        );
      const plan = await this.plan(tx, caller, {
        installationId: id,
        registrationId: current.registration_id,
        version: current.version,
        settings: current.settings,
      });
      if (plan.operations.length)
        throw conflict(
          'schema_binding_conflict',
          'retained schema bindings must be repaired with a validated upgrade',
        );
      await cancelRuns(tx, id, current.generation + 1);
      const [row] = await tx<
        Row[]
      >`update extension_installations set state=${standalone ? 'active' : 'installing'},setup_kind='install',generation=generation+1,
        connection_health=${standalone ? 'ok' : 'needs_reconnect'},last_error=null,activated_at=case when ${standalone} then clock_timestamp() else null end,updated_at=now() where id=${id} returning *`;
      if (!row) throw notFound('extension installation');
      if (caller.cli) {
        row.state_changed_by = caller.actor;
        await tx`update extension_installations set state_changed_by=${tx.json(jsonValue(caller.actor))} where id=${id}`;
      }
      if (!standalone)
        await this.queue().enqueueLifecycle(tx, caller.workspaceId, id, 'install', current.version);
      return present(row);
    });
  }

  canRunWhatsApp(installation: { version: string; release_digest: string }) {
    return releaseAvailability(
      this.catalog.runtime,
      { ...installation, registration_id: WHATSAPP.registration },
      this.activation,
    ).available;
  }

  async transition(
    caller: Caller,
    id: string,
    state: 'disabled' | 'uninstalled',
    guard?: { authorize: (tx: Tx) => Promise<void>; check: (tx: Tx) => Promise<void> },
  ) {
    human(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      await guard?.authorize(tx);
      const [candidate] = await tx<Row[]>`select * from extension_installations where id = ${id}`;
      if (!candidate) throw notFound('extension installation');
      const session =
        candidate.registration_id === WHATSAPP.registration &&
        caller.userId &&
        caller.person?.check.kind === 'session'
          ? { userId: caller.userId, token: caller.person.check.token }
          : undefined;
      if (session) {
        await lockWhatsAppAuthorization(tx, caller.workspaceId, session.userId);
        await lockMemberShared(tx, caller.workspaceId, session.userId);
      }
      await lockInstallation(tx, caller.workspaceId, candidate.registration_id);
      // Re-read after acquiring the lock: another transition may have committed
      // since the routing lookup. Disable must never reverse an uninstall.
      const [current] = await tx<Row[]>`select * from extension_installations where id = ${id}`;
      if (!current) throw notFound('extension installation');
      await recheckElevation(tx, caller.cli, 'admin', {
        kind: state === 'disabled' ? 'Disabled extensions' : 'Removed extensions',
        detail: `${state}: extension ${id}`,
        ...(state === 'disabled'
          ? { undo: `retainer extension enable ${id}`, workspacePath: `extensions/${id}` }
          : { urgent: true }),
      });
      if (session) {
        const [access] = await tx<
          { role: string }[]
        >`select role from retainer_session_access(${session.token},${caller.workspaceId})`;
        if (access?.role !== 'admin') throw forbidden('Only workspace admins can manage WhatsApp.');
      }
      await guard?.check(tx);
      const retryWhatsApp =
        state === 'uninstalled' &&
        current.registration_id === WHATSAPP.registration &&
        ['uninstalled', 'uninstalling'].includes(current.state) &&
        (current.state === 'uninstalled' || current.last_error !== null) &&
        !!(
          await tx`select 1 from whatsapp_connections where installation_id=${id} and state='cleanup'`
        )[0];
      if (['uninstalled', 'uninstalling'].includes(current.state) && !retryWhatsApp)
        return present(current);
      if (state === 'uninstalled' && current.registration_id === WHATSAPP.registration)
        await disconnectWhatsApp(tx, caller.workspaceId, id);
      const resolution =
        state === 'uninstalled' ? resolveRelease(this.catalog.runtime, current) : undefined;
      if (current.state === 'configuring' && state !== 'uninstalled')
        throw conflict('installation_disabled', 'cancel or finish setup');
      const nextState =
        current.state !== 'configuring' &&
        resolution?.available &&
        resolution.manifest.execution === 'hosted' &&
        this.activation.has(current.release_digest)
          ? 'uninstalling'
          : state;
      const nextGeneration =
        current.generation + (current.state === nextState && current.last_error === null ? 0 : 1);
      await cancelRuns(tx, id, nextGeneration);
      // Repeating a disable keeps the grant: every path that disables a standalone
      // installation already advanced it, and paths that disable without doing so
      // (hosted setup failures) have no standalone credentials to revoke.
      const [row] = await tx<
        Row[]
      >`update extension_installations set state = ${nextState},last_error=null,
        cleanup_deadline=case when ${nextState}='uninstalling' then clock_timestamp()+interval '24 hours' else null end,
        generation = generation + case when state = ${nextState} and last_error is null then 0 else 1 end,
        grant_generation = grant_generation + case when state = ${nextState} then 0 else 1 end, updated_at = now()
        where id = ${id} returning *`;
      if (!row) throw notFound('extension installation');
      if (caller.cli || row.state_changed_by) {
        row.state_changed_by = caller.cli ? caller.actor : null;
        await tx`update extension_installations
          set state_changed_by=${row.state_changed_by ? tx.json(jsonValue(row.state_changed_by)) : null}
          where id=${id}`;
      }
      if (state === 'uninstalled') {
        await retireInstallation(tx, caller.workspaceId, id, disconnectConnection);
        await disconnectResourceCalendars(tx, caller.workspaceId, id);
      } else {
        await clearInstallationReview(tx, id);
      }
      if (current.state === 'configuring') {
        await tx`delete from extension_kv where installation_id=${id}`;
        await tx`delete from extension_jobs where installation_id=${id}`;
        await tx`select retainer_finish_extension_cleanup(${id}::uuid)`;
      }
      if (nextState === 'uninstalling')
        await this.queue().enqueueLifecycle(tx, caller.workspaceId, id, 'uninstall');
      else if (nextState === 'uninstalled') {
        if (await failDisconnectCleanup(tx, id, 'cleanup_unavailable')) {
          row.last_error = 'cleanup_unavailable';
          await tx`update extension_installations set last_error='cleanup_unavailable' where id=${id}`;
        }
      }
      return present(row);
    });
  }
}

async function saveContribution(
  tx: Tx,
  workspaceId: string,
  installationId: string,
  kind: string,
  universalId: string,
  elementId: string,
  definition: unknown,
) {
  await tx`insert into extension_contributions (workspace_id, installation_id, kind, universal_id, element_id, definition)
    values (${workspaceId}, ${installationId}, ${kind}, ${universalId}, ${elementId}, ${tx.json(jsonValue(definition))})
    on conflict (workspace_id, kind, universal_id) do update set definition = excluded.definition
      where extension_contributions.installation_id = excluded.installation_id`;
}
