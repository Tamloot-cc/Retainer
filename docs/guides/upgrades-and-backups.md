# Upgrades and backups

Before an upgrade, note your image version and back up Postgres. If you use external file storage, pause writes for a coordinated backup.

Dump the bundled Compose database to a file on the host.

```sh
docker compose -f docker/compose.yml exec -T postgres \
  pg_dump -U retainer -d retainer -Fc > retainer-backup.dump
```

Use your service, role, and database names. Secure the dump, configuration, and secrets for authentication and stored data. Back up the file volume or bucket if you use one.

Restore to a separate instance and test records, API authentication, and file downloads if configured.

For upgrade ordering, migration commands, and Postgres version requirements, follow [Upgrading](../self-hosting.md#upgrading). For the relationship between Postgres metadata and file bytes, see [File storage](../files.md).

For workspace administration and review from your terminal, see the [Retainer CLI](../cli/index.mdx).
