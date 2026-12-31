import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { AnswerQuestionInput, JobQuestion } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import { Link, type LinkProps } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../../api/client.js';
import { Button, Notice, RecordLink, RelativeTime } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { DoneStrip, linkClass } from '../jobs/decision.js';
import { questionParts } from '../jobs/plain.js';
import { recordWriteFailure } from '../records/words.js';

type Item = Pick<JobQuestion, 'id' | 'question' | 'options'> &
  Partial<Pick<JobQuestion, 'record' | 'job' | 'createdAt'>>;

/**
 * A question an automation asks: its options as buttons, or an answer in your
 * own words, then what you answered with a way back. The run page shows it as
 * a highlighted card, Home as a row that names its record and automation.
 */
export function AgentQuestionCard({
  item,
  writable,
  onAnswered,
  onWithdrawn,
  inline = false,
  agent,
}: {
  item: Item;
  writable: boolean;
  onAnswered: () => void;
  onWithdrawn?: () => void;
  inline?: boolean;
  /** A question of an agent's work, which has its own way to answer and no undo. */
  agent?: { name: string; link: LinkProps; send: (input: AnswerQuestionInput) => Promise<unknown> };
}) {
  const { t, i18n } = useLingui();
  const id = useId();
  const own = useRef<HTMLTextAreaElement>(null);
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState('');
  const options = [...new Set(item.options)];
  const { ask, context } = questionParts(item.question);
  const answer = useMutation({
    mutationFn: async (input: { text: string; option?: string }) => {
      if (!agent) return (await api.answerAgentQuestion(item.id, input)).answerId;
      await agent.send(input.option ? { option: input.option } : { text: input.text });
      return undefined;
    },
    onSuccess: onAnswered,
  });
  const undo = useMutation({
    mutationFn: (answerId: string) => api.withdrawAgentAnswer(item.id, answerId),
    onSuccess: () => {
      answer.reset();
      undo.reset();
      onWithdrawn?.();
    },
  });
  const open = writable && !answer.isSuccess;
  const boxed = open && (writing || !options.length);
  const ready = boxed && !answer.isPending && !!text.trim();
  usePageShortcuts(
    ready
      ? {
          label: inline ? t`Automation` : t`Needs review`,
          entries: [['Answer a question', SUBMIT_SHORTCUT]],
        }
      : undefined,
  );
  useEffect(() => {
    if (writing) own.current?.focus();
  }, [writing]);
  if (answer.isSuccess) {
    const given = answer.variables.option ?? answer.variables.text;
    const answerId = answer.data;
    const tooLate = undo.error instanceof RetainerApiError && undo.error.status === 409;
    return (
      <DoneStrip
        undo={
          tooLate || !answerId
            ? undefined
            : {
                run: () => undo.mutate(answerId),
                pending: undo.isPending,
                error: undo.error,
              }
        }
        after={
          inline ? null : agent ? (
            <Link className={linkClass} {...agent.link}>
              <Trans>Open</Trans>
            </Link>
          ) : item.job ? (
            <Link className={linkClass} to="/jobs/$jobId" params={{ jobId: item.job.id }}>
              <Trans>Open</Trans>
            </Link>
          ) : null
        }
      >
        <Trans>You answered: </Trans>
        <bdi className="font-medium">{given}</bdi>.{' '}
        {tooLate ? t`The agent already continued with it.` : t`The agent continues now.`}
      </DoneStrip>
    );
  }
  return (
    <section
      data-review-card
      aria-labelledby={`${id}-question`}
      className={`flex min-w-0 flex-col rounded-xl border p-4 text-sm ${inline ? 'gap-2 border-warning/40 bg-muted sm:p-5' : 'gap-2 border-border'}`}
    >
      {inline ? (
        <p className="text-xs font-medium text-muted-foreground">
          <Trans>The agent asks you</Trans>
        </p>
      ) : (agent || item.job) && item.createdAt ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-muted-foreground">
          {item.record ? (
            <span className="text-foreground">
              <RecordLink id={item.record.id}>{item.record.label ?? t`Untitled record`}</RecordLink>
            </span>
          ) : null}
          <span className="wrap-anywhere">
            {item.record ? t`in ` : ''}
            {agent ? (
              <Link className="hover:underline focus-visible:underline" {...agent.link}>
                <bdi>{agent.name}</bdi>
              </Link>
            ) : item.job ? (
              <Link
                className="hover:underline focus-visible:underline"
                to="/jobs/$jobId"
                params={{ jobId: item.job.id }}
              >
                <bdi>{item.job.name}</bdi>
              </Link>
            ) : null}
            {' · '}
            <RelativeTime at={item.createdAt} />
          </span>
        </div>
      ) : null}
      <h2
        id={`${id}-question`}
        dir="auto"
        className={`whitespace-pre-wrap wrap-anywhere ${inline ? 'text-base font-semibold' : 'font-medium'}`}
      >
        {ask}
      </h2>
      {context ? (
        <p dir="auto" className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
          {context}
        </p>
      ) : null}
      {open ? (
        <>
          {options.length ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1">
              {options.map((option) => (
                <Button
                  key={option}
                  touch
                  className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 wrap-anywhere max-sm:flex-1"
                  disabled={answer.isPending}
                  onClick={() => answer.mutate({ text: '', option })}
                >
                  <bdi>{option}</bdi>
                </Button>
              ))}
              <button
                type="button"
                aria-expanded={writing}
                className={`${linkClass} max-sm:w-full max-sm:justify-center`}
                onClick={() => setWriting(!writing)}
              >
                <Trans>Answer in your own words</Trans>
              </button>
            </div>
          ) : null}
          {boxed ? (
            <form
              className="flex flex-col items-start gap-2 pt-1"
              onSubmit={(event) => {
                event.preventDefault();
                if (ready) answer.mutate({ text: text.trim() });
              }}
            >
              <textarea
                ref={own}
                aria-label={t`Your answer`}
                aria-describedby={`${id}-question`}
                dir="auto"
                onKeyDown={submitOnShortcut}
                value={text}
                onChange={(event) => setText(event.target.value)}
                maxLength={2000}
                rows={3}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm"
              />
              <Button
                type="submit"
                touch
                variant="primary"
                disabled={!ready}
                shortcut={SUBMIT_SHORTCUT}
              >
                <Trans>Answer</Trans>
              </Button>
            </form>
          ) : null}
          {answer.error ? <Notice error>{i18n._(recordWriteFailure(answer.error))}</Notice> : null}
        </>
      ) : options.length ? (
        <p className="text-muted-foreground">
          <Trans>Someone who can edit this workspace can answer: {options.join(', ')}.</Trans>
        </p>
      ) : null}
    </section>
  );
}
