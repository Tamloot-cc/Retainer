import { type AccessRequest, pendingAccessRequests } from '../db/automation-access.js';
import type { Sql } from '../db/client.js';
import { enqueueMail } from '../db/mail.js';
import { lockWhatsAppAuthorization, setScope } from '../db/tx.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';

/** One transactional claim and enqueue per owner/candidate. The delivery worker already retries mail. */
export async function prepareAutomationAccessMail(sql: Sql, origin: string, until: number) {
  while (Date.now() < until) {
    const worked = await sql.begin(async (tx) => {
      const [notice] = await tx<
        (Pick<AccessRequest, 'candidateId' | 'kind' | 'ownerId'> & {
          workspace: string;
          name: string;
        })[]
      >`
        select n.workspace_id as workspace,w.name,n.candidate_id as "candidateId",n.kind,n.owner_id as "ownerId"
        from automation_access_notices n join workspaces w on w.id=n.workspace_id
        where n.queued_at is null and w.deletion_scheduled_at is null order by n.created_at limit 1`;
      if (!notice) return false;
      await tx`set local role retainer_app`;
      await setScope(tx, notice.workspace);
      await lockWhatsAppAuthorization(tx, notice.workspace, notice.ownerId);
      await lockJobConfiguration(tx, notice.workspace);
      const [claimed] = await tx`update automation_access_notices set queued_at=clock_timestamp()
        where workspace_id=${notice.workspace} and kind=${notice.kind} and candidate_id=${notice.candidateId}
          and owner_id=${notice.ownerId} and queued_at is null returning owner_id`;
      if (!claimed) return true;
      const [request] = await pendingAccessRequests(tx, notice.workspace, notice.ownerId, notice);
      if (!request) return true; // Already declined, replaced, approved or inaccessible.
      await tx`set local role retainer_control`;
      const [user] = await tx<
        { email: string }[]
      >`select email from users where id=${request.ownerId} and email_verified`;
      if (user)
        await enqueueMail(tx, {
          recipient: user.email,
          subject: `Retainer: account access to allow in ${notice.name}`,
          body: `An automation (${request.title}) is waiting for permission to use your connected account. Open Retainer to review what it can do and allow or decline access.`,
          link: new URL(request.path, origin).href,
        });
      return true;
    });
    if (!worked) return;
  }
}
