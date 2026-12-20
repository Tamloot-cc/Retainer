import type { Sql } from '../db/client.js';

/** Read-only deployment inventory. Returns release hashes/counts, never workspace identities or settings. */
export async function extensionReleaseStatus(sql: Sql, available: readonly string[]) {
  const [jobs] = await sql`select to_regclass('public.extension_jobs') as name`;
  const [leases] = jobs?.name
    ? await sql<{ count: number }[]>`
    select count(*)::int as count from extension_jobs where status='running' and lease_until>clock_timestamp()`
    : [];
  const activeLeases = leases?.count ?? 0;
  const [table] = await sql`select to_regclass('public.extension_installations') as name`;
  if (!table?.name)
    return { compatible: true, activeLeases, references: [], missingReleaseDigests: [] };
  // Forward bootstrap may precede the lifecycle migration that adds cleanup leases.
  const [columns] = await sql<{ cleanup: boolean }[]>`select exists(select 1 from pg_attribute
    where attrelid='public.extension_installations'::regclass and attname='cleanup_deadline' and not attisdropped) as cleanup`;
  const references = await sql<
    {
      releaseDigest: string;
      installations: number;
      registrationId: string | null;
      version: string | null;
      counts: Record<string, number>;
    }[]
  >`
    select release_digest as "releaseDigest",count(*)::int as installations,
      case when count(distinct registration_id)=1 then min(registration_id::text) end as "registrationId",
      case when count(distinct version)=1 then min(version) end as version,
      jsonb_build_object(
        'active', count(*) filter (where state='active'),
        'disabled', count(*) filter (where state='disabled'),
        'transition', count(*) filter (where state in ('installing','upgrading','uninstalling')),
        'setupFailed', count(*) filter (where state='setup_failed'),
        'cleanup', ${columns?.cleanup ? sql`count(*) filter (where cleanup_deadline>statement_timestamp())` : sql`0`}
      ) as counts
    from extension_installations
    where state<>'uninstalled' ${columns?.cleanup ? sql`or cleanup_deadline>statement_timestamp()` : sql``}
    group by release_digest order by release_digest`;
  const allowed = new Set(available),
    missingReleaseDigests = references
      .filter((row) => !allowed.has(row.releaseDigest))
      .map((row) => row.releaseDigest);
  return {
    compatible: missingReleaseDigests.length === 0,
    activeLeases,
    references,
    missingReleaseDigests,
  };
}
