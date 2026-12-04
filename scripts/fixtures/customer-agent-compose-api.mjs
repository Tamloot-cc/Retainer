import { customerAgentDefinition } from '@retainer/shared';
import { createApiKey } from './dist/auth/keys.js';
import { loadConfig, ownerDatabaseUrl } from './dist/config.js';
import { CustomerConversations } from './dist/customer-agents/conversation.js';
import { CustomerAgents } from './dist/customer-agents/service.js';
import { createRuntimeSql, createSql } from './dist/db/client.js';
import { inWorkspace } from './dist/db/tx.js';
import { ExtensionCatalog } from './dist/extensions/catalog.js';
import { assignCustomerNumber } from './dist/operator/customer-numbers.js';
import { createWorkspace } from './dist/workspaces/workspaces.js';

const config = loadConfig();
const owner = createSql(ownerDatabaseUrl(config));
const sql = createRuntimeSql(config);
try {
  const workspace = await createWorkspace(owner, {
    name: 'Compose customer agents',
    template: 'starter',
  });
  const actor = { type: 'user', id: 'compose-owner' };
  const { key } = await createApiKey(owner, {
    workspace: workspace.id,
    name: 'Compose owner',
    actor,
    scopes: ['admin'],
  });
  const caller = { workspaceId: workspace.id, actor, scopes: ['admin'] };
  const agents = new CustomerAgents(sql, {
    accounts: false,
    catalog: new ExtensionCatalog().runtime,
    voice: {
      secret: config.RETAINER_VOICE_RUNTIME_SECRET,
      origin: config.RETAINER_VOICE_PUBLIC_ORIGIN,
      model: { provider: 'fake', model: 'voice-fixture' },
    },
    text: {
      secret: config.RETAINER_AGENT_RUNTIME_SECRET,
      model: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
    },
  });
  const event = (await agents.capabilities(caller)).objects.find(
    ({ name }) => name === 'conversation',
  );
  const definition = customerAgentDefinition.parse({
    name: 'Help desk',
    language: 'English',
    instructions: 'Answer opening hours.',
    voice: { greeting: 'Welcome to the help desk.' },
    event: event.id,
    actions: [{ kind: 'end', name: 'end', channels: ['voice'], description: 'Finish the call' }],
  });
  const proposal = await inWorkspace(sql, workspace.id, (tx) =>
    agents.propose(tx, caller, definition),
  );
  await agents.publish(caller, proposal.id, proposal.updatedAt);
  const conversations = new CustomerConversations(agents);
  const voice = await conversations.admitPublished(workspace.id, proposal.id, 'voice');
  const text = await conversations.admitPublished(workspace.id, proposal.id, 'text');
  const number = '+12025550137';
  await assignCustomerNumber(owner, {
    number,
    workspace: workspace.id,
    agent: proposal.id,
    providerId: `PN${'b'.repeat(32)}`,
    confirmWorkspace: workspace.id,
  });
  console.log(JSON.stringify({ key, voice, text, number }));
} finally {
  await sql.end();
  await owner.end();
}
