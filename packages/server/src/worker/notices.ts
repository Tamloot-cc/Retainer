import type { Sql } from '../db/client.js';
import { enqueueMail, type Mail } from '../db/mail.js';
import type { Tx } from '../db/tx.js';

type Window = {
  id: string;
  login_id: string;
  recipient: string;
  origin: string;
  name: string;
  slug: string;
  ended: boolean;
  digest_due: boolean;
};
type Notice = {
  id: string;
  kind: string;
  detail: string;
  undo: string;
  urgent: boolean;
  created_at: Date;
  queued: boolean;
  workspace_path: string | null;
};

function grouped(rows: Notice[], workspaceUrl: string) {
  const groups = new Map<string, Notice[]>();
  for (const row of rows) {
    const group = groups.get(row.kind) ?? [];
    group.push(row);
    groups.set(row.kind, group);
  }
  return [...groups]
    .map(([kind, group]) => {
      const instructions = [
        ...new Set(
          group.map((row) =>
            row.workspace_path ? `${row.undo}\n${workspaceUrl}/${row.workspace_path}` : row.undo,
          ),
        ),
      ].join('\n');
      const first = group[0]?.created_at.toISOString();
      const last = group.at(-1)?.created_at.toISOString();
      return `${kind}: ${group.length} (${first}${last !== first ? ` to ${last}` : ''})\n${instructions}`;
    })
    .join('\n\n');
}

async function queueWindow(tx: Tx, window: Window) {
  const workspaceUrl = `${window.origin}/app/w/${encodeURIComponent(window.slug)}`;
  const history = `${window.origin}/app/cli/approve/${window.id}#history`;
  const accountLink = `${window.origin}/app/account#cli-${window.login_id}`;
  const notices = await tx<
    Notice[]
  >`select id,kind,detail,undo,urgent,created_at,queued,workspace_path from cli_notices
    where window_id=${window.id} and (${window.ended} or not queued) order by created_at,id`;
  // Collected in order and inserted together.
  const mails: Mail[] = [];
  const queue = (title: string, body: string, link = history) =>
    mails.push({
      recipient: window.recipient,
      subject: `${title} in ${window.name}`,
      body,
      link,
      accountLink,
    });
  const pending = notices.filter(
    (row) => !row.queued && (row.urgent || window.digest_due || window.ended),
  );
  for (const row of pending.filter((row) => row.urgent)) {
    queue(
      row.kind,
      `${row.detail}\n${row.created_at.toISOString()} · Retainer CLI, unattended\n${row.undo}`,
      row.workspace_path ? `${workspaceUrl}/${row.workspace_path}` : history,
    );
  }
  const digest = pending.filter((row) => !row.urgent);
  if (digest.length) queue('Unattended activity', grouped(digest, workspaceUrl));
  if (window.ended)
    queue(
      'Unattended window ended',
      grouped(notices, workspaceUrl) || 'No actions were taken during this window.',
    );
  await enqueueMail(tx, mails);
  if (pending.length)
    await tx`update cli_notices set queued=true where id=any(${pending.map((row) => row.id)}::uuid[])`;
  if (window.ended) {
    await tx`update cli_windows set summarized=true where approval_id=${window.id}`;
  } else if (window.digest_due) {
    await tx`update cli_windows set next_digest_at=clock_timestamp()+interval '15 minutes' where approval_id=${window.id}`;
  }
}

/** Hold the approval lock while taking the final count so an in-flight action cannot be omitted. */
export async function prepareNotices(sql: Sql, until: number) {
  while (Date.now() < until) {
    const worked = await sql.begin(async (tx) => {
      const [window] = await tx<
        Window[]
      >`select w.approval_id as id,a.login_id,w.recipient,w.origin,ws.name,ws.slug,e.ended,
        w.next_digest_at<=clock_timestamp() as digest_due
        from cli_windows w join cli_approvals a on a.id=w.approval_id join cli_logins l on l.id=a.login_id
        join workspaces ws on ws.id=a.workspace_id
        cross join lateral (select a.status<>'approved' or a.expires_at<=clock_timestamp()
          or l.revoked_at is not null or ws.deletion_scheduled_at is not null as ended) e
        where not w.summarized and (e.ended or w.next_digest_at<=clock_timestamp()
          or exists(select 1 from cli_notices n where n.window_id=w.approval_id and n.urgent and not n.queued))
        order by w.next_digest_at,w.approval_id limit 1 for update of a,w skip locked`;
      if (!window) return false;
      await queueWindow(tx, window);
      return true;
    });
    if (!worked) break;
  }
}
