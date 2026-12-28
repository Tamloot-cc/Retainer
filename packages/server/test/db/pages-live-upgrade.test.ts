import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl, migrationsFolderBefore, retryingDeadlocks } from '../helpers/db.js';

// Pages that filled links once now read their record live (docs/specs/pages-agent-first.md §10).

it('keeps each page’s record type, fields, newest links and answers', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_upgrade_${Math.random().toString(16).slice(2, 10)}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  await admin.unsafe(`create database "${name}"`);
  const folder = await migrationsFolderBefore('0320_pages_live');
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  try {
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent'])
      await sql.unsafe(`create extension if not exists ${extension}`);
    await retryingDeadlocks(() => migrate(drizzle(sql), { migrationsFolder: folder }));

    const [ws, patient, visit, dana, noa, appointment, letter, notice] = Array.from(
      { length: 8 },
      () => randomUUID(),
    ) as [string, string, string, string, string, string, string, string];
    const [objects, links] = [
      { patient: randomUUID(), visit: randomUUID() },
      {
        old: randomUUID(),
        newest: randomUUID(),
        noa: randomUUID(),
        expired: randomUUID(),
        revoked: randomUUID(),
        blank: randomUUID(),
        everyone: randomUUID(),
        addressed: randomUUID(),
        recipientOnly: randomUUID(),
      },
    ];
    const actor = JSON.stringify({ type: 'user', id: 'desk' });
    const parameters = JSON.stringify([
      { key: 'visit', type: 'record', objectId: objects.visit, fields: { when: 'starts_at' } },
      {
        key: 'patient',
        type: 'record',
        objectId: objects.patient,
        recipient: true,
        fields: { price: 'quoted_price', patientName: 'name' },
      },
      { key: 'note', type: 'text' },
    ]);
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into workspaces (id, organization_id, name, slug) values (${ws}, ${ws}, 'Clinic', 'clinic')`;
      await tx`insert into object_types (id, workspace_id, universal_id, name_singular, name_plural,
          label_singular, label_plural, owner, status, created_by)
        values (${patient}, ${ws}, ${objects.patient}, 'patient', 'patients', 'Patient', 'Patients', 'workspace', 'active', ${actor}),
               (${visit}, ${ws}, ${objects.visit}, 'visit', 'visits', 'Visit', 'Visits', 'workspace', 'active', ${actor})`;
      await tx`insert into records (id, workspace_id, object_type_id, created_by, updated_by)
        values (${dana}, ${ws}, ${patient}, ${actor}, ${actor}),
               (${noa}, ${ws}, ${patient}, ${actor}, ${actor}),
               (${appointment}, ${ws}, ${visit}, ${actor}, ${actor})`;
      for (const [id, filled] of [
        [letter, parameters],
        [notice, JSON.stringify([])],
      ] as const) {
        await tx`insert into pages (id, workspace_id, title, html, parameters, revision, version, published,
            created_by, updated_by)
          values (${id}, ${ws}, 'Page', '<p>', ${filled}, 1, 1, true, ${actor}, ${actor})`;
        await tx`insert into page_versions (workspace_id, page_id, version, title, html, parameters,
            revision, published_by)
          values (${ws}, ${id}, 1, 'Page', '<p>', ${filled}, 1, ${actor})`;
      }
      const link = async (
        id: string,
        day: number,
        record: string | null,
        {
          page = letter,
          filled = record,
          expires = null as string | null,
          revoked = null as string | null,
        } = {},
      ) => {
        await tx`insert into page_links (id, workspace_id, page_id, version, token, submit_ref, submit_key,
            data, created_by, created_at, expires_at, revoked_at)
          values (${id}, ${ws}, ${page}, 1, ${id}, ${id}, ${id},
            ${JSON.stringify({ patientName: `Day ${day}` })}, ${actor}, ${`2026-12-0${day}T00:00:00Z`}, ${expires}, ${revoked})`;
        // The visit comes first, and is not the record the page is about.
        // A recipient who did not fill the patient has a row of their own, before the others.
        const rows = [
          ...(record && record !== filled ? [[record, null, true] as const] : []),
          ...(record ? [[appointment, 'visit', false] as const] : []),
          ...(filled ? [[filled, 'patient', filled === record] as const] : []),
        ];
        for (const [position, [id_, parameter, recipient]] of rows.entries())
          await tx`insert into page_link_records (workspace_id, link_id, record_id, position, parameter, is_recipient)
            values (${ws}, ${id}, ${id_}, ${position}, ${parameter}, ${recipient})`;
      };
      await link(links.old, 1, dana);
      await link(links.newest, 2, dana);
      await link(links.noa, 3, noa);
      await link(links.expired, 4, dana, { expires: '2026-12-05T00:00:00Z' });
      await link(links.revoked, 5, dana, { revoked: '2026-12-06T00:00:00Z' });
      await link(links.blank, 6, null);
      await link(links.everyone, 7, null, { page: notice });
      // Noa's plan, sent to Dana, still shows Noa's. With no patient filled, it shows nobody's.
      await link(links.addressed, 8, dana, { filled: noa });
      await link(links.recipientOnly, 9, dana, { filled: null });
      await tx`insert into page_submissions (workspace_id, page_id, version, link_id, attempt,
          digest, answers, received_by)
        values (${ws}, ${letter}, 1, ${links.old}, 'a', 'd', '[]'::jsonb, ${actor})`;
    });
    await sql.end();

    await retryingDeadlocks(() => runMigrations(url));

    const after = postgres(url, { max: 1, onnotice: false });
    try {
      const shown = {
        object_id: objects.patient,
        fields: [
          { key: 'name', name: 'patientName' },
          { key: 'quoted_price', name: 'price' },
        ],
      };
      for (const table of ['pages', 'page_versions'])
        expect(
          await after.unsafe(
            `select object_id, fields from ${table} order by object_id nulls last`,
          ),
          table,
        ).toEqual([shown, { object_id: null, fields: [] }]);
      const kept = await after`select id, record_id, revoked_at is null as open from page_links
        order by created_at`;
      expect(kept).toEqual([
        { id: links.old, record_id: dana, open: false },
        { id: links.newest, record_id: dana, open: true },
        { id: links.noa, record_id: noa, open: false },
        { id: links.expired, record_id: dana, open: false },
        { id: links.revoked, record_id: dana, open: false },
        { id: links.blank, record_id: null, open: false },
        { id: links.everyone, record_id: null, open: true },
        { id: links.addressed, record_id: noa, open: true },
        { id: links.recipientOnly, record_id: null, open: false },
      ]);
      expect(await after`select data from page_submissions`).toEqual([
        { data: { patientName: 'Day 1' } },
      ]);
    } finally {
      await after.end();
    }
  } finally {
    await sql.end();
    await rm(folder, { recursive: true, force: true });
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
