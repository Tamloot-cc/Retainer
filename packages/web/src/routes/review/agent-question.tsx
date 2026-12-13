import type { AgentQuestion, JobQuestion } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { MessageSquareText } from 'lucide-react';
import { useId, useState } from 'react';
import { api } from '../../api/client.js';
import { actorLabel } from '../../provenance/index.js';
import { Button, Notice, RecordLink, RelativeTime, Stack } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { ReviewCard, ReviewCardBody, ReviewCardHeader, ReviewIcon } from '../../ui/review.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';

export function AgentQuestionCard({
  item,
  writable,
  onAnswered,
  inline = false,
}: {
  item: AgentQuestion | JobQuestion;
  writable: boolean;
  onAnswered: () => void;
  inline?: boolean;
}) {
  const id = useId();
  const [option, setOption] = useState('');
  const [text, setText] = useState('');
  const [validation, setValidation] = useState(false);
  const options = [...new Set(item.options)];
  const answer = useMutation({
    mutationFn: () =>
      api.answerAgentQuestion(item.id, { text: text.trim(), ...(option ? { option } : {}) }),
    onSuccess: onAnswered,
  });
  const canAnswer = writable && !answer.isSuccess && !answer.isPending;
  usePageShortcuts(
    canAnswer
      ? {
          label: inline ? 'Job' : 'Review inbox',
          entries: [['Answer a question', SUBMIT_SHORTCUT]],
        }
      : undefined,
  );
  return (
    <ReviewCard>
      {!inline && (
        <ReviewCardHeader
          leading={<ReviewIcon icon={MessageSquareText} />}
          title={
            item.record ? (
              <RecordLink id={item.record.id}>{item.record.label ?? 'Untitled record'}</RecordLink>
            ) : (
              'Question'
            )
          }
          meta={
            <>
              {'job' in item ? (
                <Link to="/jobs/$jobId" params={{ jobId: item.job.id }}>
                  {item.job.name}
                </Link>
              ) : (
                <>
                  <Link to="/routines/$id" params={{ id: item.routine.id }}>
                    {item.routine.name}
                  </Link>
                  <span>Started by {actorLabel(item.startedBy)}</span>
                </>
              )}
              <RelativeTime at={item.createdAt} />
            </>
          }
        />
      )}
      <ReviewCardBody>
        {!inline && 'job' in item && item.job.description ? (
          <p dir="auto" className="text-sm text-muted-foreground">
            {item.job.description}
          </p>
        ) : null}
        <p id={`${id}-question`} className="whitespace-pre-wrap wrap-anywhere text-sm">
          {item.question}
        </p>
        {writable ? (
          <form
            aria-describedby={`${id}-question`}
            onSubmit={(event) => {
              event.preventDefault();
              if (!canAnswer) return;
              if (!text.trim() && !option) {
                setValidation(true);
                return;
              }
              answer.mutate();
            }}
          >
            <Stack gap="small">
              {options.length > 0 && (
                <div className="space-y-1">
                  <label className="block text-sm font-medium" htmlFor={`${id}-option`}>
                    Choose an option
                  </label>
                  <select
                    id={`${id}-option`}
                    value={option}
                    onChange={(event) => {
                      setValidation(false);
                      setOption(event.target.value);
                    }}
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                  >
                    <option value="">Select an option</option>
                    {options.map((entry) => (
                      <option key={entry}>{entry}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="space-y-1">
                <label className="block text-sm font-medium" htmlFor={`${id}-answer`}>
                  Your reply
                </label>
                <textarea
                  id={`${id}-answer`}
                  onKeyDown={submitOnShortcut}
                  value={text}
                  onChange={(event) => {
                    setValidation(false);
                    setText(event.target.value);
                  }}
                  aria-invalid={validation || undefined}
                  aria-describedby={validation ? `${id}-error` : undefined}
                  maxLength={2000}
                  rows={3}
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                />
              </div>
              {validation && (
                <p id={`${id}-error`} role="alert" className="text-sm">
                  Enter a reply{options.length ? ' or choose an option' : ''}.
                </p>
              )}
              {answer.isError && <Notice error>{answer.error.message}</Notice>}
              <div>
                <Button
                  type="submit"
                  touch
                  size="small"
                  variant="primary"
                  disabled={!canAnswer}
                  shortcut={SUBMIT_SHORTCUT}
                >
                  {answer.isSuccess ? 'Answered' : answer.isPending ? 'Answering…' : 'Answer'}
                </Button>
              </div>
            </Stack>
          </form>
        ) : options.length > 0 ? (
          <ul className="list-disc pl-5 text-sm">
            {options.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>
        ) : null}
      </ReviewCardBody>
    </ReviewCard>
  );
}
