import type { CustomerAgentItem } from '@retainer/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { AudioLines, MessageSquarePlus } from 'lucide-react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import {
  Badge,
  Button,
  Empty,
  ItemCard,
  ItemCards,
  Loading,
  Muted,
  Notice,
  Page,
  Stack,
} from '../../ui/index.js';
import { BuildProblems } from '../builds/preview.js';
import { useRoutineChat } from '../routines/agent-chat.js';
import { CustomerDisclosurePanel, CustomerPreview } from './preview.js';

const key = (workspace: string) => [workspace, 'customer-agents'];
const eyebrow = { eyebrow: 'Customer agents', eyebrowLink: { to: '/customer-agents' } } as const;

function Status({ agent }: { agent: CustomerAgentItem }) {
  if (agent.pause_reason) return <Badge tone="pending">Paused</Badge>;
  return agent.active_version_id ? (
    <Badge tone="success">Published</Badge>
  ) : (
    <Badge tone="pending">Proposal</Badge>
  );
}

export function CustomerAgentsPage() {
  const { session } = useWorkspace();
  const agents = useQuery({
    queryKey: key(session.workspace.id),
    queryFn: ({ signal }) => api.customerAgents(signal),
  });
  return (
    <Page
      title="Customer agents"
      description="Build, try and publish an agent that answers your customers."
      actions={
        session.agentAvailable &&
        canMutate(session) && (
          <Button asChild>
            <Link to="/chat" search={{ new: 'customer_agent' }}>
              <MessageSquarePlus size={14} /> New customer agent
            </Link>
          </Button>
        )
      }
    >
      <Stack>
        {agents.error ? (
          <Notice error>{agents.error.message}</Notice>
        ) : !agents.data ? (
          <Loading>Loading customer agents…</Loading>
        ) : (
          <>
            {(!agents.data.availability.voice || !agents.data.availability.text) && (
              <Muted>
                {!agents.data.availability.voice &&
                  'Test calls need a configured voice runtime and model. '}
                {!agents.data.availability.text &&
                  'Typed previews need a configured agent runtime.'}
              </Muted>
            )}
            {agents.data.agents.length ? (
              <ItemCards label="Customer agents">
                {agents.data.agents.map((agent) => (
                  <ItemCard
                    key={agent.id}
                    icon={<AudioLines size={18} />}
                    title={agent.name}
                    status={<Status agent={agent} />}
                    link={{ to: '/customer-agents/$id', params: { id: agent.id } }}
                  />
                ))}
              </ItemCards>
            ) : (
              <Empty
                title="No customer agents yet"
                description="Describe what the agent should do in chat."
              />
            )}
          </>
        )}
      </Stack>
    </Page>
  );
}

const reasonText: Readonly<Record<string, string>> = {
  admin: 'A workspace admin paused this agent.',
  account_owner_unavailable:
    'The account owner needs to reconnect before an admin publishes a new version.',
  tool_changed: 'An extension tool changed. Review the proposal and publish a new version.',
  schema_changed: 'The workspace schema changed. Review the proposal and publish a new version.',
};

export function CustomerAgentPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { session } = useWorkspace();
  const client = useQueryClient();
  const agentKey = key(session.workspace.id);
  const query = useQuery({
    queryKey: [...agentKey, id],
    queryFn: ({ signal }) => api.customerAgent(id, signal),
  });
  const refresh = () => client.invalidateQueries({ queryKey: agentKey });
  const publish = useMutation({
    mutationFn: (proposal: string) => api.publishCustomerAgent(id, proposal),
    onSuccess: refresh,
  });
  const pause = useMutation({
    mutationFn: (paused: boolean) => api.pauseCustomerAgent(id, paused),
    onSuccess: refresh,
  });
  const edit = useRoutineChat();
  if (query.error)
    return (
      <Page title="Customer agent" {...eyebrow}>
        <Notice error>{query.error.message}</Notice>
      </Page>
    );
  if (!query.data)
    return (
      <Page title="Customer agent" {...eyebrow}>
        <Loading>Loading customer agent…</Loading>
      </Page>
    );
  const { agent, proposals, versions, phoneNumbers } = query.data;
  const active = versions.find((version) => version.id === agent.active_version_id);
  const admin = canMutate(session, 'admin');
  return (
    <Page
      title={agent.name}
      {...eyebrow}
      actions={
        <div className="flex flex-wrap gap-2">
          {session.agentAvailable && canMutate(session) && (
            <Button
              variant="outline"
              disabled={edit.isPending}
              onClick={() =>
                edit.mutate(
                  `I want to edit customer agent ${id}. Read it with get_customer_agent, then ask me what to change.`,
                )
              }
            >
              Edit with the agent
            </Button>
          )}
          {admin && active && (!agent.pause_reason || agent.pause_reason === 'admin') && (
            <Button
              variant="outline"
              disabled={pause.isPending}
              onClick={() => pause.mutate(!agent.pause_reason)}
            >
              {agent.pause_reason ? 'Resume' : 'Pause'}
            </Button>
          )}
        </div>
      }
    >
      <Stack>
        <div>
          <Status agent={agent} />
        </div>
        {agent.pause_reason && <Notice>{reasonText[agent.pause_reason]}</Notice>}
        {(publish.error || pause.error || edit.error) && (
          <Notice error>{(publish.error ?? pause.error ?? edit.error)?.message}</Notice>
        )}
        {active && (
          <section className="space-y-2 rounded-lg border border-border p-4">
            <h2 className="font-semibold">Published version</h2>
            <p className="whitespace-pre-wrap text-sm">{active.definition.instructions}</p>
          </section>
        )}
        {active && (
          <section className="space-y-2 rounded-lg border border-border p-4">
            <h2 className="font-semibold">Phone numbers</h2>
            {phoneNumbers.length ? (
              <ul className="space-y-1">
                {phoneNumbers.map((number) => (
                  <li key={number}>
                    <a className="text-sm underline" href={`tel:${number}`}>
                      {number}
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                An operator can assign a phone number to this agent.
              </p>
            )}
          </section>
        )}
        {proposals.map((proposal) => (
          <section key={proposal.id} className="space-y-3 rounded-lg border border-border p-4">
            <h2 className="font-semibold">Proposal · {proposal.definition.name}</h2>
            <p className="whitespace-pre-wrap text-sm">{proposal.definition.instructions}</p>
            <CustomerDisclosurePanel disclosure={proposal.check.disclosure} />
            <BuildProblems problems={proposal.check.problems} />
            <BuildProblems warning problems={proposal.check.warnings} />
            {!proposal.check.problems.length && canMutate(session) && (
              <CustomerPreview id={id} proposalId={proposal.id} definition={proposal.definition} />
            )}
            {admin && (
              <Button
                disabled={publish.isPending || proposal.check.problems.length > 0}
                onClick={() => publish.mutate(proposal.id)}
              >
                Publish proposal
              </Button>
            )}
          </section>
        ))}
      </Stack>
    </Page>
  );
}
