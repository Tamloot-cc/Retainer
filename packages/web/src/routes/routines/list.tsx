import type { RoutineView } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { MessageSquarePlus } from 'lucide-react';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError } from '../../api/read-errors.js';
import {
  Badge,
  Button,
  Empty,
  ItemCard,
  ItemCards,
  Loading,
  Muted,
  Page,
  Stack,
} from '../../ui/index.js';
import { canStart } from '../agent/chats-search.js';
import { QueryError } from '../state.js';
import { routineStatus, useRoutines } from './model.js';
import { RoutineTriggerIcon } from './trigger-icon.js';

/**
 * Routines (routines spec §5): the workspace's routines, each opening its
 * own page. A routine is built in the chat (routines-in-chat spec §8).
 */
export function RoutinesPage() {
  const { session } = useWorkspace();
  const routines = useRoutines();
  const canBuild = session.routinesAvailable === true && canMutate(session);
  const inChat = canStart('routine', session);
  const jobsAvailable = session.jobsAvailable === true;
  const data = !routines.error || isTransientReadError(routines.error) ? routines.data : undefined;
  const all = data?.routines ?? [];
  const live = all.filter((r) => r.status !== 'archived');
  const archived = all.filter((r) => r.status === 'archived');
  return (
    <Page
      title="Routines"
      description={
        jobsAvailable
          ? 'Review existing routines, their status, and runs.'
          : 'A routine is a standing instruction: when something happens, Retainer does what you described. You describe it to the agent in the chat, it writes a small program and dry-runs it, and an admin approves it before it runs.'
      }
      actions={
        jobsAvailable ? (
          <Button asChild variant="outline">
            <Link to="/jobs">Open Jobs</Link>
          </Button>
        ) : inChat ? (
          <Button asChild>
            <Link to="/chat" search={{ new: 'routine' }}>
              <MessageSquarePlus size={14} /> New routine
            </Link>
          </Button>
        ) : undefined
      }
    >
      <Stack>
        {canBuild && !inChat && !jobsAvailable ? (
          <Muted>
            This server has no workspace agent, so routines are built by an agent you connect over
            MCP. It reads get_guide("routines") and proposes the routine for an admin to approve.
          </Muted>
        ) : null}
        <TimeZoneLine />
        {routines.error ? (
          <QueryError
            error={routines.error}
            title={data ? 'Couldn’t refresh routines' : 'Couldn’t load routines'}
            stale={data ? 'Showing the last loaded routine statuses.' : undefined}
            retry={() => void routines.refetch()}
            retrying={routines.isFetching}
          />
        ) : null}
        {routines.isPending ? (
          <Loading>Loading routines…</Loading>
        ) : routines.isSuccess && !all.length ? (
          <Empty
            title="No routines yet"
            description={
              jobsAvailable
                ? undefined
                : inChat
                  ? 'Press New routine and describe what should happen.'
                  : canBuild
                    ? 'Connect an agent over MCP to build one.'
                    : 'A person with write access can build one.'
            }
          />
        ) : (
          <>
            {live.length ? (
              <ItemCards label="Routines">
                {live.map((routine) => (
                  <RoutineCard key={routine.id} routine={routine} />
                ))}
              </ItemCards>
            ) : null}
            {archived.length ? (
              <ItemCards label="Archived">
                {archived.map((routine) => (
                  <RoutineCard key={routine.id} routine={routine} />
                ))}
              </ItemCards>
            ) : null}
          </>
        )}
        {all.some((r) => r.proposals) && !canMutate(session, 'admin') ? (
          <Muted>A workspace admin reviews and approves routines.</Muted>
        ) : null}
      </Stack>
    </Page>
  );
}

function RoutineCard({ routine }: { routine: RoutineView }) {
  const { label, tone } = routineStatus(routine.status);
  const version = routine.activeVersion;
  return (
    <ItemCard
      icon={<RoutineTriggerIcon kind={version?.manifest.when.kind ?? routine.triggerKind} />}
      title={routine.name}
      status={
        <>
          <Badge tone={tone}>{label}</Badge>
          {routine.proposals ? (
            <Badge tone="pending">
              {routine.proposals === 1
                ? 'A version waits for review'
                : `${routine.proposals} versions wait for review`}
            </Badge>
          ) : null}
          {routine.heldRuns ? (
            <Badge tone="pending">
              {routine.heldRuns === 1 ? '1 run held' : `${routine.heldRuns} runs held`}
            </Badge>
          ) : null}
        </>
      }
      description={version ? version.facts.join(' ') || version.summary : routine.description}
      link={{ to: '/routines/$id', params: { id: routine.id } }}
    />
  );
}
