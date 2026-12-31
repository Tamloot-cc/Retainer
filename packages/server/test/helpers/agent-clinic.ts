import { randomUUID } from 'node:crypto';
import { inWorkspace } from '../../src/db/tx.js';
import { createPage, type PagesHost, publishPage } from '../../src/pages/service.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { type AgentWorld, PAGES_ORIGIN, required } from './agents.js';

const HOUR = 3_600_000;
/** A whole hour, some days from now. */
export const inDays = (days: number, hour = 9) => {
  const at = new Date(Date.now() + days * 24 * HOUR);
  at.setUTCHours(hour, 0, 0, 0);
  return at.toISOString();
};
export const later = (at: string, hours: number) =>
  new Date(Date.parse(at) + hours * HOUR).toISOString();

/** A clinic's visits, which take the time of who gives them, and its published pages. */
export async function clinicOf(w: Omit<AgentWorld, 'agent' | 'start' | 'definition'>) {
  const { sql, workspaceId, caller, owner } = w;
  const change = await inWorkspace(sql, workspaceId, (tx) =>
    runSchemaChange(tx, {
      workspaceId,
      actor: caller.actor,
      scopes: ['schema:write', 'admin'],
      operations: [
        {
          op: 'create_object',
          object: {
            nameSingular: 'visit',
            namePlural: 'visits',
            labelSingular: 'Visit',
            labelPlural: 'Visits',
            labelField: 'title',
            fields: [
              { name: 'title', label: 'Title', type: 'text' },
              { name: 'startsAt', label: 'Starts at', type: 'date_time' },
              { name: 'endsAt', label: 'Ends at', type: 'date_time' },
              { name: 'meeting', label: 'Meeting', type: 'text' },
              {
                name: 'practitioner',
                label: 'Practitioner',
                type: 'member',
              },
              {
                name: 'patient',
                label: 'Patient',
                type: 'relation',
                settings: {
                  targetObject: 'person',
                  relationCardinality: 'many_to_one',
                  inverseField: 'visits',
                },
              },
            ],
            calendar: {
              start: 'startsAt',
              end: 'endsAt',
              entry: 'meeting',
              blocks: { field: 'practitioner' },
            },
          },
        },
      ],
    }),
  );
  if (change.status !== 'applied') throw new Error(JSON.stringify(change));

  const visit = async (startsAt: string, member: string, title = 'Visit') =>
    (
      await createRecord(sql, caller, 'visit', {
        title,
        startsAt,
        endsAt: later(startsAt, 1),
        practitioner: member,
      })
    ).id;
  const patient = async (first: string, values: Record<string, unknown> = {}) =>
    (await createRecord(sql, caller, 'person', { name: { first, last: 'Levi' }, ...values })).id;
  const visits = () =>
    owner<{ id: string; label: string }[]>`select r.id,r.label from records r
      join object_types o on o.id=r.object_type_id where r.workspace_id=${workspaceId}
      and o.name_singular='visit' and r.deleted_at is null order by r.label`;

  const host: PagesHost = { sql, origin: PAGES_ORIGIN };
  const page = async (options: { record?: boolean; publish?: boolean } = {}) => {
    const { id, revision } = await createPage(host, caller, {
      title: 'Card',
      html: '<p id="name"></p>',
      ...((options.record ?? true) && { object: 'person', fields: ['name', 'jobTitle'] }),
    });
    if (options.publish ?? true) await publishPage(host, caller, id, revision);
    return id;
  };

  /** A member's synced calendar over the next month. `lost`: it stopped syncing. */
  async function memberCalendar(member: string, options: { lost?: boolean } = {}) {
    const calendar = randomUUID();
    const [account, connection] = [randomUUID(), randomUUID()];
    const email = `${member}@example.test`;
    const [installation] = await owner<{ id: string }[]>`
      select id from extension_installations where workspace_id=${workspaceId} limit 1`;
    const { id: installationId } = required(installation);
    await owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
      values(${account},${workspaceId},${randomUUID()},'fixture',${account},${email})`;
    await owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
      values(${connection},${workspaceId},${installationId},${owner.json({ type: 'user', id: member })},
        ${member},'active','ok',${account})`;
    await owner`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,installation_id,
        connection_id,source_account_id,sync_interval,state,synced_at,covered_from,covered_to)
      values(${calendar},${workspaceId},'member',${member},${email},${email},${installationId},
        ${connection},${account},300,'active',
        ${options.lost ? owner`now()-interval '2 days'` : owner`now()`},
        now()-interval '1 day',now()+interval '30 days')`;
    return {
      /** A meeting on it, for a visit to be linked to. */
      meeting: async (startsAt: string) => {
        const { id } = await createRecord(sql, caller, 'calendarEntry', {
          title: 'Meeting',
          startsAt,
          endsAt: later(startsAt, 1),
        });
        await owner`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
          values(${workspaceId},${calendar},${id})`;
        return id;
      },
      busy: (start: string, end: string) =>
        owner`insert into calendar_busy(workspace_id,calendar_id,source_item_id,starts_at,ends_at)
          values(${workspaceId},${calendar},${randomUUID()},${start},${end})`,
    };
  }
  const edit = (id: string, values: Record<string, unknown>) =>
    patchRecord(sql, caller, id, { values });
  return { visit, visits, patient, page, host, memberCalendar, edit };
}
