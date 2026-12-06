import type { RecordingParticipant } from '@retainer/shared';
import type { Tx } from '../db/tx.js';

type StoredLink = {
  link: 'about' | 'participant';
  handle: string | null;
  record_id: string | null;
  role: string | null;
};

function visibleLinks(tx: Tx, recordId: string) {
  return tx`
    select l.link,l.handle,target.id as record_id,l.role
    from event_links l
    left join records target on target.id=l.record_id and target.deleted_at is null
      and target.private_to_user is null
      and exists(select 1 from object_types o where o.id=target.object_type_id and o.status='active')
    where l.event_id=${recordId}
    order by l.position,l.id`;
}

function participants(links: StoredLink[]): RecordingParticipant[] {
  return links
    .filter((link) => link.link === 'participant' && (link.handle || link.record_id))
    .map((link) => ({
      ...(link.handle ? { handle: link.handle } : {}),
      ...(link.record_id ? { recordId: link.record_id } : {}),
      ...(link.role ? { role: link.role } : {}),
    }));
}

/** Read the visible defaults together so a redaction cannot split the title and participants. */
export async function entryDefaults(tx: Tx, entry: string | null) {
  if (!entry) return null;
  const [record] = await tx<{ label: string | null; links: StoredLink[]; managed: boolean }[]>`
    select r.label,
      exists(select 1 from calendar_meetings m where m.record_id=r.id) as managed,
      coalesce((select json_agg(links) from (${visibleLinks(tx, entry)}) links),'[]'::json) as links
    from records r join calendar_entries c on c.record_id=r.id
    where r.id=${entry} and r.deleted_at is null`;
  return record
    ? {
        title: record.label,
        managed: record.managed,
        participants: participants(record.links),
        about: record.links.flatMap((link) =>
          link.link === 'about' && link.record_id ? [link.record_id] : [],
        ),
      }
    : null;
}

export async function loggedDefaults(tx: Tx, event: string) {
  const [record] = await tx<{ label: string | null; links: StoredLink[] }[]>`
    select r.label,
      coalesce((select json_agg(links) from (${visibleLinks(tx, event)}) links),'[]'::json) as links
    from records r where r.id=${event} and r.deleted_at is null`;
  return record ? { title: record.label, participants: participants(record.links) } : null;
}
