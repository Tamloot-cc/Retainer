#!/usr/bin/env node
import { accountsMode, loadConfig, mailOrigin, ownerDatabaseUrl } from './config.js';
import { createSql } from './db/client.js';
import { runCli } from './operator/commands.js';
import { twilioTemplates } from './voice-agent-runtime/whatsapp-provider.js';

/** `retainer-ops`: the operator CLI (7.1). Talks to DATABASE_URL directly. */
const config = loadConfig();
const sql = createSql(ownerDatabaseUrl(config), { max: 2 });
try {
  process.exitCode = await runCli(process.argv.slice(2), {
    sql,
    whatsappTemplates:
      config.RETAINER_TWILIO_ACCOUNT_SID && config.RETAINER_TWILIO_AUTH_TOKEN
        ? twilioTemplates(config.RETAINER_TWILIO_ACCOUNT_SID, config.RETAINER_TWILIO_AUTH_TOKEN)
        : undefined,
    accountsMode: accountsMode(config),
    mailOrigin: mailOrigin(config),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} finally {
  await sql.end({ timeout: 5 });
}
