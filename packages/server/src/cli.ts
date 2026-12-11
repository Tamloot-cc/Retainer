#!/usr/bin/env node
import {
  accountsMode,
  accountsOrigin,
  loadConfig,
  mailConfigured,
  ownerDatabaseUrl,
} from './config.js';
import { createSql } from './db/client.js';
import { runCli } from './operator/commands.js';

/** `retainer-ops`: the operator CLI (7.1). Talks to DATABASE_URL directly. */
const config = loadConfig();
const sql = createSql(ownerDatabaseUrl(config), { max: 2 });
try {
  process.exitCode = await runCli(process.argv.slice(2), {
    sql,
    accountsMode: accountsMode(config),
    mailOrigin: mailConfigured(config) ? accountsOrigin(config) : undefined,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} finally {
  await sql.end({ timeout: 5 });
}
