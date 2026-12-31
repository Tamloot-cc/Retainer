import { Trans } from '@lingui/react/macro';
import type { AssignmentQuestion, AssignmentSummary } from '@retainer/shared';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { AgentQuestionCard } from '../review/agent-question.js';

/**
 * A question an agent's work asked. Its recipient gets the options or a box to
 * write in; anyone else reads whom it waits for. An answer cannot be taken
 * back: the work goes on with it at once.
 */
export function AssignmentQuestionCard({
  question,
  assignment,
  inline = false,
  onAnswered,
}: {
  question: AssignmentQuestion;
  assignment: Pick<AssignmentSummary, 'id' | 'agentId' | 'agentName' | 'about'>;
  inline?: boolean;
  onAnswered: () => void;
}) {
  const { session } = useWorkspace();
  if (!question.yours)
    return (
      <section className="flex flex-col gap-1 rounded-xl border border-border p-4 text-sm">
        <p className="text-xs font-medium text-muted-foreground">
          {question.recipient.name ? (
            <Trans>
              Waiting for <bdi>{question.recipient.name}</bdi>
            </Trans>
          ) : (
            <Trans>Waiting for someone who left the workspace</Trans>
          )}
        </p>
        <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap font-medium wrap-anywhere">
          {question.question}
        </p>
      </section>
    );
  return (
    <AgentQuestionCard
      item={{
        id: question.id,
        question: question.question,
        options: question.options,
        createdAt: question.askedAt,
        ...(assignment.about && { record: assignment.about }),
      }}
      agent={{
        name: assignment.agentName,
        link: {
          to: '/agents/$id',
          params: { id: assignment.agentId },
          search: { assignment: assignment.id },
        },
        send: (input) => api.answerAssignmentQuestion(assignment.id, question.id, input),
      }}
      inline={inline}
      writable={canMutate(session)}
      onAnswered={onAnswered}
    />
  );
}
