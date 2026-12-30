import {
  type Actor,
  type AgentArtifact,
  type AgentCheckProblem,
  type AgentCheckResult,
  type AgentDefinition,
  type AgentManifest,
  agentDefinitionSchema,
} from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { liveJobMember, lockJobMember } from '../job-runtime/authority.js';
import { lockJobConfiguration, lockPlanRouting } from '../job-runtime/delivery.js';
import { wakeFailingJobs } from '../job-runtime/state.js';
import { type AgentValidation, agentValidation, codeDigest, exportProblems } from './code.js';
import { PLAN_ERA, versionColumns } from './definition.js';
import type { ExtensionTools } from './extension-tools.js';
import type { Mailboxes } from './mail.js';
import { checkEmailTrigger, checkTriggers, syncTriggers } from './triggers.js';

/**
 * An agent's versions from save to live (agents-rebuild-step-2 §5). One without
 * code goes live as it is saved. One with code waits for its check, and goes
 * live only while its plan still points at it.
 */

/** After this many sandbox failures a check ends as `unavailable`. */
const MAX_CHECK_ATTEMPTS = 3;

export type VersionPorts = {
  mailboxes: Mailboxes;
  extensions?: ExtensionTools | undefined;
};
type Saved = { id: string; number: number; live: boolean };

const setValidation = (tx: Tx, workspaceId: string, id: string, validation: AgentValidation) =>
  tx`update job_plan_versions set validation=${tx.json(jsonValue(validation))}
    where workspace_id=${workspaceId} and id=${id}`;

/** A check nobody waits for any more ends here. The version stays, and can be restored. */
export async function clearPending(tx: Tx, workspaceId: string, planId: string, except?: string) {
  await tx`update job_plan_versions v set validation='{"status":"replaced"}'::jsonb
    from job_plans p where p.workspace_id=${workspaceId} and p.id=${planId}
      and v.workspace_id=p.workspace_id and v.id=p.pending_version_id
      and v.validation->>'status'='pending' and v.id is distinct from ${except ?? null}::uuid`;
  await tx`update job_plans set pending_version_id=${except ?? null}
    where workspace_id=${workspaceId} and id=${planId}`;
}

/** The agent runs this version from now on. The caller holds the configuration lock exclusively. */
async function activate(tx: Tx, workspaceId: string, planId: string, versionId: string) {
  const [version] = await tx<
    { definition: AgentDefinition; created_by: Actor; status: string }[]
  >`select v.definition,v.created_by,p.status from job_plan_versions v
      join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
    where v.workspace_id=${workspaceId} and v.plan_id=${planId} and v.id=${versionId}`;
  if (!version) throw new Error('missing agent version');
  await clearPending(tx, workspaceId, planId);
  await tx`update job_plan_versions set approved_at=coalesce(approved_at,clock_timestamp()),
      approved_by=coalesce(approved_by,${tx.json(jsonValue(version.created_by))})
    where workspace_id=${workspaceId} and id=${versionId}`;
  await tx`update job_plans set active_version_id=${versionId},updated_at=clock_timestamp()
    where workspace_id=${workspaceId} and id=${planId}`;
  if (version.status !== 'draft')
    await syncTriggers(tx, workspaceId, planId, version.definition, version.created_by);
  await wakeFailingJobs(tx, workspaceId, [planId]);
}

export async function insertVersion(
  tx: Tx,
  ports: VersionPorts,
  by: { workspaceId: string; actor: Actor; userId: string },
  planId: string,
  input: { name: string; description: string | null; definition: AgentDefinition },
): Promise<Saved> {
  const ws = by.workspaceId;
  const definition = await checkTriggers(tx, ws, input.definition);
  const [live] = await tx<{ definition: AgentDefinition | null; status: string }[]>`
    select v.definition,p.status from job_plans p left join job_plan_versions v on v.workspace_id=p.workspace_id
      and v.id=p.active_version_id
    where p.workspace_id=${ws} and p.id=${planId}`;
  await ports.extensions?.check(tx, ws, by.userId, definition, live?.definition ?? null);
  const columns = await versionColumns(tx, ws, ports.mailboxes, definition);
  // Said now, and not only once the code passed its check.
  if (live && live.status !== 'draft') await checkEmailTrigger(tx, ws, planId, definition);
  // The core runs only an approved version. Going live is the approval: there is no step for it.
  const [version] = await tx<{ id: string; number: number }[]>`
    insert into job_plan_versions(workspace_id,plan_id,number,name,description,goal,
      completion_criteria,input_schema,definition,grant_ceiling,limits,rules,validation,
      member_user_id,created_by)
    select ${ws},${planId},coalesce(max(number),0)+1,${input.name},${input.description},
      ${PLAN_ERA.goal},${PLAN_ERA.completionCriteria},${tx.json(PLAN_ERA.inputSchema)},
      ${tx.json(jsonValue(definition))},${tx.json(jsonValue(columns.grant))},
      ${tx.json(jsonValue(columns.limits))},
      ${columns.rules ? tx.json(jsonValue(columns.rules)) : null},
      ${tx.json({ status: definition.code ? 'pending' : 'valid' })},${by.userId},
      ${tx.json(jsonValue(by.actor))}
    from job_plan_versions where workspace_id=${ws} and plan_id=${planId} returning id,number`;
  if (!version) throw new Error('agent version insert returned no row');
  if (definition.code) await clearPending(tx, ws, planId, version.id);
  else await activate(tx, ws, planId, version.id);
  return { ...version, live: !definition.code };
}

/**
 * An earlier version runs again. Code that passed once goes live at once, and
 * any other is checked first. The member who restores it is whom its triggers
 * act for.
 */
export async function restoreVersion(
  tx: Tx,
  ports: VersionPorts,
  by: { workspaceId: string; userId: string },
  planId: string,
  versionId: string,
): Promise<Saved | undefined> {
  const ws = by.workspaceId;
  const [version] = await tx<
    {
      number: number;
      definition: AgentDefinition | null;
      validation: unknown;
      live: AgentDefinition | null;
    }[]
  >`select v.number,v.definition,v.validation,a.definition as live
    from job_plan_versions v join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
      left join job_plan_versions a on a.workspace_id=p.workspace_id and a.id=p.active_version_id
    where v.workspace_id=${ws} and v.plan_id=${planId} and v.id=${versionId}`;
  if (!version?.definition) return;
  // What it needs may be gone since it was saved.
  await ports.extensions?.check(tx, ws, by.userId, version.definition, version.live);
  await versionColumns(tx, ws, ports.mailboxes, version.definition);
  await tx`update job_plan_versions set member_user_id=${by.userId}
    where workspace_id=${ws} and id=${versionId}`;
  const live = agentValidation(version.validation).status === 'valid';
  if (live) await activate(tx, ws, planId, versionId);
  else {
    await setValidation(tx, ws, versionId, { status: 'pending' });
    await clearPending(tx, ws, planId, versionId);
  }
  return { id: versionId, number: version.number, live };
}

export type ClaimedCheck = {
  workspaceId: string;
  planId: string;
  versionId: string;
  definition: AgentDefinition;
  code: string;
  attempt: number;
  last: boolean;
};

/** Checks the code of saved versions, and compiles live code again for a newer runner. */
export class AgentChecks {
  constructor(
    private readonly sql: Sql,
    private readonly ports: VersionPorts,
  ) {}

  /** Takes one version to check. Another worker looks again a minute later if this one dies. */
  async claim(workspaceId: string, versionId?: string): Promise<ClaimedCheck | null> {
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const [row] = await tx<
        { id: string; plan_id: string; definition: unknown; attempt: number }[]
      >`with candidate as (
          select v.id from job_plans p join job_plan_versions v on v.workspace_id=p.workspace_id
            and v.id=p.pending_version_id
          where p.workspace_id=${workspaceId} and p.kind='agent' and p.status<>'archived'
            and v.validation->>'status'='pending'
            and (${versionId ?? null}::uuid is null or v.id=${versionId ?? null})
            and coalesce((v.validation->>'nextCheckAt')::timestamptz,'-infinity')<=clock_timestamp()
          order by v.created_at,v.id limit 1 for update of v skip locked
        ) update job_plan_versions v set validation=jsonb_build_object('status','pending',
          'attempt',coalesce((v.validation->>'attempt')::int,0)+1,
          'nextCheckAt',clock_timestamp()+interval '1 minute')
        from candidate where v.id=candidate.id
        returning v.id,v.plan_id,v.definition,(v.validation->>'attempt')::int as attempt`;
      if (!row) return null;
      const definition = agentDefinitionSchema.parse(row.definition);
      return {
        workspaceId,
        planId: row.plan_id,
        versionId: row.id,
        definition,
        code: definition.code ?? '',
        attempt: row.attempt,
        last: row.attempt >= MAX_CHECK_ATTEMPTS,
      };
    });
  }

  /** The check ended without a word about the code. It is tried again, up to three times. */
  async unavailable(claimed: ClaimedCheck, message: string, final = claimed.last) {
    await inWorkspace(this.sql, claimed.workspaceId, async (tx) => {
      if (final)
        await this.settle(tx, claimed, {
          status: 'invalid',
          unavailable: true,
          problems: [{ code: 'check_unavailable', message }],
        });
      else
        await tx`update job_plan_versions set validation=validation-'nextCheckAt'
            || jsonb_build_object('nextCheckAt',clock_timestamp()+interval '5 seconds')
          where workspace_id=${claimed.workspaceId} and id=${claimed.versionId}
            and validation->>'status'='pending'
            and (validation->>'attempt')::int=${claimed.attempt}`;
    });
  }

  /** Only for the attempt that is current, so a slow worker overwrites nothing. */
  private async settle(tx: Tx, claimed: ClaimedCheck, validation: AgentValidation) {
    const [row] = await tx`update job_plan_versions set validation=${tx.json(jsonValue(validation))}
      where workspace_id=${claimed.workspaceId} and id=${claimed.versionId}
        and validation->>'status'='pending' and (validation->>'attempt')::int=${claimed.attempt}
      returning id`;
    return !!row;
  }

  /**
   * Saves what the check found. Code that passed goes live in this same
   * transaction, unless a newer choice was made while it was checked.
   */
  async finish(claimed: ClaimedCheck, result: AgentCheckResult): Promise<'live' | 'failed' | null> {
    const { workspaceId, planId, versionId, definition } = claimed;
    const problems: AgentCheckProblem[] = exportProblems(definition, result).map(
      ({ code, message, line, column }) => ({
        code,
        message,
        ...(line !== undefined && { line }),
        ...(column !== undefined && { column }),
      }),
    );
    const { artifact, manifest } = result;
    if (
      !problems.length &&
      (!artifact || !manifest || artifact.sourceDigest !== codeDigest(claimed.code))
    )
      throw new Error('the check returned no artifact of this code');
    const fail = (found: AgentCheckProblem[]) =>
      inWorkspace(this.sql, workspaceId, async (tx) =>
        (await this.settle(tx, claimed, { status: 'invalid', problems: found })) ? 'failed' : null,
      );
    if (problems.length) return fail(problems);
    try {
      return await inWorkspace(this.sql, workspaceId, async (tx) => {
        await lockSchemaShared(tx, workspaceId);
        const [saved] = await tx<{ member: string | null }[]>`select member_user_id as member
          from job_plan_versions where workspace_id=${workspaceId} and id=${versionId}`;
        if (saved?.member) await lockJobMember(tx, workspaceId, saved.member);
        await lockJobConfiguration(tx, workspaceId, true);
        await lockPlanRouting(tx, workspaceId, planId);
        const [plan] = await tx`select 1 from job_plans where workspace_id=${workspaceId}
          and id=${planId} and pending_version_id=${versionId} and status<>'archived' for update`;
        if (!plan) return null;
        const passed = { status: 'valid', artifact, manifest } as const;
        if (!(await this.settle(tx, claimed, passed))) return null;
        const member = saved?.member && (await liveJobMember(tx, workspaceId, saved.member));
        if (!member || member.role === 'viewer')
          throw new AppError(
            409,
            'member_access_lost',
            'The member who saved this version can no longer change agents here. Another Editor or Admin can save it again.',
          );
        await versionColumns(tx, workspaceId, this.ports.mailboxes, definition);
        await activate(tx, workspaceId, planId, versionId);
        return 'live';
      });
    } catch (error) {
      // What only shows as it goes live. The version that runs keeps running.
      if (!(error instanceof AppError) || error.status >= 500) throw error;
      return fail([{ code: error.code, message: error.message }]);
    }
  }

  /** Saves live code compiled for the runner of this release. The version stays as it is. */
  async recompiled(
    workspaceId: string,
    versionId: string,
    result: { artifact: AgentArtifact; manifest: AgentManifest },
  ) {
    await inWorkspace(
      this.sql,
      workspaceId,
      (
        tx,
      ) => tx`update job_plan_versions set validation=validation || ${tx.json(jsonValue(result))}::jsonb
        where workspace_id=${workspaceId} and id=${versionId} and validation->>'status'='valid'`,
    );
  }
}
