import { liveNotice } from '../automations/live.js';
import type { Sql } from '../db/client.js';
import { enqueueMail } from '../db/mail.js';
import { setScope } from '../db/tx.js';

/** One email when a person's agent took something live, claimed and queued in one transaction. */
export async function prepareAutomationLiveMail(sql: Sql, origin: string, until: number) {
  while (Date.now() < until) {
    const worked = await sql.begin(async (tx) => {
      const [due] = await tx<{ id: string; workspace_id: string; owner_id: string }[]>`
        select r.id,r.workspace_id,r.owner_id from automation_requests r
        join workspaces w on w.id=r.workspace_id
        where r.live_at is not null and r.notified_at is null and w.deletion_scheduled_at is null
        order by r.live_at limit 1`;
      if (!due) return false;
      await tx`set local role retainer_app`;
      await setScope(tx, due.workspace_id);
      const [claimed] = await tx`update automation_requests set notified_at=clock_timestamp()
        where workspace_id=${due.workspace_id} and id=${due.id} and notified_at is null returning id`;
      if (!claimed) return true;
      const notice = await liveNotice(tx, due.workspace_id, due.id);
      if (!notice?.news) return true;
      await tx`set local role retainer_control`;
      const [user] = await tx<
        { email: string }[]
      >`select email from users where id=${due.owner_id} and email_verified and disabled_at is null`;
      if (user)
        await enqueueMail(tx, {
          recipient: user.email,
          subject: `Retainer: ${notice.title} is live in ${notice.workspace}`,
          body: [
            `${notice.agent} turned on ${notice.title} for you.`,
            notice.summary,
            ...(notice.reach.length
              ? [`It can:\n${notice.reach.map((text) => `- ${text}`).join('\n')}`]
              : []),
            'To pause it or undo the change, open it in Retainer.',
          ].join('\n\n'),
          link: new URL(notice.path, origin).href,
        });
      return true;
    });
    if (!worked) return;
  }
}
