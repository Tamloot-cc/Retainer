import { type BuildContext, RetainerApiError } from '@retainer/sdk';
import type { RoutineDraft, RoutineFlowStep, RoutineReport } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useDraftPreview } from '../../api/feature-activity.js';
import { Button, CodeBlock, Muted, Notice, RelativeTime, Stack } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { DryRunList, Problems } from './dry-run.js';
import { FlowChart, hasFlowStart } from './flow-chart.js';
import { errorText, routinesKey } from './model.js';
import {
  countText,
  draftState,
  parseRoutineFence,
  previewAge,
  proposalText,
  proposeBody,
} from './routine-draft.js';
import { Report } from './version.js';

/** Refusals that mean the draft changed state: the card reads it again (§5.2). */
const STALE = new Set(['invalid_routine', 'not_validated', 'routine_archived']);
const DAY = 86_400_000;

/**
 * A routine draft in the chat (routines-in-chat spec §5): the agent's words
 * from the fence, and everything Retainer vouches for from the draft route.
 * It never starts a check or a dry run; Propose proposes as the person.
 */
export default function RoutineChatBlock({
  code,
  streaming,
  complete,
  historical,
  build,
}: {
  code: string;
  streaming: boolean;
  complete: boolean;
  historical?: boolean;
  build?: BuildContext | undefined;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const parsed = useMemo(() => {
    if (!complete || streaming) return {};
    try {
      return { fence: parseRoutineFence(code) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }, [code, complete, streaming]);
  const { fence } = parsed;
  const key = [
    ...routinesKey(session.workspace.id),
    'draft',
    fence?.source,
    fence?.preview,
    fence?.routine,
  ];
  const draft = useQuery({
    queryKey: key,
    // The saved message can replace the streamed one mid-read. Let the
    // in-flight request finish so the replacement card can reuse it.
    queryFn: () => {
      if (!fence) throw new Error('The routine draft is incomplete.');
      return api.routineDraft(fence.source, {
        preview: fence.preview,
        ...(fence.routine ? { routine: fence.routine } : {}),
      });
    },
    enabled: !!fence,
    retry: false,
  });
  // A dry run still going: read only its runs again until it is done, never
  // start one. The draft itself (facts, check, count) is read once.
  const stored = draft.data?.preview?.available ? draft.data.preview : undefined;
  const polled = useQuery({
    queryKey: [...key, 'runs'],
    queryFn: ({ signal }) => api.routinePreview(fence?.preview ?? '', signal),
    enabled: !!stored && !stored.done && !!fence?.preview,
    // The draft just read these runs: the first poll waits its turn.
    ...(stored
      ? {
          initialData: { previewId: fence?.preview ?? '', done: stored.done, runs: stored.runs },
          initialDataUpdatedAt: draft.dataUpdatedAt,
        }
      : {}),
    staleTime: 2000,
    retry: false,
    // A failed poll stops: the card says so instead of showing a stale run.
    refetchInterval: (query) => (query.state.error || query.state.data?.done ? false : 2000),
  });
  // A dry run gone since (404) is read again through the draft, which then
  // says it is no longer available.
  const pollGone = polled.error instanceof RetainerApiError && polled.error.status === 404;
  useEffect(() => {
    if (pollGone) void draft.refetch();
  }, [pollGone, draft.refetch]);
  const propose = useMutation({
    mutationFn: () => {
      if (!fence) throw new Error('The routine draft is incomplete.');
      return api.proposeRoutine(proposeBody(fence), build);
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: routinesKey(session.workspace.id) });
    },
    onError: async (error) => {
      if (error instanceof RetainerApiError && STALE.has(error.code)) await draft.refetch();
    },
  });
  const expired =
    draft.error instanceof RetainerApiError && draft.error.status === 404
      ? 'This draft has expired. Ask the agent to draft it again.'
      : undefined;
  // Shown in the dry run's section: the rest of the card still holds.
  const pollError =
    polled.error && !pollGone
      ? `Couldn’t follow this dry run: ${errorText(polled.error, 'follow this dry run')}`
      : undefined;
  const message =
    parsed.error ??
    expired ??
    (draft.error ? errorText(draft.error, 'see this draft') : undefined) ??
    (complete || streaming ? undefined : 'The routine draft is incomplete.');
  const data =
    draft.data && stored && polled.data && !polled.error
      ? { ...draft.data, preview: { ...stored, done: polled.data.done, runs: polled.data.runs } }
      : draft.data;
  const state = fence && data ? draftState(fence, data) : undefined;
  useDraftPreview(
    'routine',
    build,
    complete && !streaming && !historical && (!!state || !!parsed.error),
    !!parsed.error || state?.kind === 'problems' || state?.kind === 'unchecked',
  );
  const canPropose = canMutate(session);
  const admin = canMutate(session, 'admin');
  const proposed = state?.kind === 'proposed' ? state.proposal : undefined;
  return (
    <DraftCard
      notice={
        propose.error &&
        !(propose.error instanceof RetainerApiError && STALE.has(propose.error.code)) ? (
          <Notice error>{errorText(propose.error, 'propose a routine')}</Notice>
        ) : undefined
      }
      actions={
        fence && data ? (
          proposed ? (
            <Button size="small" asChild>
              <Link to="/routines/$id" params={{ id: proposed.routineId }}>
                {admin && proposed.state === 'proposed' ? 'Review and approve' : 'Open'}
              </Link>
            </Button>
          ) : state?.kind === 'ready' && canPropose ? (
            <Button
              variant="primary"
              size="small"
              disabled={propose.isPending}
              onClick={() => propose.mutate()}
            >
              {fence.routine ? 'Propose new version' : 'Propose'}
            </Button>
          ) : undefined
        ) : undefined
      }
    >
      <div>
        <h3 className="text-sm font-medium">{fence?.name ?? 'Routine draft'}</h3>
        {fence ? <p className="text-sm text-muted-foreground">{fence.description}</p> : null}
      </div>
      {streaming ? (
        <p className="text-xs text-muted-foreground">Drafting routine…</p>
      ) : message ? (
        <Notice error>{message}</Notice>
      ) : !data || !fence || !state ? (
        <p className="text-xs text-muted-foreground">Loading the draft…</p>
      ) : (
        <Stack>
          {proposed ? <Notice>{proposalText(proposed.state)}</Notice> : null}
          {state.kind === 'problems' ? (
            <Notice error>
              <Stack>
                <span>This draft no longer passes Retainer’s checks.</span>
                <Problems problems={data.problems} />
              </Stack>
            </Notice>
          ) : null}
          {state.kind === 'unchecked' ? (
            <Notice>
              This draft needs a fresh check: it is over a week old, or the workspace changed. Ask
              the agent to check it again.
            </Notice>
          ) : null}
          <RoutineDraftContent checked={data} definition={fence} pollError={pollError} />
          {!proposed && state.kind === 'ready' && !canPropose ? (
            <Muted small>A person with write access can propose this routine.</Muted>
          ) : null}
          {!proposed && state.kind === 'ready' && canPropose ? (
            <Muted small>
              Proposing saves it for an admin. Nothing runs until an admin approves it.
            </Muted>
          ) : null}
        </Stack>
      )}
    </DraftCard>
  );
}

/** The shared routine preview for checked legacy and prepared builds. */
export function RoutineDraftContent({
  checked: data,
  definition,
  pollError,
  prepared = false,
}: {
  checked: RoutineDraft;
  definition: { summary: string; report: RoutineReport; flow?: RoutineFlowStep[] | undefined };
  pollError?: string | undefined;
  prepared?: boolean;
}) {
  const count = countText(data.count);
  const runs = data.preview?.available ? data.preview.runs : [];
  const { age, cleared, newest } = previewAge(runs);
  const lastRan = newest === undefined ? undefined : new Date(newest).toISOString();
  const missing = cleared
    ? 'The dry run’s results are no longer kept.'
    : !prepared
      ? 'No stored dry run.'
      : data.preview === null
        ? 'No dry run attached.'
        : 'The attached dry run is unavailable.';
  return (
    <>
      <section aria-label="Retainer's facts" className="flex flex-col gap-1">
        <h3 className="text-xs font-medium">What it does, in Retainer’s words</h3>
        {data.facts.length ? (
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
            {data.facts.map((fact) => (
              <li key={fact}>{fact}</li>
            ))}
          </ul>
        ) : (
          <Muted small>Retainer could not describe this draft.</Muted>
        )}
      </section>
      <section aria-label="The agent's summary" className="flex flex-col gap-1">
        <h3 className="text-xs font-medium">Written by the agent</h3>
        <p className="text-sm">{definition.summary}</p>
        <Report report={definition.report} />
      </section>
      {definition.flow && hasFlowStart(data) ? (
        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="text-xs font-medium">Routine flow</h3>
          <div className="rounded-lg border border-border p-2">
            <FlowChart manifest={data.manifest} facts={data.facts} flow={definition.flow} />
          </div>
        </div>
      ) : null}
      <section aria-label="Dry run" className="flex flex-col gap-1">
        <h3 className="text-xs font-medium">Dry run</h3>
        {count ? <Muted small>{count}</Muted> : null}
        {data.preview?.available && !cleared ? (
          <>
            {age > DAY && lastRan ? (
              <Muted small>
                It last ran <RelativeTime at={lastRan} />.
              </Muted>
            ) : null}
            {pollError ? <Notice error>{pollError}</Notice> : null}
            <DryRunList runs={data.preview.runs} done={data.preview.done} />
            <Muted small>
              Records are read as they are today, and a model can answer differently next time.
            </Muted>
          </>
        ) : (
          <Muted small>{missing} An admin can test it on a record before approving.</Muted>
        )}
      </section>
      <CodeBlock summary="Show the code" code={data.code} />
    </>
  );
}
