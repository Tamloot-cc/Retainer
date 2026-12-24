import type { Sql } from '../db/client.js';
import { enqueueMail } from '../db/mail.js';
import { inWorkspace } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { lockJobConfiguration, lockPlanRouting } from '../job-runtime/delivery.js';
import { setPlanPause } from '../job-runtime/pause.js';

export function pauseForIncident(
  sql: Sql,
  workspace: { id: string; slug: string; name: string },
  id: string,
  reason: string,
  origin?: string,
) {
  return inWorkspace(sql, workspace.id, async (tx) => {
    await lockJobConfiguration(tx, workspace.id, true);
    await lockPlanRouting(tx, workspace.id, id);
    const [plan] = await tx<
      { id: string; status: 'active' | 'paused' | 'archived' | 'draft' }[]
    >`select id,status from job_plans where workspace_id=${workspace.id} and id=${id} for update`;
    if (!plan) throw notFound('job plan');
    if (plan.status === 'paused') return { id, status: 'paused' };
    if (plan.status !== 'active')
      throw new AppError(409, 'plan_not_active', 'Only a running shared plan can be paused.');
    await setPlanPause(tx, workspace.id, plan, 'paused');
    await tx`update job_plans set operator_pauses=operator_pauses || jsonb_build_object('at',clock_timestamp(),'actor',jsonb_build_object('type','system','id','operator'),'reason',${reason}::text) where id=${id}`;
    if (origin) {
      const admins = await tx<
        { email: string }[]
      >`select u.email from workspaces w join organization_members om on om.organization_id=w.organization_id
        join users u on u.id=om.user_id left join workspace_members wm on wm.user_id=u.id and wm.workspace_id=w.id
        where w.id=${workspace.id} and (om.role in ('owner','admin') or wm.role='admin') and u.email_verified and u.disabled_at is null`;
      await enqueueMail(
        tx,
        admins.map((admin) => ({
          recipient: admin.email,
          subject: `Operator paused a job plan in ${workspace.name}`,
          body: `The operator paused plan ${id} in ${workspace.name}.\nReason: ${reason}`,
          link: `${origin}/app/w/${encodeURIComponent(workspace.slug)}/jobs/plans/${id}`,
        })),
      );
    }
    return { id, status: 'paused' };
  });
}
