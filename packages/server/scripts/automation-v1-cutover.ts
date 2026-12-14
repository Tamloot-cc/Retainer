import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadConfig, ownerDatabaseUrl } from '../src/config.js';
import { createSql } from '../src/db/client.js';
import { cutoverInventory, resetTestAutomations } from '../src/operator/automation-cutover.js';

const { values } = parseArgs({
  options: { inventory: { type: 'string' }, 'confirm-workspace': { type: 'string' } },
});
if (!values.inventory) throw new Error('Provide --inventory <path> with the exact test resources.');
const inventory = cutoverInventory.parse(JSON.parse(await readFile(values.inventory, 'utf8')));
const sql = createSql(ownerDatabaseUrl(loadConfig()), { max: 1 });
try {
  console.log(
    JSON.stringify(
      await resetTestAutomations(sql, inventory, values['confirm-workspace']),
      null,
      2,
    ),
  );
} finally {
  await sql.end();
}
