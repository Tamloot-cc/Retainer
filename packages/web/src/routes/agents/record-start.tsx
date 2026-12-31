import { Trans, useLingui } from '@lingui/react/macro';
import {
  AGENT_TEXT_MAX,
  type AgentRecordAction,
  type AssignmentSummary,
  type PresentedRecord,
} from '@retainer/shared';
import { skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { ActionDialog } from '../../ui/action-dialog.js';
import { OperationFailure } from '../../ui/failure.js';
import { ActionGroup, Button, Notice, Textarea } from '../../ui/index.js';
import { submitOnShortcut } from '../../ui/keyboard.js';
import { recordTitle } from '../state.js';
import { agentsKey, everyPage, useRefreshAgents } from './state.js';

/** An active agent that puts a button on the records of one type. */
export type AgentStart = { agentId: string; action: AgentRecordAction };

/** The agents that have a button on this object, for a person who may start their work. */
export function useAgentStarts(objectName: string, enabled: boolean): AgentStart[] | undefined {
  const { session } = useWorkspace();
  const key = agentsKey(session.workspace.id);
  const supported = enabled && !!objectName && !!session.agentsAvailable && canMutate(session);
  return useQuery({
    queryKey: [...key, 'record-starts', objectName],
    queryFn: supported
      ? ({ signal }) => everyPage((page) => api.agents({ ...page, objectType: objectName, signal }))
      : skipToken,
    staleTime: 60_000,
    select: (items) =>
      items.flatMap(({ id, recordAction }): AgentStart[] =>
        recordAction ? [{ agentId: id, action: recordAction }] : [],
      ),
  }).data;
}

/** The box an agent's button opens: what to do about this record, ready to change. */
export function AgentRecordStart({
  start: { agentId, action },
  record,
  onClose,
}: {
  start: AgentStart;
  record: PresentedRecord;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const refresh = useRefreshAgents();
  const [goal, setGoal] = useState(action.goal);
  // One opening starts one piece of work, however often it is tried.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [existing, setExisting] = useState<AssignmentSummary>();
  const open = ({ id }: AssignmentSummary) => {
    onClose();
    void navigate({
      to: '/agents/$id',
      params: { id: agentId },
      search: { assignment: id },
    });
  };
  const begin = useMutation({
    mutationFn: () =>
      api.startAssignment(agentId, {
        goal: goal.trim(),
        about: record.id,
        key: 'record',
        idempotencyKey,
      }),
    // Trying again after a lost answer finds the work this box started, with these words.
    onSuccess: ({ assignment, created }) =>
      created || assignment.goal === goal.trim() ? open(assignment) : setExisting(assignment),
    onSettled: refresh,
  });
  const message = useMutation({
    mutationFn: (to: AssignmentSummary) =>
      api.messageAssignment(to.id, { text: goal.trim(), idempotencyKey }),
    onSuccess: ({ assignment }) => open(assignment),
    onSettled: refresh,
  });
  const pending = begin.isPending || message.isPending;
  const ready = !pending && !!goal.trim();
  const error = message.error ?? begin.error;
  return (
    <ActionDialog title={action.label} pending={pending} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          if (existing) message.mutate(existing);
          else begin.mutate();
        }}
      >
        <p className="text-sm font-medium wrap-anywhere">
          <bdi>{recordTitle(record)}</bdi>
        </p>
        {existing ? (
          <Notice>
            <Trans>
              The agent is already working on this, so nothing new started and it did not get your
              text. You can send it as a message.
            </Trans>
          </Notice>
        ) : null}
        <Textarea
          prose
          autoFocus
          aria-label={existing ? t`Message` : t`What to do`}
          dir="auto"
          rows={4}
          maxLength={AGENT_TEXT_MAX}
          disabled={pending}
          value={goal}
          onKeyDown={submitOnShortcut}
          onChange={(event) => setGoal(event.target.value)}
        />
        {error ? (
          <Notice error>
            <OperationFailure error={error} />
          </Notice>
        ) : null}
        <ActionGroup className="justify-end">
          {existing ? (
            <Button touch type="button" disabled={pending} onClick={() => open(existing)}>
              <Trans>Open the work</Trans>
            </Button>
          ) : (
            <Button touch type="button" variant="ghost" disabled={pending} onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
          )}
          <Button touch type="submit" variant="primary" disabled={!ready}>
            {existing ? t`Send message` : begin.isPending ? t`Starting…` : t`Start`}
          </Button>
        </ActionGroup>
      </form>
    </ActionDialog>
  );
}
