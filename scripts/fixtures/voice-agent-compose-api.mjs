import { voiceAgentDefinition } from '@retainer/shared';
import { createApiKey } from './dist/auth/keys.js';
import { loadConfig, ownerDatabaseUrl } from './dist/config.js';
import { createRuntimeSql, createSql } from './dist/db/client.js';
import { inWorkspace } from './dist/db/tx.js';
import { agentsFrom } from './dist/extension-control/agents.js';
import { ExtensionCatalog } from './dist/extensions/catalog.js';
import { assignCustomerNumber } from './dist/operator/customer-numbers.js';
import { CustomerConversations } from './dist/voice-agents/conversation.js';
import { VoiceAgents } from './dist/voice-agents/service.js';
import { createWorkspace } from './dist/workspaces/workspaces.js';

const config = loadConfig();
const owner = createSql(ownerDatabaseUrl(config));
const sql = createRuntimeSql(config);
try {
  const workspace = await createWorkspace(owner, {
    name: 'Compose voice agents',
    template: 'starter',
  });
  const actor = { type: 'user', id: 'compose-owner' };
  const { key } = await createApiKey(owner, {
    workspace: workspace.id,
    name: 'Compose owner',
    actor,
    scopes: ['read', 'write', 'admin'],
  });
  const caller = { workspaceId: workspace.id, actor, scopes: ['admin'] };
  const agents = new VoiceAgents(sql, {
    accounts: false,
    catalog: new ExtensionCatalog().runtime,
    voice: {
      secret: config.RETAINER_VOICE_RUNTIME_SECRET,
      origin: config.RETAINER_VOICE_PUBLIC_ORIGIN,
      model: { provider: 'fake', model: 'voice-fixture' },
    },
    text: {
      secret: config.RETAINER_AGENT_RUNTIME_SECRET,
      model: { provider: 'anthropic', model: 'claude-sonnet-5-6' },
    },
  });
  const event = (await agents.capabilities(caller)).objects.find(
    ({ name }) => name === 'conversation',
  );
  const definition = voiceAgentDefinition.parse({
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
  // A number for an agent of the rebuild, with no voice agent on it.
  const agentNumber = '+12025550138';
  await assignCustomerNumber(owner, {
    number: agentNumber,
    workspace: workspace.id,
    providerId: `PN${'c'.repeat(32)}`,
    confirmWorkspace: workspace.id,
  });
  const [member] = await owner`insert into users (name, email, email_verified)
    values ('Compose member', 'compose@example.test', true) returning id`;
  const [{ organization }] = await owner`select organization_id as organization from workspaces
    where id = ${workspace.id}`;
  await owner`insert into organization_members (organization_id, user_id, role)
    values (${organization}, ${member.id}, 'member')`;
  await owner`insert into workspace_members (organization_id, workspace_id, user_id, role)
    values (${organization}, ${workspace.id}, ${member.id}, 'admin')`;
  const as = {
    workspaceId: workspace.id,
    actor: { type: 'user', id: member.id, name: 'Compose member' },
    userId: member.id,
    scopes: ['read', 'write', 'admin'],
  };
  const { service } = agentsFrom(config, sql, new ExtensionCatalog().runtime);
  const line = (await service.capabilities(as)).numbers.find((n) => n.number === agentNumber);
  const agent = await service.create(as, {
    name: 'Front desk',
    definition: {
      instructions: 'Finish what callers asked for.',
      tools: ['upsert_record'],
      channels: {
        phone: {
          numberId: line.id,
          instructions: 'Take messages.',
          greeting: 'Welcome to the front desk.',
          language: 'en',
          tools: ['upsert_record'],
        },
      },
      triggers: [{ name: 'calls', on: { kind: 'phone' }, do: { start: { goal: 'Help them.' } } }],
      limits: { days: 1, runs: 5, sends: 5, modelUsd: 1 },
    },
  });
  await service.setState(as, agent.id, { state: 'on' });
  console.log(JSON.stringify({ key, voice, text, number, agentNumber, agentId: agent.id }));
} finally {
  await sql.end();
  await owner.end();
}
